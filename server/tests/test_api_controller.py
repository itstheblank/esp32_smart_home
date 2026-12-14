"""Integration tests for server/controllers/api_controller.py (ApiController).

Exercises the real handler through a live ThreadedHTTPServer bound to
127.0.0.1:0 (ephemeral port). MqttService is mocked (no broker) and
RuleEngine uses a tmp_path rules.json so tracked data/rules.json is never
dirtied. The server is shut down cleanly in fixture teardown.
"""

import http.client
import json
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import HTTPServer
from socketserver import ThreadingMixIn
from unittest.mock import MagicMock

import pytest

from controllers.api_controller import ApiController
from services.log_store import LogStore
from services.rule_engine import RuleEngine


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    """Same as server/main.py's server: daemon threads for SSE + concurrency."""
    daemon_threads = True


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


@pytest.fixture(scope="module")
def api(tmp_path_factory):
    """Module-scoped live HTTP server with real LogStore/RuleEngine, mocked MQTT."""
    tmp = tmp_path_factory.mktemp("api_rules")

    log_store = LogStore(max_history=300)
    mqtt = MagicMock()
    mqtt.broker_host = "127.0.0.1"
    mqtt.broker_port = 1883
    mqtt.connected = True
    mqtt.send_command = MagicMock(return_value=True)

    rule_engine = RuleEngine(
        mqtt_service=mqtt,
        log_store=log_store,
        rules_file=str(tmp / "rules.json"),
        max_events=100,
    )

    Handler = type("TestApiController", (ApiController,), {
        "log_store": log_store,
        "mqtt_service": mqtt,
        "rule_engine": rule_engine,
    })

    server = ThreadedHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    yield {
        "base": f"http://127.0.0.1:{port}",
        "log_store": log_store,
        "mqtt": mqtt,
        "engine": rule_engine,
    }

    # Clean teardown: no stray threads or sockets after tests finish.
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
    assert not thread.is_alive()

    with rule_engine._lock:
        for timer in list(rule_engine._timers.values()):
            timer.cancel()


def _request(base, path, method="GET", body=None, headers=None):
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


class TestPageRoutes:
    def test_index_page(self, api):
        status, headers, body = _request(api["base"], "/")
        assert status == 200
        assert headers["Content-Type"].startswith("text/html")
        assert body

    def test_rules_page(self, api):
        status, headers, body = _request(api["base"], "/rules")
        assert status == 200
        assert headers["Content-Type"].startswith("text/html")
        assert body

    def test_unknown_path_404(self, api):
        status, _, body = _request(api["base"], "/nope")
        assert status == 404
        assert json.loads(body)["error"] == "Not Found"


class TestStaticAndTraversal:
    def test_serves_css(self, api):
        status, headers, body = _request(api["base"], "/static/css/style.css")
        assert status == 200
        assert headers["Content-Type"] == "text/css"
        assert body

    def test_static_traversal_blocked(self, api):
        """GET /static/../data/rules.json must NOT leak the rules file."""
        status, _, _ = _request(api["base"], "/static/../data/rules.json")
        assert status in (403, 404)
        if status == 200:
            pytest.fail("Path traversal leaked server/data/rules.json")

    def test_static_urlencoded_traversal_blocked(self, api):
        status, _, _ = _request(api["base"], "/static/%2e%2e/data/rules.json")
        assert status in (403, 404)

    def test_static_absolute_traversal_blocked(self, api):
        status, _, _ = _request(api["base"], "/static//etc/passwd")
        assert status in (403, 404)

    def test_static_missing_file_404(self, api):
        status, _, _ = _request(api["base"], "/static/css/does_not_exist.css")
        assert status == 404


class TestApiInfo:
    def test_api_info(self, api):
        status, headers, body = _request(api["base"], "/api/info")
        assert status == 200
        info = json.loads(body)
        assert info == {"broker": "127.0.0.1", "port": 1883, "connected": True}


class TestApiLogs:
    def test_logs_filtered_by_device_and_limit(self, api):
        store = api["log_store"]
        store.clear()
        for i in range(6):
            store.add_log(_entry(device="LIGHT", dev_id=i))
        for i in range(3):
            store.add_log(_entry(device="DOOR", dev_id=i))

        status, _, body = _request(api["base"], "/api/logs?device=LIGHT&limit=5")
        assert status == 200
        logs = json.loads(body)
        assert len(logs) == 5
        assert all(entry["device"] == "LIGHT" for entry in logs)
        # Newest first.
        assert [entry["id"] for entry in logs] == [5, 4, 3, 2, 1]

    def test_logs_invalid_limit_rejected(self, api):
        for bad in ("zero", "-1"):
            status, _, body = _request(api["base"], f"/api/logs?limit={bad}")
            assert status == 400
            assert "limit" in json.loads(body)["message"]

    def test_logs_oversized_limit_rejected(self, api):
        """limit beyond SQLite's INTEGER range must be 400, never OverflowError."""
        for bad in (str(2**63), str(10**30), str(2**100)):
            status, _, body = _request(api["base"], f"/api/logs?limit={bad}")
            assert status == 400
            payload = json.loads(body)
            assert payload["status"] == "error"
            assert "limit" in payload["message"]

    def test_logs_oversized_offset_rejected(self, api):
        for bad in (str(2**63), str(10**30), str(2**100)):
            status, _, body = _request(api["base"], f"/api/logs?offset={bad}")
            assert status == 400
            payload = json.loads(body)
            assert payload["status"] == "error"
            assert "offset" in payload["message"]

    def test_logs_int_parsing_tricks_rejected(self, api):
        """Python int() leniency must not leak through: separators, signs, non-ASCII digits."""
        # Digit separators ('1_000' == 1000 via int()).
        status, _, body = _request(api["base"], "/api/logs?limit=1_000")
        assert status == 400
        assert "limit" in json.loads(body)["message"]

        status, _, _ = _request(api["base"], "/api/logs?offset=1_0")
        assert status == 400

        # Explicit signs ('+5' parses, '-1' must be a 400 either way).
        status, _, _ = _request(api["base"], "/api/logs?limit=%2B5")
        assert status == 400

        # Non-ASCII digits ('١٢٣' == 123 via int()), percent-encoded in the URL.
        status, _, _ = _request(api["base"], f"/api/logs?limit={urllib.parse.quote('١٢٣')}")
        assert status == 400

    def test_logs_max_int64_bounds_still_served(self, api):
        """2**63 - 1 is the largest valid bound: valid input must keep working."""
        store = api["log_store"]
        store.clear()
        for i in range(3):
            store.add_log(_entry(device="LIGHT", dev_id=i))

        status, _, body = _request(api["base"], f"/api/logs?limit={2**63 - 1}")
        assert status == 200
        assert [entry["id"] for entry in json.loads(body)] == [2, 1, 0]

        status, _, body = _request(api["base"], f"/api/logs?offset={2**63 - 1}")
        assert status == 200
        assert json.loads(body) == []

    def test_logs_offset_paginates_in_memory(self, api):
        store = api["log_store"]
        store.clear()
        for i in range(6):
            store.add_log(_entry(device="LIGHT", dev_id=i))
        status, _, body = _request(api["base"], "/api/logs?offset=2&limit=2")
        assert status == 200
        assert [entry["id"] for entry in json.loads(body)] == [3, 2]

    def test_logs_since_epoch_in_memory(self, api):
        store = api["log_store"]
        store.clear()
        for i in range(5):
            entry = _entry(device="LIGHT", dev_id=i)
            entry["ts"] = 1000.0 + i
            store.add_log(entry)
        status, _, body = _request(api["base"], "/api/logs?since=1002")
        assert status == 200
        assert [entry["id"] for entry in json.loads(body)] == [4, 3, 2]

    def test_logs_invalid_offset_rejected(self, api):
        for bad in ("-1", "abc", "1.5"):
            status, _, body = _request(api["base"], f"/api/logs?offset={bad}")
            assert status == 400
            assert "offset" in json.loads(body)["message"]

    def test_logs_invalid_since_rejected(self, api):
        for bad in ("not-a-timestamp", "-5"):
            status, _, body = _request(api["base"], f"/api/logs?since={bad}")
            assert status == 400
            assert "since" in json.loads(body)["message"]


class TestPostCmd:
    def test_valid_command_dispatched(self, api):
        status, _, body = _request(api["base"], "/api/cmd", method="POST", body={
            "device": "LIGHT", "id": 2, "action": "ON", "data": {"x": 1},
        })
        assert status == 200
        assert json.loads(body)["status"] == "ok"
        api["mqtt"].send_command.assert_called_with("LIGHT", 2, "ON", {"x": 1})

    def test_invalid_device_rejected(self, api):
        status, _, body = _request(api["base"], "/api/cmd", method="POST", body={
            "device": "TV", "id": 1, "action": "ON",
        })
        assert status == 400
        assert json.loads(body)["status"] == "error"

    def test_invalid_action_for_device_rejected(self, api):
        status, _, _ = _request(api["base"], "/api/cmd", method="POST", body={
            "device": "DOOR", "id": 1, "action": "TOGGLE",
        })
        assert status == 400

    def test_oversized_payload_rejected(self, api):
        status, _, _ = _request(api["base"], "/api/cmd", method="POST", body={
            "device": "LIGHT", "id": 1, "action": "ON",
            "data": {"blob": "x" * 300},  # serialized JSON > 160 bytes
        })
        assert status == 400

    def test_malformed_json_rejected(self, api):
        req = urllib.request.Request(api["base"] + "/api/cmd", method="POST")
        raw = b"{not json"
        req.add_header("Content-Type", "application/json")
        req.add_header("Content-Length", str(len(raw)))
        try:
            with urllib.request.urlopen(req, data=raw, timeout=5) as resp:
                status = resp.status
        except urllib.error.HTTPError as err:
            status = err.code
        assert status == 400

    def test_missing_body_rejected(self, api):
        req = urllib.request.Request(api["base"] + "/api/cmd", method="POST")
        req.add_header("Content-Length", "0")
        try:
            with urllib.request.urlopen(req, data=b"", timeout=5) as resp:
                status = resp.status
        except urllib.error.HTTPError as err:
            status = err.code
        assert status == 400

    def test_broker_disconnected_returns_503(self, api):
        api["mqtt"].send_command.return_value = False
        try:
            status, _, _ = _request(api["base"], "/api/cmd", method="POST", body={
                "device": "LIGHT", "id": 1, "action": "OFF",
            })
        finally:
            api["mqtt"].send_command.return_value = True
        assert status == 503


class TestHeadRequests:
    def test_head_index_has_no_body(self, api):
        status, headers, body = _request(api["base"], "/", method="HEAD")
        assert status == 200
        assert body == b""
        assert int(headers["Content-Length"]) > 0

    def test_head_api_info_has_no_body(self, api):
        status, headers, body = _request(api["base"], "/api/info", method="HEAD")
        assert status == 200
        assert body == b""
        assert headers["Content-Type"] == "application/json"
        assert int(headers["Content-Length"]) > 0

    def test_head_traversal_has_no_body(self, api):
        status, _, body = _request(api["base"], "/static/../data/rules.json", method="HEAD")
        assert status in (403, 404)
        assert body == b""


class TestRuleEndpoints:
    def test_create_list_delete_rule_over_http(self, api):
        status, _, body = _request(api["base"], "/api/rules", method="POST", body={
            "name": "HTTP rule",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "hello"}],
        })
        assert status == 201
        rule = json.loads(body)["rule"]
        assert rule["name"] == "HTTP rule"

        status, _, body = _request(api["base"], "/api/rules")
        assert status == 200
        assert any(r["id"] == rule["id"] for r in json.loads(body))

        status, _, body = _request(api["base"], f"/api/rules/{rule['id']}", method="DELETE")
        assert status == 200
        status, _, _ = _request(api["base"], f"/api/rules/{rule['id']}", method="DELETE")
        assert status == 404

    def test_create_door_open_rule_rejected_over_http(self, api):
        status, _, body = _request(api["base"], "/api/rules", method="POST", body={
            "name": "Evil",
            "actions": [{"type": "command", "device": "DOOR", "id": 1, "action": "OPEN"}],
        })
        assert status == 400
        assert "DOOR OPEN" in json.loads(body)["message"]

    def test_create_ssrf_webhook_rule_rejected_over_http(self, api):
        status, _, _ = _request(api["base"], "/api/rules", method="POST", body={
            "name": "SSRF",
            "actions": [{"type": "webhook", "url": "http://169.254.169.254/meta"}],
        })
        assert status == 400

    def test_toggle_rule(self, api):
        status, _, body = _request(api["base"], "/api/rules", method="POST", body={
            "name": "Toggle me",
            "actions": [{"type": "notify", "message": "m"}],
        })
        rule = json.loads(body)["rule"]

        status, _, body = _request(api["base"], f"/api/rules/{rule['id']}/toggle", method="POST")
        assert status == 200
        assert json.loads(body)["rule"]["enabled"] is False

        status, _, _ = _request(api["base"], "/api/rules/badid!~/toggle", method="POST")
        assert status == 404

        api["engine"].delete_rule(rule["id"])

    def test_rule_events_endpoint(self, api):
        status, _, body = _request(api["base"], "/api/rules/events")
        assert status == 200
        assert isinstance(json.loads(body), list)

    def test_rule_test_endpoint(self, api):
        status, _, body = _request(api["base"], "/api/rules/test", method="POST", body={
            "rule": {
                "name": "dry",
                "conditions": [{"field": "data.temperature", "operator": "gt", "value": 30}],
                "actions": [{"type": "notify", "message": "m"}],
            },
            "sample": _entry(data={"temperature": 40}),
        })
        assert status == 200
        assert json.loads(body)["result"]["matched"] is True

    def test_clear_logs_endpoint(self, api):
        api["log_store"].add_log(_entry())
        status, _, body = _request(api["base"], "/api/clear", method="POST")
        assert status == 200
        assert api["log_store"].get_logs() == []


class TestConcurrentRequests:
    def test_parallel_mixed_requests(self, api):
        """Concurrent GET + POST traffic against the threaded server stays correct."""
        api["log_store"].clear()
        results = []
        lock = threading.Lock()

        def worker(n):
            for i in range(10):
                if n % 2 == 0:
                    status, _, _ = _request(api["base"], "/api/info")
                else:
                    status, _, _ = _request(api["base"], "/api/logs?device=LIGHT&limit=5")
                with lock:
                    results.append(status)

        threads = [threading.Thread(target=worker, args=(n,)) for n in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)
        assert not any(t.is_alive() for t in threads)
        assert results and all(s == 200 for s in results)
        assert len(results) == 60


# ---------------------------------------------------------------------------
# Phase 5C — Task C2: SSE 401 cold-join under the hardened profile
# ---------------------------------------------------------------------------

SSE_TEST_TOKEN = "sse-cold-join-token"


@pytest.fixture(scope="module")
def hardened_sse_api(tmp_path_factory):
    """Live hardened-profile server with a token, for SSE cold-join tests."""
    tmp_path_factory.mktemp("sse_hardened")
    log_store = LogStore(max_history=50)
    mqtt = MagicMock()
    mqtt.broker_host = "127.0.0.1"
    mqtt.broker_port = 1883
    mqtt.connected = True
    Handler = type("HardenedSseController", (ApiController,), {
        "log_store": log_store,
        "mqtt_service": mqtt,
        "rule_engine": None,
        "auth_token": SSE_TEST_TOKEN,
        "security_profile": "hardened",
    })
    server = ThreadedHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield {"base": f"http://127.0.0.1:{port}", "log_store": log_store}
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
    assert not thread.is_alive()


def _sse_handshake(base, headers=None):
    """SSE GET returning (status, headers) without consuming the stream body."""
    port = int(base.rsplit(":", 1)[1])
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("GET", "/api/stream", headers=headers or {})
        resp = conn.getresponse()
        result = (resp.status, dict(resp.getheaders()))
        # Release the socket fd held by the response reader so the server
        # side actually sees the disconnect (and its SSE slot is freed).
        resp.close()
        return result
    finally:
        conn.close()


class TestSseColdJoinHardened:
    """GET /api/stream must validate the token BEFORE entering the stream loop.

    Cold-join = a brand new client connection: no token → immediate 401 JSON
    (no event-stream headers, no hanging request); valid token → the SSE
    handshake completes with 200 + text/event-stream.
    """

    def test_sse_cold_join_without_token_is_immediate_401(self, hardened_sse_api):
        status, headers, body = _request(hardened_sse_api["base"], "/api/stream")
        assert status == 401
        assert headers["Content-Type"] == "application/json"
        assert headers.get("WWW-Authenticate") == 'Bearer realm="SmartHome"'
        assert json.loads(body)["message"] == "Unauthorized"

    def test_sse_cold_join_with_wrong_token_is_401(self, hardened_sse_api):
        status, _, _ = _request(
            hardened_sse_api["base"], "/api/stream",
            headers={"Authorization": "Bearer wrong"},
        )
        assert status == 401

    def test_sse_cold_join_with_token_completes_handshake(self, hardened_sse_api):
        status, headers = _sse_handshake(
            hardened_sse_api["base"],
            headers={"Authorization": f"Bearer {SSE_TEST_TOKEN}"},
        )
        assert status == 200
        assert headers["Content-Type"] == "text/event-stream"
        assert headers.get("Cache-Control") == "no-cache"
