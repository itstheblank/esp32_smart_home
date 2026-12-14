"""Phase 5C — Task C4: per-IP rate limiting (token buckets + SSE cap).

Covers (plans/phase-5-security-hardening.md Task C4, plus Phase C review
findings M1/M3/N3/L2):
- Token-bucket semantics: burst up to capacity, then 429; continuous refill
  (fake clock); Retry-After seconds until the next token.
- Per-bucket isolation (cmd vs write vs read) and per-IP isolation.
- SSE concurrent-stream cap per IP with release on disconnect.
- Memory bounds: idle-TTL pruning + LRU eviction beyond the IP cap.
- X-Forwarded-For honoured ONLY from loopback peers (whole 127.0.0.0/8 +
  ::1 via ipaddress), using the RIGHTMOST hop so append-style proxies cannot
  be spoofed by client-injected left headers (review M3/N3).
- Pre-auth throttling of every 401-capable path: /api/stream 401 bursts and
  unknown-path POST/PUT/DELETE 401 bursts must hit 429 (review M1).
- Config parsing: "<count>/<sec|min|hour>" values, strict positive-int env
  bounds (RATE_LIMIT_SSE / RATE_LIMIT_MAX_IPS / AUDIT_MAX_ROWS) and
  production defaults (review L2).
- Live HTTP: 429 + Retry-After on a burst; SSE cold-join cap over HTTP.
"""

import http.client
import importlib
import json
import os
import threading
import time
from http.server import HTTPServer
from socketserver import ThreadingMixIn
from unittest.mock import MagicMock

import pytest

from config import Config, resolve_positive_int, resolve_rate_limit
from controllers.api_controller import (
    ApiController,
    RateLimiter,
    build_default_rate_limiter,
    resolve_client_ip,
)
from services.log_store import LogStore


class FakeClock:
    """Deterministic monotonic clock for refill/prune tests."""

    def __init__(self, start=1000.0):
        self.now = float(start)

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += float(seconds)


def _entry(device="LIGHT", dev_id=1, action="ON", data=None):
    return {
        "time": "12:00:00",
        "topic": "smarthome/logs",
        "device": device,
        "id": dev_id,
        "action": action,
        "success": True,
        "data": data or {},
        "raw": f"{device}/{action}",
    }


# Env keys this module flips during reload-based tests; all are snapshotted
# and restored so the ambient environment never leaks between tests.
POSITIVE_INT_ENV_KEYS = ("RATE_LIMIT_SSE", "RATE_LIMIT_MAX_IPS", "AUDIT_MAX_ROWS")


@pytest.fixture
def positive_int_config_factory():
    """Reloads server/config.py under a controlled env; restores afterwards."""
    import config as config_module

    baseline = {key: os.environ.get(key) for key in POSITIVE_INT_ENV_KEYS}

    def _reload(**values):
        for key in POSITIVE_INT_ENV_KEYS:
            os.environ.pop(key, None)
        for key, value in values.items():
            if value is not None:
                os.environ[key] = value
        return importlib.reload(config_module)

    yield _reload

    for key in POSITIVE_INT_ENV_KEYS:
        saved = baseline.get(key)
        if saved is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = saved
    importlib.reload(config_module)


class TestTokenBucket:
    def test_burst_up_to_capacity_then_denied(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={"cmd": (3, 0.5)}, clock=clock)
        assert limiter.check("10.0.0.1", "cmd") == (True, 0)
        assert limiter.check("10.0.0.1", "cmd") == (True, 0)
        assert limiter.check("10.0.0.1", "cmd") == (True, 0)
        allowed, retry_after = limiter.check("10.0.0.1", "cmd")
        assert allowed is False
        assert retry_after >= 1

    def test_refill_after_window(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={"cmd": (1, 0.5)}, clock=clock)
        assert limiter.check("10.0.0.1", "cmd")[0] is True
        assert limiter.check("10.0.0.1", "cmd")[0] is False
        clock.advance(2.0)  # 2s * 0.5/s = 1 token
        assert limiter.check("10.0.0.1", "cmd")[0] is True

    def test_retry_after_matches_refill_time(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={"cmd": (2, 0.5)}, clock=clock)
        limiter.check("10.0.0.1", "cmd")
        limiter.check("10.0.0.1", "cmd")
        _, retry_after = limiter.check("10.0.0.1", "cmd")
        # Empty bucket + 0.5 tokens/s => 2s until one token exists.
        assert retry_after == 2

    def test_capacity_never_exceeds_max(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={"cmd": (2, 100.0)}, clock=clock)
        clock.advance(1000.0)  # would refill far beyond capacity if unbounded
        for _ in range(2):
            assert limiter.check("10.0.0.1", "cmd")[0] is True
        assert limiter.check("10.0.0.1", "cmd")[0] is False

    def test_per_bucket_isolation(self):
        clock = FakeClock()
        limiter = RateLimiter(
            buckets={"cmd": (1, 0.001), "write": (5, 1.0), "read": (5, 1.0)},
            clock=clock,
        )
        assert limiter.check("10.0.0.1", "cmd")[0] is True
        assert limiter.check("10.0.0.1", "cmd")[0] is False
        # Exhausting cmd must not touch write/read buckets.
        for _ in range(5):
            assert limiter.check("10.0.0.1", "write")[0] is True
            assert limiter.check("10.0.0.1", "read")[0] is True

    def test_per_ip_isolation(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={"cmd": (1, 0.001)}, clock=clock)
        assert limiter.check("10.0.0.1", "cmd")[0] is True
        assert limiter.check("10.0.0.1", "cmd")[0] is False
        assert limiter.check("10.0.0.2", "cmd")[0] is True

    def test_unknown_bucket_is_allowed(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={"cmd": (1, 1.0)}, clock=clock)
        assert limiter.check("10.0.0.1", "nope")[0] is True

    def test_thread_safety_under_concurrency(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={"cmd": (50, 1000.0)}, clock=clock)
        allowed = []
        lock = threading.Lock()

        def worker():
            for _ in range(20):
                ok, _ = limiter.check("10.0.0.1", "cmd")
                with lock:
                    allowed.append(ok)

        threads = [threading.Thread(target=worker) for _ in range(5)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        # Exactly 50 of the 100 concurrent attempts fit the bucket.
        assert allowed.count(True) == 50
        assert allowed.count(False) == 50


class TestSseConcurrentCap:
    def test_up_to_cap_allowed_then_denied(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={"read": (10, 1.0)}, sse_concurrent=3, clock=clock)
        assert limiter.sse_acquire("10.0.0.1") is True
        assert limiter.sse_acquire("10.0.0.1") is True
        assert limiter.sse_acquire("10.0.0.1") is True
        assert limiter.sse_acquire("10.0.0.1") is False

    def test_release_frees_a_slot(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={}, sse_concurrent=1, clock=clock)
        assert limiter.sse_acquire("10.0.0.1") is True
        assert limiter.sse_acquire("10.0.0.1") is False
        limiter.sse_release("10.0.0.1")
        assert limiter.sse_acquire("10.0.0.1") is True

    def test_release_never_goes_negative(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={}, sse_concurrent=1, clock=clock)
        limiter.sse_release("10.0.0.1")  # never acquired
        limiter.sse_release("10.0.0.1")
        assert limiter.sse_acquire("10.0.0.1") is True
        assert limiter.sse_acquire("10.0.0.1") is False  # exactly 1 slot in use

    def test_cap_is_per_ip(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={}, sse_concurrent=1, clock=clock)
        assert limiter.sse_acquire("10.0.0.1") is True
        assert limiter.sse_acquire("10.0.0.2") is True

    def test_zero_or_negative_cap_disables_limiting(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={}, sse_concurrent=0, clock=clock)
        for _ in range(100):
            assert limiter.sse_acquire("10.0.0.1") is True


class TestMemoryBounds:
    def test_lru_eviction_when_over_ip_cap(self):
        clock = FakeClock()
        limiter = RateLimiter(buckets={"read": (1, 0.001)}, max_ips=1, clock=clock)
        assert limiter.check("1.1.1.1", "read")[0] is True  # t=1000
        clock.advance(1)
        # Second IP forces eviction of the least-recently-active bucket.
        assert limiter.check("2.2.2.2", "read")[0] is True
        # 1.1.1.1's spent state was dropped: a fresh bucket grants a token.
        assert limiter.check("1.1.1.1", "read")[0] is True

    def test_idle_buckets_pruned_beyond_ttl(self):
        clock = FakeClock()
        limiter = RateLimiter(
            buckets={"read": (1, 0.0001)}, max_ips=1, idle_ttl=60, clock=clock
        )
        assert limiter.check("1.1.1.1", "read")[0] is True  # t=1000
        clock.advance(120)  # 1.1.1.1 idle for 120s > ttl 60s
        assert limiter.check("2.2.2.2", "read")[0] is True
        # 1.1.1.1 was pruned as idle (not by LRU): fresh bucket again.
        assert limiter.check("1.1.1.1", "read")[0] is True


class TestClientIpResolution:
    def test_xff_honoured_from_loopback_peer(self):
        assert resolve_client_ip("127.0.0.1", "203.0.113.7") == "203.0.113.7"
        assert resolve_client_ip("::1", "203.0.113.7") == "203.0.113.7"

    def test_whole_loopback_range_is_trusted(self):
        # Finding M3: trust is decided by ipaddress.is_loopback, so the whole
        # 127.0.0.0/8 range (any 127.x.y.z) counts, not only 127.0.0.1.
        assert resolve_client_ip("127.0.0.6", "203.0.113.7") == "203.0.113.7"
        assert resolve_client_ip("127.8.9.10", "203.0.113.7") == "203.0.113.7"

    def test_xff_chain_uses_rightmost_hop(self):
        # Finding N3: append-style proxies (proxy_add_x_forwarded_for) append
        # the address they saw, so only the rightmost hop is trustworthy.
        assert (
            resolve_client_ip("127.0.0.1", "203.0.113.7, 10.0.0.1")
            == "10.0.0.1"
        )
        assert (
            resolve_client_ip("::1", "198.51.100.1, 203.0.113.9, 10.0.0.2")
            == "10.0.0.2"
        )

    def test_client_injected_leftmost_hop_cannot_pick_bucket(self):
        # A client sends "X-Forwarded-For: 1.2.3.4" and the local loopback
        # proxy appends the real address: the bucket key must be the proxy's
        # hop, never the spoofed leftmost one.
        assert (
            resolve_client_ip("127.0.0.1", "1.2.3.4, 203.0.113.7")
            == "203.0.113.7"
        )

    def test_xff_ignored_from_non_loopback_peer(self):
        # Direct client: an XFF header must never influence the bucket key.
        assert resolve_client_ip("192.168.1.50", "203.0.113.7") == "192.168.1.50"

    def test_non_ip_peer_never_trusted(self):
        # Defensive: an unparseable peer address must not crash and must
        # never be treated as a trusted loopback proxy.
        assert resolve_client_ip("not-an-ip", "203.0.113.7") == "not-an-ip"

    def test_missing_or_blank_xff_falls_back_to_peer(self):
        assert resolve_client_ip("127.0.0.1", None) == "127.0.0.1"
        assert resolve_client_ip("127.0.0.1", "") == "127.0.0.1"
        assert resolve_client_ip("127.0.0.1", "  ,  ") == "127.0.0.1"


class TestRateLimitConfigParsing:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("30/min", (30, 0.5)),
            ("240/min", (240, 4.0)),
            ("10/sec", (10, 10.0)),
            ("7200/hour", (7200, 2.0)),
            (" 30/MIN ", (30, 0.5)),
        ],
    )
    def test_valid_values(self, raw, expected):
        assert resolve_rate_limit(raw) == expected

    @pytest.mark.parametrize(
        "raw", ["", "30", "/min", "abc/min", "30/day", "0/min", "-5/min", None]
    )
    def test_invalid_values_fail_fast(self, raw):
        with pytest.raises(ValueError, match="RATE_LIMIT"):
            resolve_rate_limit(raw)

    def test_invalid_value_names_its_env_var(self):
        with pytest.raises(ValueError, match="RATE_LIMIT_CMD"):
            resolve_rate_limit("banana", "RATE_LIMIT_CMD")

    def test_production_defaults(self):
        assert Config.RATE_LIMIT_CMD == (30, 0.5)
        assert Config.RATE_LIMIT_WRITE == (60, 1.0)
        assert Config.RATE_LIMIT_READ == (240, 4.0)
        assert Config.RATE_LIMIT_SSE == 5
        assert Config.RATE_LIMIT_MAX_IPS == 10000

    def test_default_limiter_wiring(self):
        limiter = build_default_rate_limiter()
        assert limiter.limits == {
            "cmd": (30, 0.5),
            "write": (60, 1.0),
            "read": (240, 4.0),
        }
        assert limiter.sse_concurrent == 5
        assert limiter.max_ips == 10000


class TestPositiveIntParsing:
    """Finding L2: RATE_LIMIT_SSE / RATE_LIMIT_MAX_IPS / AUDIT_MAX_ROWS must
    fail fast with a clear ValueError naming the env var."""

    @pytest.mark.parametrize(
        ("raw", "expected"),
        [("5", 5), (" 7 ", 7), ("1", 1), ("10000", 10000)],
    )
    def test_valid_values(self, raw, expected):
        assert resolve_positive_int(raw, "RATE_LIMIT_SSE") == expected

    @pytest.mark.parametrize(
        "raw",
        ["", "   ", "abc", "0", "-5", "3.5", "1_000", "+5", None, "١٢٣"],
    )
    def test_invalid_values_fail_fast_naming_env_var(self, raw):
        with pytest.raises(ValueError, match="RATE_LIMIT_SSE"):
            resolve_positive_int(raw, "RATE_LIMIT_SSE")

    @pytest.mark.parametrize(
        ("env_key", "default"),
        [
            ("RATE_LIMIT_SSE", 5),
            ("RATE_LIMIT_MAX_IPS", 10000),
            ("AUDIT_MAX_ROWS", 10000),
        ],
    )
    def test_config_defaults(self, env_key, default):
        assert getattr(Config, env_key) == default

    @pytest.mark.parametrize(
        "env_key", ["RATE_LIMIT_SSE", "RATE_LIMIT_MAX_IPS", "AUDIT_MAX_ROWS"]
    )
    def test_config_fails_fast_on_invalid_env(self, positive_int_config_factory, env_key):
        with pytest.raises(ValueError, match=env_key):
            positive_int_config_factory(**{env_key: "banana"})

    def test_config_fails_fast_on_zero_env(self, positive_int_config_factory):
        with pytest.raises(ValueError, match="RATE_LIMIT_SSE"):
            positive_int_config_factory(RATE_LIMIT_SSE="0")


# ---------------------------------------------------------------------------
# Live HTTP behaviour
# ---------------------------------------------------------------------------


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True


def _make_handler(rate_limiter=None):
    log_store = LogStore(max_history=50)
    mqtt = MagicMock()
    mqtt.broker_host = "127.0.0.1"
    mqtt.broker_port = 1883
    mqtt.connected = True
    handler_cls = type(
        "RateLimitedController",
        (ApiController,),
        {
            "log_store": log_store,
            "mqtt_service": mqtt,
            "rule_engine": None,
            "rate_limiter": rate_limiter,
        },
    )
    return handler_cls, log_store, mqtt


def _start_server(handler_cls):
    server = ThreadedHTTPServer(("127.0.0.1", 0), handler_cls)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, f"http://127.0.0.1:{port}"


def _stop_server(server, thread):
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
    assert not thread.is_alive()


def _request(base, path, method="GET", body=None, headers=None):
    import urllib.error
    import urllib.request

    req = urllib.request.Request(base + path, method=method)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req.add_header("Content-Type", "application/json")
        req.add_header("Content-Length", str(len(data)))
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    try:
        with urllib.request.urlopen(req, data=data, timeout=5) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


@pytest.fixture(scope="module")
def limited_api():
    """Live server with a tiny read bucket so a 2-request burst trips 429."""
    limiter = RateLimiter(buckets={"read": (2, 0.0001), "cmd": (50, 1.0)})
    handler_cls, log_store, mqtt = _make_handler(rate_limiter=limiter)
    server, thread, base = _start_server(handler_cls)
    yield {"base": base, "log_store": log_store, "mqtt": mqtt}
    _stop_server(server, thread)


class TestHttp429:
    def test_burst_returns_429_with_retry_after(self, limited_api):
        limited_api["log_store"].add_log(_entry())
        for _ in range(2):
            status, _, _ = _request(limited_api["base"], "/api/logs")
            assert status == 200
        status, headers, body = _request(limited_api["base"], "/api/logs")
        assert status == 429
        assert int(headers["Retry-After"]) >= 1
        payload = json.loads(body)
        assert payload["status"] == "error"
        assert payload["message"] == "Too Many Requests"

    def test_buckets_are_isolated_over_http(self, limited_api):
        # read bucket is exhausted by the previous test; cmd still works.
        status, _, body = _request(
            limited_api["base"], "/api/cmd",
            method="POST",
            body={"device": "LIGHT", "id": 1, "action": "ON", "data": {}},
        )
        assert status == 200
        assert json.loads(body)["status"] == "ok"

    def test_unlimited_handler_has_no_rate_limiter(self):
        """rate_limiter=None (tests/legacy DI) must leave requests unlimited."""
        handler_cls, _, _ = _make_handler(rate_limiter=None)
        assert handler_cls.rate_limiter is None


class TestSseHttpCap:
    def test_second_concurrent_stream_is_429_then_reconnect_after_close(self):
        limiter = RateLimiter(buckets={}, sse_concurrent=1)
        handler_cls, log_store, _ = _make_handler(rate_limiter=limiter)
        server, thread, base = _start_server(handler_cls)
        port = int(base.rsplit(":", 1)[1])
        try:
            first = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            first.request("GET", "/api/stream")
            resp1 = first.getresponse()
            assert resp1.status == 200
            assert resp1.getheader("Content-Type") == "text/event-stream"

            # Second concurrent stream from the same IP hits the cap.
            second = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            second.request("GET", "/api/stream")
            resp2 = second.getresponse()
            assert resp2.status == 429
            assert int(resp2.getheader("Retry-After")) >= 1
            resp2.close()
            second.close()

            # Disconnect the first stream; its slot must be released so a
            # new cold join succeeds again. The response object holds the
            # socket fd, so it must be closed before the connection for the
            # FIN to actually reach the server.
            resp1.close()
            first.close()
            deadline = time.monotonic() + 20.0
            joined = False
            while time.monotonic() < deadline:
                log_store.add_log(_entry(dev_id=int(time.time() * 1000) % 255))
                time.sleep(0.25)
                probe = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    probe.request("GET", "/api/stream")
                    resp3 = probe.getresponse()
                    if resp3.status == 200:
                        joined = True
                        break
                finally:
                    probe.close()
            assert joined, "SSE slot was not released after the stream disconnected"
        finally:
            _stop_server(server, thread)


class TestPreAuth401Bursts:
    """Finding M1: every 401-capable path must consume its rate-limit token
    BEFORE the auth check, so an anonymous client can never flood audit_events
    with unthrottled 401 rows (each auth failure writes one audit row)."""

    BURST_TOKEN = "burst-secret-token"

    @pytest.fixture()
    def hardened_burst_api(self):
        """Fresh hardened server per test: tiny read/write buckets (2 tokens,
        negligible refill) so a 3-request anonymous burst trips 429."""
        limiter = RateLimiter(
            buckets={"read": (2, 0.0001), "write": (2, 0.0001), "cmd": (50, 1.0)}
        )
        handler_cls, log_store, mqtt = _make_handler(rate_limiter=limiter)
        handler_cls.auth_token = self.BURST_TOKEN
        handler_cls.security_profile = "hardened"
        server, thread, base = _start_server(handler_cls)
        yield {"base": base, "log_store": log_store, "mqtt": mqtt}
        _stop_server(server, thread)

    def test_stream_401_burst_hits_429(self, hardened_burst_api):
        # /api/stream is read-gated in hardened: without a token every request
        # is a 401, and each one used to write an audit row unthrottled.
        for _ in range(2):
            status, _, body = _request(hardened_burst_api["base"], "/api/stream")
            assert status == 401
            assert json.loads(body)["message"] == "Unauthorized"
        status, headers, body = _request(hardened_burst_api["base"], "/api/stream")
        assert status == 429
        assert int(headers["Retry-After"]) >= 1
        assert json.loads(body)["message"] == "Too Many Requests"

    def test_unknown_post_401_burst_hits_429(self, hardened_burst_api):
        # Unmatched POST paths fall through to the auth challenge (401) with
        # no known route: they must share the write bucket pre-auth.
        for _ in range(2):
            status, _, body = _request(
                hardened_burst_api["base"], "/api/not-a-real-path",
                method="POST", body={"x": 1},
            )
            assert status == 401
            assert json.loads(body)["message"] == "Unauthorized"
        status, headers, _ = _request(
            hardened_burst_api["base"], "/api/not-a-real-path",
            method="POST", body={"x": 1},
        )
        assert status == 429
        assert int(headers["Retry-After"]) >= 1

    def test_unknown_put_401_burst_hits_429(self, hardened_burst_api):
        for _ in range(2):
            status, _, _ = _request(
                hardened_burst_api["base"], "/api/not-a-real-path",
                method="PUT", body={"x": 1},
            )
            assert status == 401
        status, _, _ = _request(
            hardened_burst_api["base"], "/api/not-a-real-path",
            method="PUT", body={"x": 1},
        )
        assert status == 429

    def test_unknown_delete_401_burst_hits_429_on_fresh_server(self):
        # Isolated server: exactly 2 x 401 then 429 for unmatched DELETEs.
        limiter = RateLimiter(buckets={"write": (2, 0.0001)})
        handler_cls, _, _ = _make_handler(rate_limiter=limiter)
        handler_cls.auth_token = self.BURST_TOKEN
        handler_cls.security_profile = "hardened"
        server, thread, base = _start_server(handler_cls)
        try:
            for _ in range(2):
                status, _, _ = _request(
                    base, "/api/not-a-real-path", method="DELETE"
                )
                assert status == 401
            status, _, _ = _request(base, "/api/not-a-real-path", method="DELETE")
            assert status == 429
        finally:
            _stop_server(server, thread)

    def test_authenticated_writes_still_succeed_with_budget(self, hardened_burst_api):
        # The cmd bucket is untouched by the anonymous bursts in other tests:
        # a legitimate authenticated command still goes through.
        status, _, body = _request(
            hardened_burst_api["base"], "/api/cmd",
            method="POST",
            body={"device": "LIGHT", "id": 1, "action": "ON", "data": {}},
            headers={"Authorization": f"Bearer {self.BURST_TOKEN}"},
        )
        assert status == 200
        assert json.loads(body)["status"] == "ok"
