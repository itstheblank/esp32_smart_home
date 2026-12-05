"""Task 4 security tests: toggleable HTTP auth/CORS + MQTT credentials/ACL.

Covers:
- Bearer/Basic token auth on write endpoints (401 + WWW-Authenticate) and
  pass-through when valid; GET endpoints stay open.
- /api/auth/status reporting {"authRequired": bool}.
- CORS origin allowlist vs wildcard vs mismatch (JSON, OPTIONS, SSE).
- 500 responses never leak internal exception details.
- MqttService optional username/password/TLS wiring (anonymous by default,
  password never printed to stdout).
- docker/emqx/acl.conf structural sanity (legacy fallback + scoped roles).

Runs the real handler through a live ThreadedHTTPServer (same pattern as
test_api_controller.py) with mocked MQTT; everything shuts down cleanly.
"""

import base64
import json
import threading
import urllib.error
import urllib.request
from http.server import HTTPServer
from pathlib import Path
from socketserver import ThreadingMixIn
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from controllers.api_controller import ApiController
from services.log_store import LogStore
from services.rfid_store import RfidWhitelistStore
from services.rule_engine import RuleEngine
from services import mqtt_service as mqtt_service_module
from services.mqtt_service import MqttService


REPO_ROOT = Path(__file__).resolve().parents[2]
ACL_FILE = REPO_ROOT / "docker" / "emqx" / "acl.conf"

TEST_TOKEN = "task4-secret-token"
OTHER_ORIGIN = "http://localhost:5173"
EVIL_ORIGIN = "http://evil.example.com"


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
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


def _make_handler_class(auth_token="", cors_allowed_origins="*", send_command=None, rfid_store=None):
    log_store = LogStore(max_history=50)
    mqtt = MagicMock()
    mqtt.broker_host = "127.0.0.1"
    mqtt.broker_port = 1883
    mqtt.connected = True
    mqtt.send_command = send_command if send_command is not None else MagicMock(return_value=True)

    handler_cls = type(
        "SecurityApiController",
        (ApiController,),
        {
            "log_store": log_store,
            "mqtt_service": mqtt,
            "rule_engine": None,
            "rfid_store": rfid_store,
            "auth_token": auth_token,
            "cors_allowed_origins": cors_allowed_origins,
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


@pytest.fixture(scope="module")
def auth_api(tmp_path_factory):
    """Live server with Bearer token auth + CORS origin allowlist enabled."""
    tmp = tmp_path_factory.mktemp("auth_rules")
    rfid_store = RfidWhitelistStore(rfid_file=str(tmp / "rfid.json"))
    handler_cls, log_store, mqtt = _make_handler_class(
        auth_token=TEST_TOKEN,
        cors_allowed_origins=f"{OTHER_ORIGIN},https://app.example.com",
        rfid_store=rfid_store,
    )
    rule_engine = RuleEngine(
        mqtt_service=mqtt,
        log_store=log_store,
        rules_file=str(tmp / "rules.json"),
        max_events=100,
    )
    handler_cls.rule_engine = rule_engine
    server, thread, base = _start_server(handler_cls)
    yield {"base": base, "log_store": log_store, "mqtt": mqtt}
    _stop_server(server, thread)
    with rule_engine._lock:
        for timer in list(rule_engine._timers.values()):
            timer.cancel()


@pytest.fixture(scope="module")
def open_api(tmp_path_factory):
    """Live server with auth disabled and wildcard CORS (default deployment)."""
    tmp = tmp_path_factory.mktemp("open_rules")
    rfid_store = RfidWhitelistStore(rfid_file=str(tmp / "rfid.json"))
    handler_cls, log_store, mqtt = _make_handler_class(rfid_store=rfid_store)
    rule_engine = RuleEngine(
        mqtt_service=mqtt,
        log_store=log_store,
        rules_file=str(tmp / "rules.json"),
        max_events=100,
    )
    handler_cls.rule_engine = rule_engine
    server, thread, base = _start_server(handler_cls)
    yield {"base": base, "log_store": log_store, "mqtt": mqtt}
    _stop_server(server, thread)
    with rule_engine._lock:
        for timer in list(rule_engine._timers.values()):
            timer.cancel()


def _request(
    base,
    path,
    method="GET",
    body=None,
    headers=None,
):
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


def _cmd_body(**overrides):
    payload = {"device": "LIGHT", "id": 2, "action": "ON", "data": {"x": 1}}
    payload.update(overrides)
    return payload


def _bearer(token):
    return {"Authorization": f"Bearer {token}"}


def _basic(user, password):
    raw = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    return {"Authorization": f"Basic {raw}"}


class TestAuthEnabledWriteEndpoints:
    def test_post_without_token_is_401_with_challenge(self, auth_api):
        status, headers, body = _request(
            auth_api["base"], "/api/cmd", method="POST", body=_cmd_body(),
            headers={"Origin": OTHER_ORIGIN},
        )
        assert status == 401
        assert headers.get("WWW-Authenticate") == 'Bearer realm="SmartHome"'
        # CORS headers must still be applied to the 401 for allowed origins.
        assert headers.get("Access-Control-Allow-Origin") == OTHER_ORIGIN
        assert json.loads(body)["message"] == "Unauthorized"
        auth_api["mqtt"].send_command.assert_not_called()

    def test_put_and_delete_without_token_are_401(self, auth_api):
        status, _, _ = _request(
            auth_api["base"], "/api/rules/rule-1", method="PUT", body={"name": "x"},
            headers={"Origin": OTHER_ORIGIN},
        )
        assert status == 401
        status, _, _ = _request(
            auth_api["base"], "/api/rules/rule-1", method="DELETE",
            headers={"Origin": OTHER_ORIGIN},
        )
        assert status == 401

    def test_post_with_wrong_token_is_401(self, auth_api):
        status, headers, _ = _request(
            auth_api["base"], "/api/cmd", method="POST", body=_cmd_body(),
            headers={**_bearer("wrong-token"), "Origin": OTHER_ORIGIN},
        )
        assert status == 401
        assert headers.get("WWW-Authenticate") == 'Bearer realm="SmartHome"'

    def test_post_with_valid_bearer_token_succeeds(self, auth_api):
        status, _, body = _request(
            auth_api["base"], "/api/cmd", method="POST", body=_cmd_body(),
            headers=_bearer(TEST_TOKEN),
        )
        assert status == 200
        assert json.loads(body)["status"] == "ok"
        auth_api["mqtt"].send_command.assert_called_with("LIGHT", 2, "ON", {"x": 1})

    def test_basic_auth_password_matching_token_succeeds(self, auth_api):
        status, _, body = _request(
            auth_api["base"], "/api/cmd", method="POST", body=_cmd_body(),
            headers=_basic("webuser", TEST_TOKEN),
        )
        assert status == 200
        assert json.loads(body)["status"] == "ok"

    def test_basic_auth_wrong_password_is_401(self, auth_api):
        status, _, _ = _request(
            auth_api["base"], "/api/cmd", method="POST", body=_cmd_body(),
            headers=_basic("webuser", "not-the-token"),
        )
        assert status == 401

    def test_clear_logs_requires_token(self, auth_api):
        auth_api["log_store"].add_log(_entry())
        status, _, _ = _request(auth_api["base"], "/api/clear", method="POST")
        assert status == 401
        status, _, body = _request(
            auth_api["base"], "/api/clear", method="POST", headers=_bearer(TEST_TOKEN)
        )
        assert status == 200
        assert json.loads(body)["status"] == "ok"
        assert auth_api["log_store"].get_logs() == []

    def test_rule_create_requires_token_but_succeeds_with_it(self, auth_api):
        payload = {
            "name": "Auth rule",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "hello"}],
        }
        status, _, _ = _request(auth_api["base"], "/api/rules", method="POST", body=payload)
        assert status == 401
        status, _, body = _request(
            auth_api["base"], "/api/rules", method="POST", body=payload,
            headers=_bearer(TEST_TOKEN),
        )
        assert status == 201
        rule = json.loads(body)["rule"]
        status, _, _ = _request(
            auth_api["base"], f"/api/rules/{rule['id']}", method="DELETE",
            headers=_bearer(TEST_TOKEN),
        )
        assert status == 200

    def test_get_endpoints_stay_open_without_token(self, auth_api):
        auth_api["log_store"].add_log(_entry())
        for path in ("/", "/api/info", "/api/logs", "/api/rules", "/api/rules/events", "/api/rfid"):
            status, _, _ = _request(auth_api["base"], path)
            assert status == 200, f"GET {path} must not require a token"

    def test_api_info_keeps_exact_contract(self, auth_api):
        status, _, body = _request(auth_api["base"], "/api/info")
        assert status == 200
        # Exact equality: /api/info must never grow new keys (Task 4 constraint).
        assert json.loads(body) == {"broker": "127.0.0.1", "port": 1883, "connected": True}


class TestAuthStatusEndpoint:
    def test_auth_status_enabled(self, auth_api):
        status, _, body = _request(auth_api["base"], "/api/auth/status")
        assert status == 200
        assert json.loads(body) == {"authRequired": True}

    def test_auth_status_disabled(self, open_api):
        status, _, body = _request(open_api["base"], "/api/auth/status")
        assert status == 200
        assert json.loads(body) == {"authRequired": False}


class TestAuthDisabledWriteEndpoints:
    def test_writes_allowed_without_header(self, open_api):
        status, _, body = _request(
            open_api["base"], "/api/cmd", method="POST", body=_cmd_body()
        )
        assert status == 200
        assert json.loads(body)["status"] == "ok"

    def test_options_preflight_allowed(self, open_api):
        status, headers, body = _request(open_api["base"], "/api/cmd", method="OPTIONS")
        assert status == 204
        assert headers.get("Access-Control-Allow-Origin") == "*"
        assert "Authorization" in headers.get("Access-Control-Allow-Headers", "")
        assert body == b""


class TestCorsOriginPolicy:
    def test_wildcard_default_allows_any_origin(self, open_api):
        status, headers, _ = _request(
            open_api["base"], "/api/logs", headers={"Origin": EVIL_ORIGIN}
        )
        assert status == 200
        assert headers.get("Access-Control-Allow-Origin") == "*"

    def test_allowlisted_origin_gets_exact_origin_back(self, auth_api):
        status, headers, _ = _request(
            auth_api["base"], "/api/logs", headers={"Origin": OTHER_ORIGIN}
        )
        assert status == 200
        assert headers.get("Access-Control-Allow-Origin") == OTHER_ORIGIN
        assert headers.get("Vary") == "Origin"

    def test_non_allowlisted_origin_gets_no_cors_header(self, auth_api):
        status, headers, _ = _request(
            auth_api["base"], "/api/logs", headers={"Origin": EVIL_ORIGIN}
        )
        assert status == 200  # read endpoints stay reachable...
        assert "Access-Control-Allow-Origin" not in headers  # ...but not CORS-readable

    def test_request_without_origin_gets_no_cors_header_under_allowlist(self, auth_api):
        status, headers, _ = _request(auth_api["base"], "/api/logs")
        assert status == 200
        assert "Access-Control-Allow-Origin" not in headers

    def test_options_preflight_respects_allowlist(self, auth_api):
        status, headers, _ = _request(
            auth_api["base"], "/api/cmd", method="OPTIONS",
            headers={"Origin": EVIL_ORIGIN},
        )
        assert status == 204
        assert "Access-Control-Allow-Origin" not in headers

        status, headers, _ = _request(
            auth_api["base"], "/api/cmd", method="OPTIONS",
            headers={"Origin": OTHER_ORIGIN},
        )
        assert status == 204
        assert headers.get("Access-Control-Allow-Origin") == OTHER_ORIGIN


class TestInternalErrorSanitization:
    def test_500_does_not_leak_exception_details(self, auth_api):
        auth_api["mqtt"].send_command.side_effect = RuntimeError("db password=hunter2 at 0x7f")
        try:
            status, _, body = _request(
                auth_api["base"], "/api/cmd", method="POST", body=_cmd_body(),
                headers=_bearer(TEST_TOKEN),
            )
        finally:
            auth_api["mqtt"].send_command.side_effect = None
        assert status == 500
        payload = json.loads(body)
        assert payload == {"status": "error", "message": "Internal server error"}
        assert "hunter2" not in body.decode("utf-8")

    def test_400_valueerror_messages_are_kept(self, auth_api):
        status, _, body = _request(
            auth_api["base"], "/api/cmd", method="POST",
            body=_cmd_body(device="TV"), headers=_bearer(TEST_TOKEN),
        )
        assert status == 400
        assert "Unsupported device" in json.loads(body)["message"]


class TestMqttServiceCredentials:
    @pytest.fixture
    def patched_client(self, monkeypatch):
        client = MagicMock()
        monkeypatch.setattr(mqtt_service_module.mqtt, "Client", MagicMock(return_value=client))
        return client

    def test_anonymous_by_default(self, patched_client):
        MqttService(log_store=LogStore())
        patched_client.username_pw_set.assert_not_called()
        patched_client.tls_set.assert_not_called()

    def test_empty_strings_resolve_to_anonymous(self, patched_client):
        MqttService(log_store=LogStore(), username="", password="", tls_ca_certs="")
        patched_client.username_pw_set.assert_not_called()
        patched_client.tls_set.assert_not_called()

    def test_credentials_are_passed_to_paho(self, patched_client):
        MqttService(log_store=LogStore(), username="server", password="s3cret")
        patched_client.username_pw_set.assert_called_once_with("server", "s3cret")

    def test_username_without_password_sends_none(self, patched_client):
        MqttService(log_store=LogStore(), username="server", password="")
        patched_client.username_pw_set.assert_called_once_with("server", None)

    def test_tls_ca_and_insecure_are_applied(self, patched_client):
        MqttService(
            log_store=LogStore(),
            username="server",
            password="p",
            tls_ca_certs="/etc/ssl/ca.pem",
            tls_insecure=True,
        )
        patched_client.tls_set.assert_called_once_with(ca_certs="/etc/ssl/ca.pem")
        patched_client.tls_insecure_set.assert_called_once_with(True)

    def test_tls_insecure_false_skips_insecure_set(self, patched_client):
        MqttService(log_store=LogStore(), tls_ca_certs="/etc/ssl/ca.pem")
        patched_client.tls_set.assert_called_once()
        patched_client.tls_insecure_set.assert_not_called()

    def test_password_never_printed_to_stdout(self, patched_client, capsys):
        service = MqttService(
            log_store=LogStore(), username="server", password="topsecret-pw"
        )
        # Connection failure path: the warning must not include the password.
        patched_client.connect.side_effect = Exception("connection refused")
        service.start()
        service.stop()
        captured = capsys.readouterr()
        assert "topsecret-pw" not in captured.out
        assert "topsecret-pw" not in captured.err

        # Callback failure paths must not leak it either.
        service._on_connect(patched_client, None, {}, 1, None)
        service._on_disconnect(patched_client, None, 7, None)
        captured = capsys.readouterr()
        assert "topsecret-pw" not in captured.out

    def test_broker_host_port_still_exposed(self, patched_client):
        service = MqttService(
            log_store=LogStore(), broker_host="10.0.0.5", broker_port=8883
        )
        assert service.broker_host == "10.0.0.5"
        assert service.broker_port == 8883


class TestAclConfStructuralSanity:
    @pytest.mark.parametrize(
        "needle",
        [
            "{allow, {security_profile, legacy}}",
            "{deny, all}.",
            "{username, {re, \"^dashboard$\"}}",
            '"esp32"',
            "ESP32_SmartHome_Core",
            '"smarthome/logs"',
            '"smarthome/cmd"',
            '{username, "server"}',
            '"smarthome/#"',
            '{username, "mobile"}',
        ],
    )
    def test_acl_contains_required_rules(self, needle):
        content = ACL_FILE.read_text(encoding="utf-8")
        assert needle in content, f"acl.conf must contain {needle!r}"

    def test_legacy_fallback_precedes_final_deny(self):
        content = ACL_FILE.read_text(encoding="utf-8")
        rule_lines = [
            line.strip()
            for line in content.splitlines()
            if line.strip().startswith(("allow", "deny", "{allow", "{deny"))
        ]
        legacy_index = next(
            i for i, line in enumerate(rule_lines) if line == "{allow, {security_profile, legacy}}."
        )
        deny_index = next(i for i, line in enumerate(rule_lines) if line == "{deny, all}.")
        assert legacy_index < deny_index, "legacy allow must be evaluated before final deny"

    def test_entrypoint_renders_both_profiles(self):
        script = (REPO_ROOT / "docker" / "emqx" / "entrypoint.sh").read_text(encoding="utf-8")
        assert "{allow, {security_profile, legacy}}" in script
        assert "EMQX_AUTHORIZATION__NO_MATCH" in script
        assert "/usr/bin/docker-entrypoint.sh" in script

    def test_entrypoint_bootstrap_declares_hash_type(self):
        # The generated bootstrap CSV has 4 columns (user_id,password_hash,
        # salt,is_superuser): the authenticator HOCON must declare
        # bootstrap_type = hash or EMQX falls back to "plain" parsing.
        script = (REPO_ROOT / "docker" / "emqx" / "entrypoint.sh").read_text(encoding="utf-8")
        assert "bootstrap_type = hash" in script

    def test_entrypoint_keeps_rendered_acl_readable_by_emqx(self):
        # The entrypoint runs as root while EMQX runs as the "emqx" user and
        # the auth branch sets umask 077: the rendered acl.conf must end up
        # readable (0644 / emqx:emqx), not a root-only 0600 file.
        script = (REPO_ROOT / "docker" / "emqx" / "entrypoint.sh").read_text(encoding="utf-8")
        assert "chmod 0644 \"$ACTIVE_ACL\"" in script
        assert "chown emqx:emqx \"$ACTIVE_ACL\"" in script

    def test_compose_defaults_are_backwards_compatible(self):
        compose = (REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8")
        assert "EMQX_AUTH_ENABLED=${EMQX_AUTH_ENABLED:-false}" in compose
        assert "EMQX_SECURITY_PROFILE=${EMQX_SECURITY_PROFILE:-legacy}" in compose
        assert "SERVER_AUTH_TOKEN=${SERVER_AUTH_TOKEN:-}" in compose
        assert "CORS_ALLOWED_ORIGINS=${CORS_ALLOWED_ORIGINS:-*}" in compose
