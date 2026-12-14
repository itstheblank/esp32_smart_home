"""Unit tests for server/services/rule_engine.py (RuleEngine)."""

import ipaddress
import io
import json
import socket
import ssl
import threading
import time
import typing
from unittest.mock import MagicMock

import pytest

import http.server
import services.rule_engine as rule_engine_module
from services.log_store import LogStore
from services.rule_engine import RuleEngine


def _get_pinned_conn_class(name):
    cls = getattr(rule_engine_module, name, None)
    assert cls is not None, f"{name} (pinned connection class) is not implemented yet"
    return cls


class _FakeResponse:
    def __init__(self, status=200, headers=None):
        self.status = status
        self.headers = {k.lower(): v for k, v in (headers or {}).items()}

    def read(self, amt=None):
        return b""


class _HugeBodyResponse:
    """Response double backed by a 10 MiB body: records every read() bound it
    was given and how many bytes it actually handed out, so a test can prove
    the webhook path never asks for (or buffers) unbounded data."""

    BODY_SIZE = 10 * 1024 * 1024

    def __init__(self, status=200):
        self.status = status
        self.read_bounds = []
        self.bytes_read = 0

    def read(self, amt=None):
        self.read_bounds.append(amt)
        chunk = self.BODY_SIZE if amt is None else min(amt, self.BODY_SIZE)
        self.bytes_read += chunk
        return b"x" * chunk


class _FakeSocket:
    """Socket double: records sent bytes and replays a canned HTTP response."""

    def __init__(self, response_bytes=b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"):
        self.sent = b""
        self._response = response_bytes

    def sendall(self, data):
        self.sent += data

    def setsockopt(self, *args):
        pass

    def makefile(self, mode, *args, **kwargs):
        if "r" in mode:
            return io.BytesIO(self._response)
        return io.BytesIO()

    def close(self):
        pass


@pytest.fixture
def log_store():
    store = LogStore()
    yield store
    store.clear()


@pytest.fixture
def mock_mqtt():
    mqtt = MagicMock()
    mqtt.send_command = MagicMock(return_value=True)
    return mqtt


@pytest.fixture
def engine(tmp_path, mock_mqtt, log_store):
    """RuleEngine bound to a tmp_path rules.json so tracked data/rules.json is never dirtied."""
    eng = RuleEngine(
        mqtt_service=mock_mqtt,
        log_store=log_store,
        rules_file=str(tmp_path / "rules.json"),
        max_events=100,
    )
    yield eng
    # Clean shutdown: cancel any tracked durationSec timers so no thread leaks.
    with eng._lock:
        timers = list(eng._timers.values())
    for timer in timers:
        timer.cancel()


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


def _command_action(device="LIGHT", action="OFF", **extra):
    action_spec = {"type": "command", "device": device, "id": 1, "action": action}
    action_spec.update(extra)
    return action_spec


# ---------------------------------------------------------------------------
# CRUD lifecycle + atomic persistence
# ---------------------------------------------------------------------------

class TestCrudAndPersistence:
    def test_create_and_list_rule(self, engine):
        rule = engine.create_rule({
            "name": "Light on",
            "match": {"device": "LIGHT", "id": 1},
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "light on"}],
        })
        assert rule["id"]
        assert rule["enabled"] is True
        assert rule["triggerCount"] == 0
        assert rule["lastTriggered"] is None
        assert len(engine.list_rules()) == 1

    def test_persistence_across_reload(self, engine, tmp_path):
        rule = engine.create_rule({
            "name": "Persisted",
            "match": {"device": "LIGHT"},
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "hi"}],
        })
        rules_file = tmp_path / "rules.json"

        # File exists and is valid JSON (atomic write completed via os.replace).
        data = json.loads(rules_file.read_text(encoding="utf-8"))
        assert len(data) == 1
        assert data[0]["name"] == "Persisted"
        # No stray temp files left behind next to the rules file.
        siblings = [p.name for p in rules_file.parent.iterdir() if p.name != "rules.json"]
        assert siblings == []

        # A new engine instance reloads the persisted rules.
        eng2 = RuleEngine(engine.mqtt_service, engine.log_store, str(rules_file))
        try:
            loaded = eng2.list_rules()
            assert len(loaded) == 1
            assert loaded[0]["id"] == rule["id"]
            assert loaded[0]["name"] == "Persisted"
        finally:
            with eng2._lock:
                for t in list(eng2._timers.values()):
                    t.cancel()

    def test_update_rule(self, engine):
        rule = engine.create_rule({"name": "Old", "actions": [{"type": "notify", "message": "a"}]})
        updated = engine.update_rule(rule["id"], {
            "name": "New",
            "actions": [{"type": "notify", "message": "b"}],
        })
        assert updated["name"] == "New"
        assert updated["id"] == rule["id"]
        assert engine.list_rules()[0]["name"] == "New"

    def test_update_unknown_rule_returns_none(self, engine):
        assert engine.update_rule("nope", {"name": "x", "actions": [{"type": "notify", "message": "m"}]}) is None

    def test_delete_rule(self, engine):
        rule = engine.create_rule({"name": "Temp", "actions": [{"type": "notify", "message": "m"}]})
        assert engine.delete_rule(rule["id"]) is True
        assert engine.list_rules() == []
        assert engine.delete_rule(rule["id"]) is False

    def test_set_enabled(self, engine):
        rule = engine.create_rule({"name": "Toggle", "actions": [{"type": "notify", "message": "m"}]})
        assert engine.set_enabled(rule["id"], False)["enabled"] is False
        assert engine.set_enabled(rule["id"], True)["enabled"] is True
        assert engine.set_enabled("missing", True) is None

    def test_deep_copy_isolation(self, engine):
        engine.create_rule({"name": "Isolated", "actions": [{"type": "notify", "message": "m"}]})
        snapshot = engine.list_rules()
        snapshot[0]["name"] = "MUTATED"
        assert engine.list_rules()[0]["name"] == "Isolated"


# ---------------------------------------------------------------------------
# Validation security checks
# ---------------------------------------------------------------------------

class TestSecurityValidation:
    def test_reject_door_open_command(self, engine):
        with pytest.raises(ValueError, match="DOOR OPEN"):
            engine.create_rule({
                "name": "Evil door",
                "actions": [{"type": "command", "device": "DOOR", "id": 1, "action": "OPEN"}],
            })

    def test_reject_door_open_as_off_action(self, engine):
        with pytest.raises(ValueError, match="DOOR OPEN"):
            engine.create_rule({
                "name": "Evil door timed",
                "actions": [{
                    "type": "command", "device": "DOOR", "id": 1, "action": "CLOSE",
                    "durationSec": 1, "offAction": "OPEN",
                }],
            })

    def test_timed_command_requires_off_action(self, engine):
        with pytest.raises(ValueError, match="offAction"):
            engine.create_rule({
                "name": "No revert",
                "actions": [{
                    "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                    "durationSec": 5,
                }],
            })

    def test_reject_invalid_duration(self, engine):
        for bad in (-1, "abc", float("nan"), float("inf"), True):
            with pytest.raises(ValueError):
                engine.create_rule({
                    "name": "Bad duration",
                    "actions": [{
                        "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                        "durationSec": bad, "offAction": "OFF",
                    }],
                })

    @pytest.mark.parametrize("url", [
        "http://127.0.0.1/hook",
        "http://localhost/hook",
        "http://sub.localhost/hook",
        "http://0.0.0.0/hook",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/hook",
        "http://[::ffff:127.0.0.1]/hook",
        "ftp://example.com/hook",
        "not-a-url",
    ])
    def test_reject_ssrf_webhook_urls(self, engine, url):
        with pytest.raises(ValueError):
            engine.create_rule({
                "name": "SSRF",
                "actions": [{"type": "webhook", "url": url}],
            })

    def test_accept_safe_webhook_url(self, engine):
        rule = engine.create_rule({
            "name": "Safe webhook",
            "actions": [{"type": "webhook", "url": "http://203.0.113.10/hook", "payload": {"a": 1}}],
        })
        assert rule["actions"][0]["url"] == "http://203.0.113.10/hook"

    def test_reject_unknown_operator(self, engine):
        with pytest.raises(ValueError, match="Unknown operator"):
            engine.create_rule({
                "name": "Bad op",
                "conditions": [{"field": "action", "operator": "regex", "value": "x"}],
                "actions": [{"type": "notify", "message": "m"}],
            })

    def test_reject_rule_without_actions(self, engine):
        with pytest.raises(ValueError, match="action"):
            engine.create_rule({"name": "No actions", "actions": []})

    def test_reject_empty_name(self, engine):
        with pytest.raises(ValueError, match="name"):
            engine.create_rule({"name": "  ", "actions": [{"type": "notify", "message": "m"}]})


class TestExpandedBlockedRanges:
    """Phase 5D — Task D1: webhook targets in private/special-use IP ranges
    must be rejected, not just loopback/link-local (SSRF egress hardening)."""

    @pytest.mark.parametrize("url", [
        "http://192.168.1.1/hook",               # RFC1918
        "http://10.0.0.5/hook",                  # RFC1918
        "http://172.16.0.1/hook",                # RFC1918
        "http://100.64.0.1/hook",                # CGNAT 100.64/10
        "http://198.18.0.1/hook",                # benchmark 198.18/15
        "http://224.0.0.1/hook",                 # multicast 224/4
        "http://239.255.255.250/hook",           # SSDP multicast
        "http://240.0.0.1/hook",                 # reserved 240/4
        "http://255.255.255.255/hook",           # broadcast
        "http://0.1.2.3/hook",                   # 0.0.0.0/8
        "http://127.8.8.8/hook",                 # loopback /8 beyond .0.0.1
        "http://[fc00::1]/hook",                 # IPv6 ULA fc00::/7
        "http://[fd12:3456::1]/hook",            # IPv6 ULA (fd00::/8)
        "http://[fe80::1]/hook",                 # IPv6 link-local
        "http://[fe80::1%25eth0]/hook",          # IPv6 link-local with zone id
        "http://[ff02::1]/hook",                 # IPv6 multicast ff00::/8 (all nodes)
        "http://[ff0e::1]/hook",                 # IPv6 multicast ff00::/8 (global scope)
        "http://[fec0::1]/hook",                 # deprecated IPv6 site-local fec0::/10
        "http://[::ffff:10.0.0.1]/hook",         # IPv4-mapped private
        "http://[::ffff:192.168.1.1]/hook",      # IPv4-mapped private
        "http://[::ffff:169.254.169.254]/hook",  # IPv4-mapped metadata
    ])
    def test_reject_blocked_ip_literal_webhook_urls(self, engine, url):
        with pytest.raises(ValueError):
            engine.create_rule({
                "name": "SSRF private range",
                "actions": [{"type": "webhook", "url": url}],
            })

    def test_reject_dns_resolving_to_private_ip(self, engine, monkeypatch):
        def fake_getaddrinfo(host, port, *args, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", port))]

        monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
        with pytest.raises(ValueError, match=r"10\.0\.0\.5"):
            engine.create_rule({
                "name": "SSRF via DNS",
                "actions": [{"type": "webhook", "url": "http://internal.example/hook"}],
            })


class TestIsBlockedIpSignature:
    """Nit review finding: the type hint must use the public address union,
    not the private `ipaddress._BaseAddress` implementation detail."""

    def test_is_blocked_ip_annotates_public_address_union(self):
        hints = typing.get_type_hints(rule_engine_module._is_blocked_ip)
        assert hints["ip_obj"] == (ipaddress.IPv4Address | ipaddress.IPv6Address)


class TestPrivateTargetEscapeHatch:
    """Phase 5D — Task D1: ALLOW_PRIVATE_WEBHOOK_TARGETS=1 restores webhook
    access to private ranges for lab use, but ONLY under SERVER_SECURITY_PROFILE=legacy."""

    @pytest.fixture
    def hatch(self, monkeypatch):
        # Patch via rule_engine's own Config reference: other test modules
        # reload the config module, which would leave config.Config pointing
        # at a different class object than the one the rule engine reads.
        def _set(allowed: bool, profile: str) -> None:
            monkeypatch.setattr(
                rule_engine_module.Config, "ALLOW_PRIVATE_WEBHOOK_TARGETS", allowed, raising=False
            )
            monkeypatch.setattr(rule_engine_module.Config, "SECURITY_PROFILE", profile)

        return _set

    def test_legacy_profile_hatch_allows_private_target(self, engine, hatch):
        hatch(True, "legacy")
        rule = engine.create_rule({
            "name": "Lab hook",
            "actions": [{"type": "webhook", "url": "http://192.168.1.50:8080/hook"}],
        })
        assert rule["actions"][0]["url"] == "http://192.168.1.50:8080/hook"

    def test_hatch_ignored_in_hardened_profile(self, engine, hatch):
        hatch(True, "hardened")
        with pytest.raises(ValueError, match="blocked"):
            engine.create_rule({
                "name": "No hatch in hardened",
                "actions": [{"type": "webhook", "url": "http://192.168.1.50/hook"}],
            })

    def test_private_target_rejected_without_hatch_even_in_legacy(self, engine, hatch):
        hatch(False, "legacy")
        with pytest.raises(ValueError):
            engine.create_rule({
                "name": "No hatch",
                "actions": [{"type": "webhook", "url": "http://192.168.1.50/hook"}],
            })


class TestFailClosedDns:
    """Phase 5D — Task D2: DNS failure must reject the webhook (fail closed),
    and validation must return the resolved IP set for pinning."""

    def test_unresolvable_hostname_rejected(self, engine, monkeypatch):
        def fake_getaddrinfo(host, port, *args, **kwargs):
            raise socket.gaierror(8, "Name or service not known")

        monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
        with pytest.raises(ValueError, match="could not be resolved"):
            engine.create_rule({
                "name": "DNS down",
                "actions": [{"type": "webhook", "url": "http://hooks.example.test/hook"}],
            })

    def test_validate_returns_url_and_pinned_ips(self, monkeypatch):
        def fake_getaddrinfo(host, port, *args, **kwargs):
            return [
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.10", port)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.11", port)),
            ]

        monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
        url = "http://hooks.example.test/hook"
        returned_url, pinned = rule_engine_module._validate_webhook_url(url)
        assert returned_url == url
        assert pinned == ["203.0.113.10", "203.0.113.11"]

    def test_validate_dedupes_pinned_ips(self, monkeypatch):
        def fake_getaddrinfo(host, port, *args, **kwargs):
            return [
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.10", port)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.10", port)),
            ]

        monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
        _, pinned = rule_engine_module._validate_webhook_url("http://hooks.example.test/hook")
        assert pinned == ["203.0.113.10"]

    def test_validate_pins_ip_literal_without_dns(self, monkeypatch):
        def fake_getaddrinfo(*args, **kwargs):
            raise AssertionError("DNS must not be consulted for IP literals")

        monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
        _, pinned = rule_engine_module._validate_webhook_url("http://203.0.113.10/hook")
        assert pinned == ["203.0.113.10"]


class TestWebhookPinning:
    """Phase 5D — Task D2: the socket must dial the validated IP, never
    re-resolve the hostname at connect time (DNS-rebinding TOCTOU fix),
    while TLS SNI / certificate verification and the Host header keep the
    original hostname."""

    def test_http_connection_dials_pinned_ip(self, monkeypatch):
        conn_cls = _get_pinned_conn_class("_PinnedHTTPConnection")
        dials = []

        def fake_create_connection(addr, timeout=None, source_address=None):
            dials.append((addr, timeout))
            return _FakeSocket()

        monkeypatch.setattr(socket, "create_connection", fake_create_connection)
        conn = conn_cls("203.0.113.10", "hooks.example.test", 80, 5)
        conn.connect()
        assert dials == [(("203.0.113.10", 80), 5)]

    def test_http_connection_keeps_original_host_header(self):
        conn_cls = _get_pinned_conn_class("_PinnedHTTPConnection")
        conn = conn_cls("203.0.113.10", "hooks.example.test", 80, 5)
        sock = _FakeSocket()
        conn.sock = sock
        conn.request("POST", "/hook", body=b"{}", headers={"Content-Type": "application/json"})
        assert b"POST /hook HTTP/1.1" in sock.sent
        assert b"Host: hooks.example.test\r\n" in sock.sent
        # The pinned IP must never leak into the request target or Host header.
        assert b"203.0.113.10" not in sock.sent

    def test_https_connection_dials_pinned_ip_with_sni_and_cert_checks(self, monkeypatch):
        conn_cls = _get_pinned_conn_class("_PinnedHTTPSConnection")
        dials = []
        wrapped = {}

        def fake_create_connection(addr, timeout=None, source_address=None):
            dials.append(addr)
            return _FakeSocket()

        def fake_wrap_socket(self, sock, server_hostname=None, **kwargs):
            wrapped["sock"] = sock
            wrapped["server_hostname"] = server_hostname
            return sock

        monkeypatch.setattr(socket, "create_connection", fake_create_connection)
        monkeypatch.setattr(ssl.SSLContext, "wrap_socket", fake_wrap_socket)

        context = ssl.create_default_context()
        assert context.verify_mode == ssl.CERT_REQUIRED  # certificate verification stays on
        conn = conn_cls("203.0.113.10", "hooks.example.test", 443, 5, context)
        conn.connect()
        assert dials == [("203.0.113.10", 443)]  # dialed the IP, hostname never re-resolved
        assert wrapped["server_hostname"] == "hooks.example.test"  # SNI = original host
        assert wrapped["sock"] is not None

    def test_dns_rebinding_at_send_time_fails_closed(self, engine, monkeypatch):
        resolutions = []

        def fake_getaddrinfo(host, port, *args, **kwargs):
            resolutions.append((host, port))
            if len(resolutions) == 1:
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.10", port))]
            # Rebinding DNS: every subsequent lookup hands out a private IP.
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.1", port))]

        monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
        dials = []

        def fake_create_connection(addr, timeout=None, source_address=None):
            dials.append(addr)
            return _FakeSocket()

        monkeypatch.setattr(socket, "create_connection", fake_create_connection)
        printed = []
        monkeypatch.setattr(engine, "_print", lambda msg: printed.append(msg))

        rule = engine.create_rule({
            "name": "Rebinding",
            "actions": [{"type": "webhook", "url": "http://hooks.example.test/hook"}],
        })
        engine._send_webhook(rule, rule["actions"][0], _entry())

        assert len(resolutions) == 2  # one lookup per validation (create + send)
        assert dials == []  # rebound private address never reaches a socket
        assert any("failed" in m.lower() for m in printed)

    def test_send_dials_pinned_ip_not_hostname(self, engine, monkeypatch):
        resolutions = []

        def fake_getaddrinfo(host, port, *args, **kwargs):
            resolutions.append((host, port))
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.10", port))]

        monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
        dials = []

        def fake_create_connection(addr, timeout=None, source_address=None):
            dials.append(addr)
            return _FakeSocket()

        monkeypatch.setattr(socket, "create_connection", fake_create_connection)

        rule = engine.create_rule({
            "name": "Pinned",
            "actions": [{"type": "webhook", "url": "http://hooks.example.test/hook"}],
        })
        engine._send_webhook(rule, rule["actions"][0], _entry())

        assert len(resolutions) == 2  # exactly one lookup per validation
        assert dials == [("203.0.113.10", 80)]  # connect used the pinned IP
        assert all(d[0] == "203.0.113.10" for d in dials)  # never the hostname

    def test_send_time_dns_failure_fails_closed_without_dialing(self, engine, monkeypatch):
        dns_up = {"ok": True}

        def flaky_getaddrinfo(host, port, *args, **kwargs):
            if not dns_up["ok"]:
                raise socket.gaierror(8, "Name or service not known")
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.10", port))]

        monkeypatch.setattr(socket, "getaddrinfo", flaky_getaddrinfo)
        dials = []

        def fake_create_connection(addr, timeout=None, source_address=None):
            dials.append(addr)
            return _FakeSocket()

        monkeypatch.setattr(socket, "create_connection", fake_create_connection)
        printed = []
        monkeypatch.setattr(engine, "_print", lambda msg: printed.append(msg))

        rule = engine.create_rule({
            "name": "DNS dies",
            "actions": [{"type": "webhook", "url": "http://hooks.example.test/hook"}],
        })
        dns_up["ok"] = False
        engine._send_webhook(rule, rule["actions"][0], _entry())

        assert dials == []
        assert any("failed" in m.lower() for m in printed)

    def test_send_falls_back_to_next_pinned_ip(self, engine, monkeypatch):
        def fake_getaddrinfo(host, port, *args, **kwargs):
            return [
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.9", port)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.10", port)),
            ]

        monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
        tried = []

        class FakeConn:
            def __init__(self, pinned_ip, host, port=None, timeout=None):
                self.pinned_ip = pinned_ip
                tried.append(pinned_ip)

            def request(self, method, path, body=None, headers=None):
                pass

            def getresponse(self):
                if self.pinned_ip == "203.0.113.9":
                    raise OSError("first pinned IP unreachable")
                return _FakeResponse(200)

            def close(self):
                pass

        monkeypatch.setattr(rule_engine_module, "_PinnedHTTPConnection", FakeConn)
        rule = engine.create_rule({
            "name": "Fallback",
            "actions": [{"type": "webhook", "url": "http://hooks.example.test/hook"}],
        })
        engine._send_webhook(rule, rule["actions"][0], _entry())
        assert tried == ["203.0.113.9", "203.0.113.10"]


class TestWebhookRedirectsDisabled:
    """Phase 5D — Task D2: redirects are never followed; a 3xx response is
    reported but no second request is made (no re-resolution, no cross-scheme
    downgrade)."""

    def test_redirect_is_not_followed(self, engine, monkeypatch):
        instances = []

        class FakeRedirectingConn:
            def __init__(self, pinned_ip, host, port=None, timeout=None):
                self.pinned_ip = pinned_ip
                self.requests = []
                instances.append(self)

            def request(self, method, path, body=None, headers=None):
                self.requests.append(path)

            def getresponse(self):
                return _FakeResponse(302, {"Location": "http://10.0.0.1/steal"})

            def close(self):
                pass

        monkeypatch.setattr(rule_engine_module, "_PinnedHTTPConnection", FakeRedirectingConn)
        printed = []
        monkeypatch.setattr(engine, "_print", lambda msg: printed.append(msg))

        rule = engine.create_rule({
            "name": "Redirector",
            "actions": [{"type": "webhook", "url": "http://203.0.113.10/hook"}],
        })
        engine._send_webhook(rule, rule["actions"][0], _entry())

        assert len(instances) == 1  # no second connection for the redirect
        assert len(instances[0].requests) == 1
        assert any("redirect" in m.lower() for m in printed)


class TestWebhookResponseReadBound:
    """Medium review finding: the webhook response body must be read with a
    bounded size (64 KiB) so a malicious target cannot OOM the rule thread by
    answering with an arbitrarily large body."""

    _READ_BOUND = 65536

    def test_huge_body_is_capped_without_raising(self, monkeypatch):
        resp = _HugeBodyResponse()

        class FakeConn:
            def __init__(self, pinned_ip, host, port=None, timeout=None):
                pass

            def request(self, method, path, body=None, headers=None):
                pass

            def getresponse(self):
                return resp

            def close(self):
                pass

        monkeypatch.setattr(rule_engine_module, "_PinnedHTTPConnection", FakeConn)
        status = rule_engine_module._post_webhook_pinned(
            "http://203.0.113.10/hook", b"{}", ["203.0.113.10"]
        )

        assert status == 200  # capped cleanly: no exception, status returned
        assert resp.read_bounds, "response body must be read explicitly"
        assert all(b is not None and b <= self._READ_BOUND for b in resp.read_bounds)
        # 10 MiB body offered, but far less than that was ever buffered.
        assert resp.bytes_read <= self._READ_BOUND

    def test_real_server_huge_body_does_not_raise(self, monkeypatch):
        """Integration guard: a real >64 KiB response over a live socket is
        read up to the cap and never raises."""
        big = b"x" * (128 * 1024)

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                self.rfile.read(length)
                try:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(big)))
                    self.end_headers()
                    self.wfile.write(big)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # client stopped reading at the cap — that is the point

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        monkeypatch.setattr(
            rule_engine_module.Config, "ALLOW_PRIVATE_WEBHOOK_TARGETS", True, raising=False
        )
        monkeypatch.setattr(rule_engine_module.Config, "SECURITY_PROFILE", "legacy")
        try:
            status = rule_engine_module._post_webhook_pinned(
                f"http://127.0.0.1:{server.server_address[1]}/hook",
                b"{}", ["127.0.0.1"],
            )
            assert status == 200
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


class TestWebhookDefaultTlsContext:
    """Low review finding: when no ssl_context is supplied, `_post_webhook_pinned`
    must explicitly build `ssl.create_default_context()` (CERT_REQUIRED +
    check_hostname=True) and hand it to the HTTPS connection; a context that
    does not verify certificates must be rejected."""

    def _fake_https_conn(self, captured):
        class FakeHttpsConn:
            def __init__(self, pinned_ip, host, port=None, timeout=None, context=None):
                captured["context"] = context

            def request(self, method, path, body=None, headers=None):
                pass

            def getresponse(self):
                return _FakeResponse(200)

            def close(self):
                pass

        return FakeHttpsConn

    def test_https_send_builds_verified_default_tls_context(self, monkeypatch):
        captured = {}
        monkeypatch.setattr(
            rule_engine_module, "_PinnedHTTPSConnection", self._fake_https_conn(captured)
        )
        status = rule_engine_module._post_webhook_pinned(
            "https://hooks.example.test/hook", b"{}", ["203.0.113.10"]
        )

        assert status == 200
        ctx = captured["context"]
        assert ctx is not None  # an explicit context reaches the connection
        assert ctx.verify_mode == ssl.CERT_REQUIRED
        assert ctx.check_hostname is True

    def test_https_send_honors_explicit_verified_context(self, monkeypatch):
        captured = {}
        monkeypatch.setattr(
            rule_engine_module, "_PinnedHTTPSConnection", self._fake_https_conn(captured)
        )
        explicit_ctx = ssl.create_default_context()
        status = rule_engine_module._post_webhook_pinned(
            "https://hooks.example.test/hook", b"{}", ["203.0.113.10"],
            ssl_context=explicit_ctx,
        )

        assert status == 200
        assert captured["context"] is explicit_ctx

    def test_https_send_rejects_unverified_tls_context(self, monkeypatch):
        captured = {}
        monkeypatch.setattr(
            rule_engine_module, "_PinnedHTTPSConnection", self._fake_https_conn(captured)
        )
        lax_ctx = ssl.create_default_context()
        lax_ctx.check_hostname = False
        lax_ctx.verify_mode = ssl.CERT_NONE

        with pytest.raises(ValueError, match="verify"):
            rule_engine_module._post_webhook_pinned(
                "https://hooks.example.test/hook", b"{}", ["203.0.113.10"],
                ssl_context=lax_ctx,
            )
        assert "context" not in captured  # connection never constructed


class TestWebhookHostNormalization:
    """Low review finding: the host used for SNI / Host header must be the
    same normalized form the validator used (trailing FQDN dot stripped),
    not the raw `parsed.hostname`."""

    def _fake_conn_class(self, captured):
        class FakeConn:
            def __init__(self, pinned_ip, host, port=None, timeout=None):
                captured["host"] = host

            def request(self, method, path, body=None, headers=None):
                pass

            def getresponse(self):
                return _FakeResponse(200)

            def close(self):
                pass

        return FakeConn

    def test_trailing_dot_hostname_normalized_for_connection(self, monkeypatch):
        captured = {}
        monkeypatch.setattr(
            rule_engine_module, "_PinnedHTTPConnection", self._fake_conn_class(captured)
        )
        status = rule_engine_module._post_webhook_pinned(
            "http://hooks.example.test./hook", b"{}", ["203.0.113.10"]
        )

        assert status == 200
        assert captured["host"] == "hooks.example.test"

    def test_trailing_dot_hostname_absent_from_host_header(self, monkeypatch):
        sockets = []

        def fake_create_connection(addr, timeout=None, source_address=None):
            sock = _FakeSocket()
            sockets.append(sock)
            return sock

        monkeypatch.setattr(socket, "create_connection", fake_create_connection)
        rule_engine_module._post_webhook_pinned(
            "http://hooks.example.test./hook", b"{}", ["203.0.113.10"]
        )

        assert len(sockets) == 1
        assert b"Host: hooks.example.test\r\n" in sockets[0].sent
        assert b"hooks.example.test.\r\n" not in sockets[0].sent


# ---------------------------------------------------------------------------
# All 10 condition operators with AND/OR logic
# ---------------------------------------------------------------------------

class TestOperators:
    @pytest.mark.parametrize("field,operator,value,sample_data,expected", [
        ("data.temperature", "eq", 25, {"temperature": 25}, True),
        ("data.temperature", "eq", 25, {"temperature": "25"}, True),  # loose coercion
        ("data.temperature", "eq", 25, {"temperature": 26}, False),
        ("data.temperature", "neq", 25, {"temperature": 30}, True),
        ("data.temperature", "neq", 25, {"temperature": 25}, False),
        ("data.temperature", "gt", 20, {"temperature": 21}, True),
        ("data.temperature", "gt", 20, {"temperature": 20}, False),
        ("data.temperature", "gte", 20, {"temperature": 20}, True),
        ("data.temperature", "gte", 20, {"temperature": 19}, False),
        ("data.temperature", "lt", 20, {"temperature": 19}, True),
        ("data.temperature", "lt", 20, {"temperature": 20}, False),
        ("data.temperature", "lte", 20, {"temperature": 20}, True),
        ("data.temperature", "lte", 20, {"temperature": 21}, False),
        ("data.state", "contains", "on", {"state": "turned on"}, True),
        ("data.state", "contains", "off", {"state": "turned on"}, False),
        ("data.tags", "contains", "kitchen", {"tags": ["home", "kitchen"]}, True),
        ("data.state", "not_contains", "off", {"state": "turned on"}, True),
        ("data.state", "not_contains", "on", {"state": "turned on"}, False),
        ("data.missing", "exists", None, {"a": 1}, False),
        ("data.temperature", "exists", None, {"temperature": 5}, True),
        ("data.missing", "not_exists", None, {"a": 1}, True),
        ("data.temperature", "not_exists", None, {"temperature": 5}, False),
    ])
    def test_operator_truth_table(self, engine, field, operator, value, sample_data, expected):
        spec = {
            "name": "op test",
            "conditions": [{"field": field, "operator": operator, "value": value}],
            "actions": [{"type": "notify", "message": "m"}],
        }
        sample = _entry(data=sample_data)
        result = engine.test_rule(spec, sample)
        assert result["matched"] is expected, result

    def test_and_logic_requires_all(self, engine):
        spec = {
            "name": "AND rule",
            "logic": "AND",
            "conditions": [
                {"field": "data.temperature", "operator": "gt", "value": 30},
                {"field": "action", "operator": "eq", "value": "REPORT"},
            ],
            "actions": [{"type": "notify", "message": "m"}],
        }
        hot_report = _entry(action="REPORT", data={"temperature": 35})
        hot_other = _entry(action="PING", data={"temperature": 35})
        cool_report = _entry(action="REPORT", data={"temperature": 10})
        assert engine.test_rule(spec, hot_report)["matched"] is True
        assert engine.test_rule(spec, hot_other)["matched"] is False
        assert engine.test_rule(spec, cool_report)["matched"] is False

    def test_or_logic_requires_any(self, engine):
        spec = {
            "name": "OR rule",
            "logic": "OR",
            "conditions": [
                {"field": "data.temperature", "operator": "gt", "value": 30},
                {"field": "action", "operator": "eq", "value": "ERROR"},
            ],
            "actions": [{"type": "notify", "message": "m"}],
        }
        assert engine.test_rule(spec, _entry(action="PING", data={"temperature": 35}))["matched"] is True
        assert engine.test_rule(spec, _entry(action="ERROR", data={"temperature": 5}))["matched"] is True
        assert engine.test_rule(spec, _entry(action="PING", data={"temperature": 5}))["matched"] is False

    def test_match_block_filters_device_and_id(self, engine):
        spec = {
            "name": "device match",
            "match": {"device": "LIGHT", "id": 3},
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "m"}],
        }
        assert engine.test_rule(spec, _entry(device="LIGHT", dev_id=3))["matchBlockOk"] is True
        assert engine.test_rule(spec, _entry(device="DOOR", dev_id=3))["matchBlockOk"] is False
        assert engine.test_rule(spec, _entry(device="LIGHT", dev_id=4))["matchBlockOk"] is False


# ---------------------------------------------------------------------------
# Triggering, cooldownSec, durationSec timers
# ---------------------------------------------------------------------------

class TestTriggering:
    def test_notify_action_fires_and_no_feedback_loop(self, engine, log_store):
        engine.create_rule({
            "name": "Notify me",
            "match": {"device": "LIGHT"},
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "light switched on"}],
        })
        engine.handle_log(_entry(device="LIGHT", action="ON"))
        engine.handle_log(_entry(device="DOOR", action="OPEN"))  # no match

        system_logs = [e for e in log_store.get_logs() if e["device"] == "SYSTEM"]
        assert len(system_logs) == 1
        assert system_logs[0]["data"]["rule"] == "Notify me"
        # Rule-generated SYSTEM events must never re-trigger rules.
        engine.handle_log(system_logs[0])
        assert len([e for e in log_store.get_logs() if e["device"] == "SYSTEM"]) == 1

    def test_disabled_rule_does_not_fire(self, engine, mock_mqtt):
        rule = engine.create_rule({
            "name": "Disabled",
            "match": {"device": "LIGHT"},
            "actions": [{"type": "command", "device": "LIGHT", "id": 1, "action": "OFF"}],
        })
        engine.set_enabled(rule["id"], False)
        engine.handle_log(_entry(device="LIGHT", action="ON"))
        mock_mqtt.send_command.assert_not_called()
        assert engine.list_events() == []

    def test_command_action_publishes(self, engine, mock_mqtt):
        engine.create_rule({
            "name": "Reactor",
            "match": {"device": "LIGHT", "id": 2},
            "actions": [{"type": "command", "device": "LIGHT", "id": 2, "action": "OFF"}],
        })
        engine.handle_log(_entry(device="LIGHT", dev_id=2, action="ON"))
        mock_mqtt.send_command.assert_called_once_with("LIGHT", 2, "OFF", {})
        events = engine.list_events()
        assert len(events) == 1
        assert events[0]["ruleName"] == "Reactor"
        assert events[0]["actions"][0]["status"] == "ok"

    def test_cooldown_blocks_rapid_retrigger(self, engine, log_store):
        engine.create_rule({
            "name": "Cooldown",
            "cooldownSec": 60,
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "m"}],
        })
        engine.handle_log(_entry())
        engine.handle_log(_entry())
        engine.handle_log(_entry())
        assert len([e for e in log_store.get_logs() if e["device"] == "SYSTEM"]) == 1
        assert engine.list_rules()[0]["triggerCount"] == 1

    def test_duration_sec_timer_fires_revert_command(self, engine, mock_mqtt):
        engine.create_rule({
            "name": "Timed light",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{
                "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                "durationSec": 0.2, "offAction": "OFF",
            }],
        })
        engine.handle_log(_entry())

        deadline = time.time() + 3
        while time.time() < deadline and mock_mqtt.send_command.call_count < 2:
            time.sleep(0.02)
        calls = mock_mqtt.send_command.call_args_list
        assert len(calls) == 2
        assert calls[0].args[:3] == ("LIGHT", 1, "ON")
        assert calls[1].args[:3] == ("LIGHT", 1, "OFF")

    def test_duration_sec_timer_cancelled_on_delete(self, engine, mock_mqtt):
        rule = engine.create_rule({
            "name": "Deleted before revert",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{
                "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                "durationSec": 5, "offAction": "OFF",
            }],
        })
        engine.handle_log(_entry())
        assert mock_mqtt.send_command.call_count == 1

        assert engine.delete_rule(rule["id"]) is True
        time.sleep(0.3)  # give the (cancelled) timer a chance to misfire
        assert mock_mqtt.send_command.call_count == 1  # revert never sent

    def test_duration_sec_timer_cancelled_on_disable(self, engine, mock_mqtt):
        rule = engine.create_rule({
            "name": "Disabled before revert",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{
                "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                "durationSec": 5, "offAction": "OFF",
            }],
        })
        engine.handle_log(_entry())
        engine.set_enabled(rule["id"], False)
        time.sleep(0.3)
        assert mock_mqtt.send_command.call_count == 1

    def test_retrigger_replaces_pending_timer(self, engine, mock_mqtt):
        engine.create_rule({
            "name": "Re-trigger",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{
                "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                "durationSec": 1.0, "offAction": "OFF",
            }],
        })
        engine.handle_log(_entry())
        time.sleep(0.15)
        engine.handle_log(_entry())  # re-trigger cancels first pending timer

        # Poll generously (loaded CI runners can be slow) until the second
        # timer fires its revert: 2x ON commands + 1x OFF revert.
        deadline = time.time() + 10
        while time.time() < deadline and mock_mqtt.send_command.call_count < 3:
            time.sleep(0.05)
        assert mock_mqtt.send_command.call_count >= 3

        # Wait past the full first-timer window (1.0s) plus margin so a
        # duplicate revert from a failed cancellation would have misfired.
        time.sleep(1.0 + 0.3)
        revert_calls = [c for c in mock_mqtt.send_command.call_args_list if c.args[2] == "OFF"]
        assert len(revert_calls) == 1
        with engine._lock:
            assert engine._timers == {}

    def test_max_events_capped(self, engine):
        engine = RuleEngine(engine.mqtt_service, engine.log_store, engine.rules_file, max_events=5)
        engine.create_rule({
            "name": "Spam",
            "conditions": [{"field": "data.i", "operator": "exists", "value": None}],
            "actions": [{"type": "notify", "message": "m"}],
        })
        for i in range(10):
            engine.handle_log(_entry(data={"i": i}))
        assert len(engine.list_events()) == 5


# ---------------------------------------------------------------------------
# Webhook execution (network mocked at the connection boundary)
# ---------------------------------------------------------------------------

class TestWebhookExecution:
    def test_webhook_posts_payload(self, engine, monkeypatch):
        captured = {}

        class FakeConn:
            def __init__(self, pinned_ip, host, port=None, timeout=None):
                captured["pinned_ip"] = pinned_ip
                captured["host"] = host
                captured["port"] = port

            def request(self, method, path, body=None, headers=None):
                captured["method"] = method
                captured["path"] = path
                captured["body"] = body
                captured["headers"] = dict(headers or {})

            def getresponse(self):
                return _FakeResponse(200)

            def close(self):
                pass

        monkeypatch.setattr(rule_engine_module, "_PinnedHTTPConnection", FakeConn)

        rule = engine.create_rule({
            "name": "Hooked",
            "actions": [{"type": "webhook", "url": "http://203.0.113.10/hook", "payload": {"k": "v"}}],
        })
        entry = _entry(device="LIGHT", action="ON")
        # Call synchronously (production runs it in a daemon thread) so no thread leaks.
        engine._send_webhook(rule, rule["actions"][0], entry)

        assert captured["pinned_ip"] == "203.0.113.10"
        assert captured["host"] == "203.0.113.10"
        assert captured["port"] == 80
        assert captured["method"] == "POST"
        assert captured["path"] == "/hook"
        assert captured["headers"]["Content-Type"] == "application/json"
        body = json.loads(captured["body"].decode("utf-8"))
        assert body["rule"] == "Hooked"
        assert body["payload"] == {"k": "v"}
        assert body["trigger"]["device"] == "LIGHT"

    def test_webhook_failure_is_swallowed(self, engine, monkeypatch):
        closed = []

        class FailingConn:
            def __init__(self, pinned_ip, host, port=None, timeout=None):
                pass

            def request(self, method, path, body=None, headers=None):
                pass

            def getresponse(self):
                raise OSError("network down")

            def close(self):
                closed.append(True)

        monkeypatch.setattr(rule_engine_module, "_PinnedHTTPConnection", FailingConn)
        rule = engine.create_rule({
            "name": "Failing hook",
            "actions": [{"type": "webhook", "url": "http://203.0.113.10/hook"}],
        })
        # Must not raise.
        engine._send_webhook(rule, rule["actions"][0], _entry())
        assert closed == [True]  # connection was cleaned up


class TestWebhookLocalIntegration:
    """End-to-end pinned POST against a real loopback HTTP server.

    Private targets need the legacy escape hatch (Task D1); without it the
    rule creation itself must be rejected."""

    @pytest.fixture
    def local_http_server(self):
        received = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                received.append({
                    "path": self.path,
                    "host": self.headers.get("Host"),
                    "body": self.rfile.read(length),
                })
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server, received
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

    def test_private_localhost_webhook_with_legacy_hatch(
        self, engine, monkeypatch, local_http_server
    ):
        server, received = local_http_server
        monkeypatch.setattr(
            rule_engine_module.Config, "ALLOW_PRIVATE_WEBHOOK_TARGETS", True, raising=False
        )
        monkeypatch.setattr(rule_engine_module.Config, "SECURITY_PROFILE", "legacy")

        url = f"http://127.0.0.1:{server.server_address[1]}/hook"
        rule = engine.create_rule({
            "name": "Lab localhost",
            "actions": [{"type": "webhook", "url": url}],
        })
        engine._send_webhook(rule, rule["actions"][0], _entry(device="LIGHT", action="ON"))

        assert len(received) == 1
        assert received[0]["path"] == "/hook"
        assert received[0]["host"] == f"127.0.0.1:{server.server_address[1]}"
        body = json.loads(received[0]["body"].decode("utf-8"))
        assert body["trigger"]["device"] == "LIGHT"

    def test_private_localhost_webhook_blocked_without_hatch(self, engine):
        with pytest.raises(ValueError):
            engine.create_rule({
                "name": "Blocked localhost",
                "actions": [{"type": "webhook", "url": "http://127.0.0.1:9/hook"}],
            })


# ---------------------------------------------------------------------------
# Concurrency: simultaneous handle_log() + delete_rule() must be safe
# ---------------------------------------------------------------------------

class TestConcurrency:
    def test_concurrent_handle_log_and_delete_rule(self, engine, mock_mqtt, tmp_path):
        """Review Focus: handle_log() racing delete_rule() must never corrupt state."""
        rule_ids = [
            engine.create_rule({
                "name": f"Rule {i}",
                "conditions": [{"field": "data.i", "operator": "exists", "value": None}],
                "actions": [{"type": "notify", "message": f"m{i}"}],
            })["id"]
            for i in range(8)
        ]

        errors = []
        stop = threading.Event()

        def evaluator():
            i = 0
            while not stop.is_set():
                try:
                    engine.handle_log(_entry(data={"i": i}))
                except Exception as exc:  # pragma: no cover - collected on failure
                    errors.append(exc)
                i += 1

        def deleter():
            for rid in rule_ids:
                try:
                    engine.delete_rule(rid)
                except Exception as exc:  # pragma: no cover - collected on failure
                    errors.append(exc)

        threads = [threading.Thread(target=evaluator, daemon=True) for _ in range(4)]
        threads.append(threading.Thread(target=deleter, daemon=True))
        for t in threads:
            t.start()
        threads[-1].join(timeout=10)
        stop.set()
        for t in threads:
            t.join(timeout=5)
        assert not any(t.is_alive() for t in threads)

        assert errors == []
        # All rules deleted exactly once, state consistent.
        assert engine.list_rules() == []
        with engine._lock:
            assert engine._timers == {}
        # Rules file is valid JSON with consistent content (atomic writes held up).
        data = json.loads((tmp_path / "rules.json").read_text(encoding="utf-8"))
        assert data == []
        # Engine remains fully functional afterwards.
        engine.create_rule({"name": "Post-race", "actions": [{"type": "notify", "message": "m"}]})
        assert len(engine.list_rules()) == 1
