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
- Phase 5A PKI foundation: openssl-only scripts/gen-certs.sh + gitignored
  certs/ directory (plans/phase-5-security-hardening.md Task A1).
- Phase 5A broker TLS listener: entrypoint-generated emqx-tls.hocon
  (mqtts 8883), compose ports + read-only cert mounts, Dockerfile
  EXPOSE (Task A2). The former WSS listener (:8084) and `mobile` broker
  role are removed; tests also pin their absence.

Runs the real handler through a live ThreadedHTTPServer (same pattern as
test_api_controller.py) with mocked MQTT; everything shuts down cleanly.
"""

import base64
import http.client
import json
import os
import re
import shutil
import ssl
import stat
import subprocess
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
GITIGNORE_FILE = REPO_ROOT / ".gitignore"
COMPOSE_FILE = REPO_ROOT / "docker-compose.yml"
BROKER_DOCKERFILE = REPO_ROOT / "Dockerfile"
ENTRYPOINT_FILE = REPO_ROOT / "docker" / "emqx" / "entrypoint.sh"
GEN_CERTS_SCRIPT = REPO_ROOT / "scripts" / "gen-certs.sh"
STOCK_ENTRYPOINT_LINE = 'exec /usr/bin/docker-entrypoint.sh "$@"'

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


def _make_handler_class(
    auth_token="", cors_allowed_origins="*", send_command=None, rfid_store=None,
    security_profile="legacy",
):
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
            "security_profile": security_profile,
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
    """Live hardened-profile server with Bearer token auth + CORS allowlist."""
    tmp = tmp_path_factory.mktemp("auth_rules")
    rfid_store = RfidWhitelistStore(rfid_file=str(tmp / "rfid.json"))
    handler_cls, log_store, mqtt = _make_handler_class(
        auth_token=TEST_TOKEN,
        cors_allowed_origins=f"{OTHER_ORIGIN},https://app.example.com",
        rfid_store=rfid_store,
        security_profile="hardened",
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

    def test_api_info_keeps_exact_contract(self, auth_api):
        status, _, body = _request(
            auth_api["base"], "/api/info", headers=_bearer(TEST_TOKEN)
        )
        assert status == 200
        # Exact equality: /api/info must never grow new keys (Task 4 constraint).
        assert json.loads(body) == {"broker": "127.0.0.1", "port": 1883, "connected": True}


# ---------------------------------------------------------------------------
# Phase 5C — Task C2: profile-parametrized GET/HEAD gating + /api/health
# ---------------------------------------------------------------------------

# Read-only API endpoints that must require Bearer auth under the hardened
# profile (SSE /api/stream covered separately: token must be validated before
# the stream loop starts).
HARDENED_GATED_GET_PATHS = (
    "/api/info",
    "/api/logs",
    "/api/rules",
    "/api/rules/events",
    "/api/rfid",
    "/api/stats/energy",
)

SERVER_DOCKERFILE = REPO_ROOT / "server" / "Dockerfile"


def _sse_handshake(base, path, headers=None):
    """Performs an SSE GET and returns (status, headers) without reading the body.

    The server keeps the stream open (heartbeats every 15s), so the response
    body must never be consumed by tests; closing the socket triggers the
    handler's BrokenPipeError cleanup path.
    """
    port = int(base.rsplit(":", 1)[1])
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("GET", path, headers=headers or {})
        resp = conn.getresponse()
        result = (resp.status, dict(resp.getheaders()))
        # Release the socket fd held by the response reader so the server
        # side actually sees the disconnect (and its SSE slot is freed).
        resp.close()
        return result
    finally:
        conn.close()


class TestHardenedGetGating:
    """Task C2: under the hardened profile, read APIs require Bearer auth."""

    def test_gated_gets_are_401_without_token_in_hardened(self, auth_api):
        auth_api["log_store"].add_log(_entry())
        for path in HARDENED_GATED_GET_PATHS:
            status, headers, body = _request(auth_api["base"], path)
            assert status == 401, f"GET {path} must require a token in hardened"
            assert headers.get("WWW-Authenticate") == 'Bearer realm="SmartHome"'
            assert json.loads(body)["message"] == "Unauthorized"

    def test_gated_gets_are_200_with_token_in_hardened(self, auth_api):
        auth_api["log_store"].add_log(_entry())
        for path in HARDENED_GATED_GET_PATHS:
            status, _, _ = _request(
                auth_api["base"], path, headers=_bearer(TEST_TOKEN)
            )
            assert status == 200, f"GET {path} must succeed with a valid token"

    def test_sse_cold_join_is_401_without_token_in_hardened(self, auth_api):
        """The token must be validated BEFORE entering the SSE stream loop."""
        status, headers, body = _request(auth_api["base"], "/api/stream")
        assert status == 401
        assert headers.get("Content-Type") == "application/json"
        assert json.loads(body)["message"] == "Unauthorized"

    def test_sse_with_token_starts_stream_in_hardened(self, auth_api):
        status, headers = _sse_handshake(
            auth_api["base"], "/api/stream", headers=_bearer(TEST_TOKEN)
        )
        assert status == 200
        assert headers.get("Content-Type") == "text/event-stream"

    def test_head_gated_endpoint_is_401_without_token_in_hardened(self, auth_api):
        status, _, _ = _request(auth_api["base"], "/api/logs", method="HEAD")
        assert status == 401


class TestHardenedAlwaysOpenEndpoints:
    """Task C2: dashboard/static/health/auth-status stay reachable in hardened."""

    @pytest.mark.parametrize(
        "path", ["/", "/rules", "/static/css/style.css", "/api/health", "/api/auth/status"]
    )
    def test_open_without_token_in_hardened(self, auth_api, path):
        status, _, _ = _request(auth_api["base"], path)
        assert status == 200, f"{path} must stay reachable without a token"

    def test_health_reports_no_broker_internals(self, auth_api):
        status, _, body = _request(auth_api["base"], "/api/health")
        assert status == 200
        payload = json.loads(body)
        assert payload["connected"] is True
        assert "broker" not in payload, "health must not disclose broker topology"
        assert "port" not in payload, "health must not disclose broker topology"

    def test_legacy_profile_keeps_gets_open_without_token(self, open_api):
        # Legacy escape hatch: today's behaviour, GETs stay open.
        open_api["log_store"].add_log(_entry())
        for path in (*HARDENED_GATED_GET_PATHS, "/"):
            status, _, _ = _request(open_api["base"], path)
            assert status == 200, f"GET {path} must stay open in legacy"

    def test_legacy_sse_stays_open_without_token(self, open_api):
        status, headers = _sse_handshake(open_api["base"], "/api/stream")
        assert status == 200
        assert headers.get("Content-Type") == "text/event-stream"


class TestHealthEndpointContract:
    def test_dockerfile_healthcheck_targets_health_endpoint(self):
        dockerfile = SERVER_DOCKERFILE.read_text(encoding="utf-8")
        assert "http://127.0.0.1:5000/api/health" in dockerfile, (
            "HEALTHCHECK must probe the always-open /api/health endpoint"
        )
        assert "/api/info" not in dockerfile, (
            "HEALTHCHECK must not depend on the auth-gated /api/info endpoint"
        )

    def test_dockerfile_healthcheck_probes_https_when_web_tls_cert_set(self):
        # Phase E2: with WEB_TLS_CERT configured the loopback probe speaks
        # TLS; the plain-HTTP probe remains the fallback for the unset case.
        dockerfile = SERVER_DOCKERFILE.read_text(encoding="utf-8")
        assert "WEB_TLS_CERT" in dockerfile, (
            "HEALTHCHECK must be conditional on WEB_TLS_CERT"
        )
        assert "https://127.0.0.1:5000/api/health" in dockerfile, (
            "HEALTHCHECK must probe https:// when WEB_TLS_CERT is configured"
        )
        assert "create_default_context" in dockerfile, (
            "the TLS probe must verify the server cert against a CA file"
        )

    def test_dockerfile_healthcheck_checks_ca_file_existence(self):
        # Phase E review L2: the probe must honour an optional WEB_TLS_CA and
        # only pass CA files that actually exist on disk to
        # ssl.create_default_context (a configured-but-missing CA file must
        # not crash the probe with FileNotFoundError).
        dockerfile = SERVER_DOCKERFILE.read_text(encoding="utf-8")
        assert "WEB_TLS_CA" in dockerfile, (
            "the probe must check the optional WEB_TLS_CA override"
        )
        assert "MQTT_TLS_CA" in dockerfile, (
            "the probe must keep checking MQTT_TLS_CA"
        )
        assert "os.path.isfile" in dockerfile, (
            "the probe must verify CA file existence before loading it"
        )


@pytest.fixture(scope="module")
def pem_cert(tmp_path_factory):
    """A real (throwaway) PEM certificate for the healthcheck probe tests."""
    if shutil.which("openssl") is None:
        pytest.skip("openssl CLI not available (skip cleanly instead of erroring)")
    out = tmp_path_factory.mktemp("healthcheck_pki")
    subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048",
            "-keyout", str(out / "key.pem"), "-out", str(out / "ca.pem"),
            "-days", "2", "-nodes", "-subj", "/CN=Healthcheck Test CA",
            "-addext", "basicConstraints=critical,CA:TRUE",
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return out / "ca.pem"


class TestDockerfileHealthcheckCaSelection:
    """Phase E review L2 — functional: extract the HEALTHCHECK python probe
    from server/Dockerfile and execute it with a stubbed urlopen.

    CA candidate order: WEB_TLS_CA -> MQTT_TLS_CA -> /run/certs/ca.crt. The
    first *existing* file is passed as cafile; when none exists the probe
    must fall back to the system trust store (ssl.create_default_context())
    instead of crashing with FileNotFoundError. With WEB_TLS_CERT unset the
    plain-HTTP probe runs with context=None.
    """

    HEALTHCHECK_RE = re.compile(r'CMD python3 -c "(.*)"\s*\|\| exit 1')

    def _exec_probe(self, monkeypatch, run_certs_ca_exists):
        """Runs the extracted probe code; returns (cafile_calls, probe_calls)."""
        import ssl as ssl_module
        import urllib.request as urllib_request_module

        dockerfile = SERVER_DOCKERFILE.read_text(encoding="utf-8")
        match = self.HEALTHCHECK_RE.search(dockerfile)
        assert match, "HEALTHCHECK must run a python3 -c probe"
        code = match.group(1)

        cafile_calls = []
        probe_calls = []
        real_create = ssl_module.create_default_context

        def spy_create_default_context(*args, **kwargs):
            cafile_calls.append(kwargs.get("cafile"))
            cafile = kwargs.get("cafile")
            if cafile and not real_isfile(cafile):
                # Selection-only path (e.g. the faked /run/certs/ca.crt):
                # record which file was chosen without loading it.
                return MagicMock()
            return real_create(*args, **kwargs)

        def fake_urlopen(url, timeout=None, context=None):
            probe_calls.append((url, context))
            return MagicMock()

        real_isfile = os.path.isfile

        def fake_isfile(path):
            if path == "/run/certs/ca.crt":
                return run_certs_ca_exists
            return real_isfile(path)

        monkeypatch.setattr(ssl_module, "create_default_context", spy_create_default_context)
        monkeypatch.setattr(urllib_request_module, "urlopen", fake_urlopen)
        monkeypatch.setattr(os.path, "isfile", fake_isfile)
        exec(code, {})
        return cafile_calls, probe_calls

    def test_plain_http_probe_when_web_tls_cert_unset(self, monkeypatch):
        for key in ("WEB_TLS_CERT", "WEB_TLS_KEY", "WEB_TLS_CA", "MQTT_TLS_CA"):
            monkeypatch.delenv(key, raising=False)
        cafile_calls, probe_calls = self._exec_probe(
            monkeypatch, run_certs_ca_exists=False
        )
        assert probe_calls == [("http://127.0.0.1:5000/api/health", None)]
        assert cafile_calls == []

    def test_prefers_existing_web_tls_ca(self, monkeypatch, pem_cert):
        monkeypatch.setenv("WEB_TLS_CERT", "/run/certs/server.crt")
        monkeypatch.setenv("WEB_TLS_CA", str(pem_cert))
        monkeypatch.delenv("MQTT_TLS_CA", raising=False)
        cafile_calls, probe_calls = self._exec_probe(
            monkeypatch, run_certs_ca_exists=True
        )
        assert probe_calls[0][0] == "https://127.0.0.1:5000/api/health"
        assert cafile_calls == [str(pem_cert)]
        assert isinstance(probe_calls[0][1], ssl.SSLContext)

    def test_falls_back_to_existing_mqtt_tls_ca(self, monkeypatch, pem_cert):
        monkeypatch.setenv("WEB_TLS_CERT", "/run/certs/server.crt")
        monkeypatch.delenv("WEB_TLS_CA", raising=False)
        monkeypatch.setenv("MQTT_TLS_CA", str(pem_cert))
        cafile_calls, probe_calls = self._exec_probe(
            monkeypatch, run_certs_ca_exists=True
        )
        assert probe_calls[0][0] == "https://127.0.0.1:5000/api/health"
        assert cafile_calls == [str(pem_cert)]

    def test_falls_back_to_run_certs_ca(self, monkeypatch, pem_cert):
        monkeypatch.setenv("WEB_TLS_CERT", "/run/certs/server.crt")
        monkeypatch.delenv("WEB_TLS_CA", raising=False)
        monkeypatch.delenv("MQTT_TLS_CA", raising=False)
        cafile_calls, probe_calls = self._exec_probe(
            monkeypatch, run_certs_ca_exists=True
        )
        assert cafile_calls == ["/run/certs/ca.crt"]
        assert probe_calls[0][0] == "https://127.0.0.1:5000/api/health"

    def test_missing_ca_files_fall_back_to_system_trust_store(self, monkeypatch):
        # The old probe called ssl.create_default_context(cafile='/run/certs/ca.crt')
        # unconditionally: with no CA file on disk that raised FileNotFoundError
        # and the container was marked unhealthy. It must instead use the
        # system trust store (cafile=None) and keep probing.
        monkeypatch.setenv("WEB_TLS_CERT", "/run/certs/server.crt")
        monkeypatch.delenv("WEB_TLS_CA", raising=False)
        monkeypatch.delenv("MQTT_TLS_CA", raising=False)
        cafile_calls, probe_calls = self._exec_probe(
            monkeypatch, run_certs_ca_exists=False
        )
        assert cafile_calls == [None]
        assert probe_calls[0][0] == "https://127.0.0.1:5000/api/health"
        assert isinstance(probe_calls[0][1], ssl.SSLContext)


class TestPhaseEWebTlsCompose:
    """Phase E — Task E2: native HTTPS on the web server (compose wiring)."""

    def test_compose_wires_web_tls_cert_key_and_mounts(self):
        compose = COMPOSE_FILE.read_text(encoding="utf-8")
        assert "WEB_TLS_CERT=${WEB_TLS_CERT-/run/certs/server.crt}" in compose
        assert "WEB_TLS_KEY=${WEB_TLS_KEY-/run/certs/server.key}" in compose
        assert "./certs/server.crt:/run/certs/server.crt:ro" in compose
        assert "./certs/server.key:/run/certs/server.key:ro" in compose

    def test_compose_publishes_https_port_not_plaintext(self):
        compose = COMPOSE_FILE.read_text(encoding="utf-8")
        assert '"${WEB_PUBLISH_PORT:-8443}:5000"' in compose, (
            "the dashboard must be published on the HTTPS port (8443 -> TLS 5000)"
        )
        assert '"5000:5000"' not in compose, (
            "the plaintext-looking 5000:5000 publish must be replaced by 8443:5000"
        )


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
            auth_api["base"], "/api/logs",
            headers={"Origin": OTHER_ORIGIN, **_bearer(TEST_TOKEN)},
        )
        assert status == 200
        assert headers.get("Access-Control-Allow-Origin") == OTHER_ORIGIN
        assert headers.get("Vary") == "Origin"

    def test_non_allowlisted_origin_gets_no_cors_header(self, auth_api):
        status, headers, _ = _request(
            auth_api["base"], "/api/logs",
            headers={"Origin": EVIL_ORIGIN, **_bearer(TEST_TOKEN)},
        )
        assert status == 200  # read endpoints stay reachable with a token...
        assert "Access-Control-Allow-Origin" not in headers  # ...but not CORS-readable

    def test_request_without_origin_gets_no_cors_header_under_allowlist(self, auth_api):
        status, headers, _ = _request(
            auth_api["base"], "/api/logs", headers=_bearer(TEST_TOKEN)
        )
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
        patched_client.tls_set.assert_called_once_with(
            ca_certs="/etc/ssl/ca.pem", cert_reqs=ssl.CERT_REQUIRED
        )
        patched_client.tls_insecure_set.assert_called_once_with(True)

    def test_tls_insecure_false_is_explicit(self, patched_client):
        # Phase E1: the insecure flag is always forwarded explicitly, so the
        # effective posture never silently depends on the paho default.
        MqttService(log_store=LogStore(), tls_ca_certs="/etc/ssl/ca.pem")
        patched_client.tls_set.assert_called_once()
        patched_client.tls_insecure_set.assert_called_once_with(False)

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
        ],
    )
    def test_acl_contains_required_rules(self, needle):
        content = ACL_FILE.read_text(encoding="utf-8")
        assert needle in content, f"acl.conf must contain {needle!r}"

    def test_acl_contains_no_mobile_role(self):
        content = ACL_FILE.read_text(encoding="utf-8")
        assert '{username, "mobile"}' not in content, (
            "the mobile broker role ACL block must stay removed"
        )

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

    def test_compose_server_auth_env_still_configurable(self):
        # Task 4 leftovers that Phase B/C may tighten but must keep
        # configurable. Phase E1 drops the stale ":-*" CORS default: the
        # hardened profile (compose default) refuses "*" at startup, so the
        # fallback had to become an empty allowlist.
        compose = (REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8")
        assert "SERVER_AUTH_TOKEN=${SERVER_AUTH_TOKEN:-}" in compose
        assert "CORS_ALLOWED_ORIGINS=${CORS_ALLOWED_ORIGINS:-}" in compose
        assert "CORS_ALLOWED_ORIGINS=${CORS_ALLOWED_ORIGINS:-*}" not in compose


# ---------------------------------------------------------------------------
# Phase 5A — Task A1: PKI foundation (openssl-only cert generation script)
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    shutil.which("openssl") is None,
    reason="openssl CLI not available (L4: skip cleanly instead of erroring)",
)
class TestPhaseACertGeneration:
    """Task A1: scripts/gen-certs.sh + gitignored certs/ directory."""

    def _run_gen_certs(self, *args):
        # Executed directly (no shell) so the shebang + executable bit are
        # exercised exactly like a user invoking `scripts/gen-certs.sh`.
        return subprocess.run(
            [str(GEN_CERTS_SCRIPT), *args],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=180,
        )

    def _cert_text(self, path):
        proc = subprocess.run(
            [
                "openssl",
                "x509",
                "-in",
                str(path),
                "-noout",
                "-subject",
                "-ext",
                "subjectAltName,basicConstraints,extendedKeyUsage",
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
        # openssl -text renders IP SANs as "IP Address:..."; normalise so the
        # assertions read like the SAN entries passed to openssl itself.
        return proc.stdout.replace("IP Address:", "IP:")

    def _verify_against_ca(self, ca_crt, *certs):
        return subprocess.run(
            [
                "openssl",
                "verify",
                "-CAfile",
                str(ca_crt),
                *[str(c) for c in certs],
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        ).stdout

    def test_gitignore_ignores_certs_directory(self):
        lines = [line.strip() for line in GITIGNORE_FILE.read_text(encoding="utf-8").splitlines()]
        assert "/certs/" in lines, (
            ".gitignore must contain the repo-root-anchored '/certs/' entry (L1)"
        )

    def test_gitignore_ground_truth_check_ignore(self):
        # git check-ignore is the ground truth for "private keys never get
        # committed": the generated PKI artifacts must all be ignored.
        for rel in (
            "certs/README.md",
            "certs/ca.key",
            "certs/ca.crt",
            "certs/server.key",
            "certs/server.crt",
            "certs/broker.key",
            "certs/broker.crt",
            "certs/esp32.key",
        ):
            proc = subprocess.run(
                ["git", "check-ignore", "-q", rel],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=30,
            )
            assert proc.returncode == 0, f"{rel} must be git-ignored"

    def test_gen_certs_script_exists_executable_openssl_only(self):
        assert GEN_CERTS_SCRIPT.is_file(), "scripts/gen-certs.sh must exist"
        assert os.access(GEN_CERTS_SCRIPT, os.X_OK), "scripts/gen-certs.sh must be executable"
        text = GEN_CERTS_SCRIPT.read_text(encoding="utf-8")
        assert text.startswith("#!"), "gen-certs.sh needs a shebang"
        assert "set -euo pipefail" in text, "gen-certs.sh must fail fast (set -euo pipefail)"
        assert "openssl" in text, "gen-certs.sh must use openssl"
        for banned in ("cfssl", "mkcert", "certbot", "easyrsa", "minica"):
            assert banned not in text, f"gen-certs.sh must rely on openssl only (found {banned!r})"

    def test_gen_certs_generates_full_pki_and_chains_verify(self, tmp_path):
        out = tmp_path / "pki"
        lan_ip = "192.168.1.50"
        proc = self._run_gen_certs("--out-dir", str(out), lan_ip)
        assert proc.returncode == 0, f"gen-certs.sh failed:\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"

        for name in (
            "ca.key",
            "ca.crt",
            "server.key",
            "server.crt",
            "broker.key",
            "broker.crt",
            "esp32.key",
            "esp32.crt",
            "README.md",
        ):
            assert (out / name).is_file(), f"missing generated artifact {name}"

        ca_text = self._cert_text(out / "ca.crt")
        assert "SmartHome Root CA" in ca_text, "CA subject CN must be 'SmartHome Root CA'"
        assert "CA:TRUE" in ca_text, "root certificate must be a CA"

        verify_out = self._verify_against_ca(
            out / "ca.crt", out / "server.crt", out / "broker.crt", out / "esp32.crt"
        )
        assert verify_out.count(": OK") == 3, f"all leaf certs must chain-verify:\n{verify_out}"

        server_text = self._cert_text(out / "server.crt")
        for san in (
            "DNS:localhost",
            "DNS:smart-home-server.local",
            "IP:127.0.0.1",
            f"IP:{lan_ip}",
        ):
            assert san in server_text, f"server cert SANs missing {san!r}"
        assert "Server Authentication" in server_text, "server cert must be serverAuth"

        broker_text = self._cert_text(out / "broker.crt")
        for san in (
            "DNS:broker.smart-home.local",
            "DNS:broker",
            "DNS:smart-home-emqx",
            "DNS:localhost",
            "IP:127.0.0.1",
            f"IP:{lan_ip}",
        ):
            assert san in broker_text, f"broker cert SANs missing {san!r}"

        esp32_text = self._cert_text(out / "esp32.crt")
        assert "Client Authentication" in esp32_text, "esp32 cert must be clientAuth (mTLS follow-up)"

        for key in ("ca.key", "server.key", "broker.key", "esp32.key"):
            mode = stat.S_IMODE((out / key).stat().st_mode)
            assert mode == 0o600, f"{key} must be owner-readable only (0600), got {oct(mode)}"

        readme = (out / "README.md").read_text(encoding="utf-8")
        for needle in (
            "ca.crt",
            "server.crt",
            "server.key",
            "broker.crt",
            "broker.key",
            "firmware",
            "mobile",
            "UID 1000",
            "chown 1000:1000",
        ):
            assert needle in readme, f"README.md distribution notes must mention {needle!r}"

    def test_gen_certs_broker_cert_verifies_for_compose_hostnames(self, tmp_path):
        # Phase E review C1: docker-compose points the server at
        # MQTT_BROKER=broker (the compose service name, container_name
        # smart-home-emqx). paho verifies that hostname against the broker
        # leaf certificate, so the SAN list must cover the compose DNS names
        # (and localhost) or every mqtts:// connection fails verification.
        out = tmp_path / "pki"
        proc = self._run_gen_certs("--out-dir", str(out))
        assert proc.returncode == 0, f"gen-certs.sh failed:\n{proc.stdout}\n{proc.stderr}"
        for hostname in ("broker", "smart-home-emqx", "broker.smart-home.local", "localhost"):
            verify = subprocess.run(
                [
                    "openssl",
                    "verify",
                    "-CAfile",
                    str(out / "ca.crt"),
                    "-verify_hostname",
                    hostname,
                    str(out / "broker.crt"),
                ],
                capture_output=True,
                text=True,
                timeout=30,
            )
            assert verify.returncode == 0, (
                f"broker.crt must verify for hostname {hostname!r}:\n"
                f"{verify.stdout}{verify.stderr}"
            )

    def test_gen_certs_defaults_to_repo_certs_dir(self, tmp_path):
        # Hermetic default-path check: copy the script into a fake repo root
        # (scripts/gen-certs.sh) so the default output <repo>/certs is
        # exercised without ever writing keys into the real workspace.
        fake_repo = tmp_path / "repo"
        (fake_repo / "scripts").mkdir(parents=True)
        shutil.copy2(GEN_CERTS_SCRIPT, fake_repo / "scripts" / "gen-certs.sh")
        os.chmod(fake_repo / "scripts" / "gen-certs.sh", 0o755)
        proc = subprocess.run(
            [str(fake_repo / "scripts" / "gen-certs.sh")],
            cwd=str(fake_repo),
            capture_output=True,
            text=True,
            timeout=180,
        )
        assert proc.returncode == 0, f"gen-certs.sh failed:\n{proc.stdout}\n{proc.stderr}"
        certs = fake_repo / "certs"
        for name in ("ca.crt", "ca.key", "server.crt", "broker.crt", "esp32.crt", "README.md"):
            assert (certs / name).is_file(), f"default run must create certs/{name}"

    def test_gen_certs_regenerates_over_existing_files(self, tmp_path):
        out = tmp_path / "pki"
        first = self._run_gen_certs("--out-dir", str(out))
        assert first.returncode == 0, first.stderr
        second = self._run_gen_certs("--out-dir", str(out))
        assert second.returncode == 0, f"regeneration must overwrite cleanly:\n{second.stderr}"
        self._verify_against_ca(out / "ca.crt", out / "server.crt", out / "broker.crt")

    def test_gen_certs_reuse_ca_and_multi_ip_sans(self, tmp_path):
        out = tmp_path / "pki"
        first = self._run_gen_certs("--out-dir", str(out), "192.168.102.160")
        assert first.returncode == 0, first.stderr
        ca_before = (out / "ca.crt").read_bytes()

        second = self._run_gen_certs(
            "--out-dir", str(out), "--reuse-ca", "10.20.30.40,192.168.137.1"
        )
        assert second.returncode == 0, second.stderr
        assert (out / "ca.crt").read_bytes() == ca_before, (
            "--reuse-ca must preserve the existing root CA"
        )
        self._verify_against_ca(
            out / "ca.crt", out / "server.crt", out / "broker.crt", out / "esp32.crt"
        )
        server_text = self._cert_text(out / "server.crt")
        broker_text = self._cert_text(out / "broker.crt")
        for ip in ("10.20.30.40", "192.168.137.1"):
            assert f"IP:{ip}" in server_text
            assert f"IP:{ip}" in broker_text

    def test_gen_certs_fails_fast_on_directory_shaped_targets(self, tmp_path):
        # Docker creates a *directory* on the host for a bind-mount source that
        # does not exist yet (legacy 'docker compose up' without certs/). The
        # script must refuse to clobber that with a confusing openssl error and
        # instead fail fast with remediation.
        out = tmp_path / "pki"
        out.mkdir()
        (out / "broker.crt").mkdir()
        proc = self._run_gen_certs("--out-dir", str(out))
        assert proc.returncode != 0, "must refuse to write over a directory"
        combined = proc.stdout + proc.stderr
        assert "broker.crt" in combined, "error must name the offending path"
        assert "directory" in combined.lower(), "error must explain it is a directory"

    def test_gen_certs_rejects_malformed_lan_ip(self, tmp_path):
        out = tmp_path / "pki"
        proc = self._run_gen_certs("--out-dir", str(out), "999.1.2; rm -rf /")
        assert proc.returncode != 0, "non-IPv4 LAN argument must be rejected"
        assert not (out / "ca.crt").is_file(), "validation must happen before any key is written"

    def test_gen_certs_ca_key_is_4096_bit_rsa(self, tmp_path):
        # L3: the 10-year root CA must use a 4096-bit RSA key (leaf keys can
        # stay 2048-bit; only the long-lived trust anchor is upgraded).
        out = tmp_path / "pki"
        proc = self._run_gen_certs("--out-dir", str(out))
        assert proc.returncode == 0, f"gen-certs.sh failed:\n{proc.stdout}\n{proc.stderr}"
        text = subprocess.run(
            ["openssl", "x509", "-in", str(out / "ca.crt"), "-noout", "-text"],
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        ).stdout
        match = re.search(r"Public-Key:\s*\((\d+) bit\)", text)
        assert match, f"CA public key size not found in cert text:\n{text}"
        assert int(match.group(1)) >= 4096, (
            f"root CA key must be >= 4096 bits, got {match.group(1)}"
        )

    def test_gen_certs_leaf_certs_are_critical_ca_false(self, tmp_path):
        # L3: leaves must never be usable as CAs — basicConstraints must be
        # marked critical AND carry CA:FALSE on every leaf certificate.
        out = tmp_path / "pki"
        proc = self._run_gen_certs("--out-dir", str(out))
        assert proc.returncode == 0, f"gen-certs.sh failed:\n{proc.stdout}\n{proc.stderr}"
        for leaf in ("server.crt", "broker.crt", "esp32.crt"):
            text = subprocess.run(
                ["openssl", "x509", "-in", str(out / leaf), "-noout", "-ext", "basicConstraints"],
                capture_output=True,
                text=True,
                check=True,
                timeout=30,
            ).stdout
            assert "critical" in text.lower(), f"{leaf}: basicConstraints must be critical"
            assert "CA:FALSE" in text, f"{leaf}: basicConstraints must be CA:FALSE"

    def test_gen_certs_surfaces_openssl_errors_on_failure(self, tmp_path):
        # N1: a failing openssl must not have its stderr hidden behind
        # 2>/dev/null — the root cause must reach the operator.
        shim_dir = tmp_path / "shim"
        shim_dir.mkdir()
        shim = shim_dir / "openssl"
        shim.write_text(
            "#!/bin/sh\necho 'boom: simulated openssl failure' >&2\nexit 1\n",
            encoding="utf-8",
        )
        shim.chmod(0o755)
        env = dict(os.environ)
        env["PATH"] = f"{shim_dir}{os.pathsep}{env.get('PATH', '')}"
        proc = subprocess.run(
            [str(GEN_CERTS_SCRIPT), "--out-dir", str(tmp_path / "pki")],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            env=env,
            timeout=60,
        )
        assert proc.returncode != 0, "gen-certs.sh must fail when openssl fails"
        combined = proc.stdout + proc.stderr
        assert "boom: simulated openssl failure" in combined, (
            "openssl stderr must surface on failure instead of being swallowed (N1)"
        )


# ---------------------------------------------------------------------------
# Phase 5A — Task A2: EMQX TLS listener (8883 mqtts; WSS 8084 removed)
# ---------------------------------------------------------------------------


class TestPhaseAEmqxTlsListeners:
    """Task A2: entrypoint TLS HOCON + compose ports/mounts + Dockerfile EXPOSE."""

    # -- structural: entrypoint --------------------------------------------

    def test_entrypoint_generates_tls_hocon_when_enabled(self):
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        assert "EMQX_TLS_ENABLED" in script, "entrypoint must honour EMQX_TLS_ENABLED"
        assert re.search(r'TLS_HOCON=.*emqx-tls\.hocon', script), "must target emqx-tls.hocon"
        assert "listeners.ssl.default" in script, "must configure the MQTTS listener"
        assert 'bind = "0.0.0.0:8883"' in script
        for opt in ("ssl_options", "cacertfile", "certfile", "keyfile"):
            assert opt in script, f"ssl_options must set {opt}"

    def test_entrypoint_has_no_wss_listener(self):
        # The WSS listener (:8084) was removed with the mobile broker role;
        # the entrypoint must not regenerate it.
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        assert "listeners.wss.default" not in script, "WSS listener must stay removed"
        assert "8084" not in script, "port 8084 must not reappear in the entrypoint"

    def test_entrypoint_tls_block_gated_on_cert_files(self):
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        # The TLS HOCON may only be generated when all three broker-side cert
        # files are present; a missing file must degrade to legacy (log only).
        for cert in ("broker.crt", "broker.key", "ca.crt"):
            assert f'-f "$CERTS_DIR/{cert}"' in script, (
                f"entrypoint must check existence of {cert} before enabling TLS"
            )

    def test_entrypoint_includes_tls_hocon_idempotently(self):
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        assert 'grep -qs "$TLS_HOCON" "$EMQX_CONF"' in script, (
            "TLS include must be guarded by grep -qs like the auth include"
        )

    def test_entrypoint_tls_keeps_client_certs_optional(self):
        # Phase A client certs are optional: verify_peer + fail_if_no_peer_cert
        # = false validates optional client certs without requiring them.
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        assert "verify = verify_peer" in script
        assert "fail_if_no_peer_cert = false" in script

    def test_entrypoint_defaults_to_container_etc_dir(self):
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        assert "EMQX_ETC_DIR:-/opt/emqx/etc" in script, (
            "container default must stay /opt/emqx/etc (EMQX_ETC_DIR only eases testing)"
        )

    # -- functional: run the real entrypoint with a stubbed stock exec -------

    def _prepare_etc(self, tmp_path, with_certs=True):
        etc = tmp_path / "etc"
        (etc / "certs").mkdir(parents=True)
        shutil.copy2(ACL_FILE, etc / "acl.conf.template")
        (etc / "emqx.conf").write_text("## test emqx.conf\n", encoding="utf-8")
        if with_certs:
            for name in ("broker.crt", "broker.key", "ca.crt"):
                (etc / "certs" / name).write_text(f"dummy {name}\n", encoding="utf-8")
        return etc

    def _run_entrypoint(self, tmp_path, etc, tls, auth=None, args=("emqx", "foreground")):
        # Only the final exec into the stock EMQX docker entrypoint is stubbed
        # (external process boundary — nothing else in the wrapper is mocked).
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        assert STOCK_ENTRYPOINT_LINE in script
        stubbed = script.replace(STOCK_ENTRYPOINT_LINE, 'echo "STOCK_ENTRYPOINT_STUB $@"')
        stub = tmp_path / "entrypoint-stubbed.sh"
        stub.write_text(stubbed, encoding="utf-8")
        stub.chmod(0o755)
        env = dict(os.environ)
        env["EMQX_ETC_DIR"] = str(etc)
        env["EMQX_TLS_ENABLED"] = tls
        if auth is None:
            env.pop("EMQX_AUTH_ENABLED", None)
        else:
            env["EMQX_AUTH_ENABLED"] = auth
            # Dummy passwords: the auth=true branch fails fast without them.
            env.setdefault("EMQX_ESP32_PASSWORD", "test-esp32-pass")
            env.setdefault("EMQX_SERVER_PASSWORD", "test-server-pass")
        env.pop("EMQX_SECURITY_PROFILE", None)
        return subprocess.run(
            ["sh", str(stub), *args],
            capture_output=True,
            text=True,
            env=env,
            timeout=120,
        )

    def test_tls_enabled_writes_hocon_and_includes_conf(self, tmp_path):
        etc = self._prepare_etc(tmp_path)
        proc = self._run_entrypoint(tmp_path, etc, tls="true")
        assert proc.returncode == 0, f"entrypoint failed:\n{proc.stderr}"
        assert "STOCK_ENTRYPOINT_STUB emqx foreground" in proc.stdout, (
            "wrapper must still chain to the stock entrypoint with its args"
        )
        tls_hocon = etc / "emqx-tls.hocon"
        assert tls_hocon.is_file(), "EMQX_TLS_ENABLED=true + certs must write emqx-tls.hocon"
        content = tls_hocon.read_text(encoding="utf-8")
        assert 'bind = "0.0.0.0:8883"' in content
        assert "8084" not in content, "the WSS listener (:8084) must stay removed"
        assert f'cacertfile = "{etc}/certs/ca.crt"' in content
        assert f'certfile = "{etc}/certs/broker.crt"' in content
        assert f'keyfile = "{etc}/certs/broker.key"' in content
        conf = (etc / "emqx.conf").read_text(encoding="utf-8")
        assert conf.count(f'include "{etc}/emqx-tls.hocon"') == 1

    def test_tls_hocon_include_is_idempotent(self, tmp_path):
        etc = self._prepare_etc(tmp_path)
        for run in (1, 2):
            proc = self._run_entrypoint(tmp_path, etc, tls="true")
            assert proc.returncode == 0, f"run {run} failed:\n{proc.stderr}"
        conf = (etc / "emqx.conf").read_text(encoding="utf-8")
        assert conf.count(f'include "{etc}/emqx-tls.hocon"') == 1, (
            "re-running the entrypoint must not duplicate the TLS include"
        )

    def test_tls_disabled_writes_nothing(self, tmp_path):
        etc = self._prepare_etc(tmp_path)
        proc = self._run_entrypoint(tmp_path, etc, tls="false")
        assert proc.returncode == 0, proc.stderr
        assert not (etc / "emqx-tls.hocon").exists(), "TLS disabled must not write emqx-tls.hocon"
        conf = (etc / "emqx.conf").read_text(encoding="utf-8")
        assert "emqx-tls.hocon" not in conf

    def test_entrypoint_tls_else_branch_clears_stale_state(self):
        # M1: the EMQX_TLS_ENABLED=false branch must actively clean up, not
        # just do nothing — otherwise toggling TLS off on an existing
        # container leaves the stale listeners in place.
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        assert 'rm -f "$TLS_HOCON"' in script, (
            "the EMQX_TLS_ENABLED=false branch must remove stale emqx-tls.hocon"
        )

    def test_tls_toggle_true_then_false_removes_stale_hocon_and_include(self, tmp_path):
        # M1 (functional): EMQX_TLS_ENABLED=false on an *existing* container
        # must actually disable TLS — the stale emqx-tls.hocon AND its include
        # line in emqx.conf must both go away.
        etc = self._prepare_etc(tmp_path)
        enabled = self._run_entrypoint(tmp_path, etc, tls="true")
        assert enabled.returncode == 0, f"TLS=true run failed:\n{enabled.stderr}"
        tls_hocon = etc / "emqx-tls.hocon"
        assert tls_hocon.is_file()
        conf = (etc / "emqx.conf").read_text(encoding="utf-8")
        assert f'include "{etc}/emqx-tls.hocon"' in conf

        disabled = self._run_entrypoint(tmp_path, etc, tls="false")
        assert disabled.returncode == 0, f"TLS=false run failed:\n{disabled.stderr}"
        assert not tls_hocon.exists(), "TLS=false must remove the stale emqx-tls.hocon"
        conf_after = (etc / "emqx.conf").read_text(encoding="utf-8")
        assert "emqx-tls.hocon" not in conf_after, (
            "TLS=false must strip the emqx-tls.hocon include line from emqx.conf"
        )

    def test_auth_toggle_true_then_false_removes_stale_hocon_and_include(self, tmp_path):
        # M1 (auth symmetry): EMQX_AUTH_ENABLED=false on an existing container
        # must remove the stale authenticator HOCON, the hashed bootstrap CSV
        # and its include line — otherwise EMQX keeps demanding passwords.
        etc = self._prepare_etc(tmp_path)
        enabled = self._run_entrypoint(tmp_path, etc, tls="false", auth="true")
        assert enabled.returncode == 0, f"auth=true run failed:\n{enabled.stderr}"
        auth_hocon = etc / "emqx-auth.hocon"
        bootstrap = etc / "emqx-auth-bootstrap.csv"
        assert auth_hocon.is_file()
        assert bootstrap.is_file()
        conf = (etc / "emqx.conf").read_text(encoding="utf-8")
        assert f'include "{etc}/emqx-auth.hocon"' in conf

        disabled = self._run_entrypoint(tmp_path, etc, tls="false", auth="false")
        assert disabled.returncode == 0, f"auth=false run failed:\n{disabled.stderr}"
        assert not auth_hocon.exists(), "auth=false must remove the stale emqx-auth.hocon"
        assert not bootstrap.exists(), "auth=false must remove the hashed bootstrap CSV"
        conf_after = (etc / "emqx.conf").read_text(encoding="utf-8")
        assert "emqx-auth.hocon" not in conf_after, (
            "auth=false must strip the emqx-auth.hocon include line from emqx.conf"
        )

    def test_tls_enabled_without_certs_degrades_to_legacy_with_warning(self, tmp_path):
        etc = self._prepare_etc(tmp_path, with_certs=False)
        proc = self._run_entrypoint(tmp_path, etc, tls="true")
        assert proc.returncode == 0, "missing certs must not crash the legacy stack"
        assert not (etc / "emqx-tls.hocon").exists()
        combined = (proc.stdout + proc.stderr).lower()
        # Must be the TLS-specific warning, not any incidental warning.
        assert "emqx_tls_enabled=true" in combined, "operator must be warned why TLS did not start"
        assert "broker.crt" in combined, "warning must name the missing cert material"

    # -- structural: compose + Dockerfile -------------------------------------

    def test_compose_publishes_tls_ports(self):
        compose = COMPOSE_FILE.read_text(encoding="utf-8")
        assert '- "8883:8883"' in compose, "compose must publish 8883 (mqtts)"
        assert '# - "8883:8883"' not in compose, "remove the stale commented port"
        assert '- "8084:8084"' not in compose, "WSS 8084 publish must stay removed"
        assert "8084" not in compose, "port 8084 must not reappear in compose"

    def test_compose_mounts_broker_certs_read_only(self):
        compose = COMPOSE_FILE.read_text(encoding="utf-8")
        for mount in (
            "./certs/broker.crt:/opt/emqx/etc/certs/broker.crt:ro",
            "./certs/broker.key:/opt/emqx/etc/certs/broker.key:ro",
            "./certs/ca.crt:/opt/emqx/etc/certs/ca.crt:ro",
        ):
            assert mount in compose, f"compose must mount {mount} read-only"
        # Least privilege: the *broker* never needs the server/esp32 private
        # keys or the CA key (Phase E2 mounts server.key into the web-server
        # container, which is the one component that owns it).
        assert "./certs/ca.key:/opt/emqx" not in compose
        assert "./certs/server.key:/opt/emqx" not in compose
        assert "./certs/esp32.key:/opt/emqx" not in compose

    def test_compose_defines_emqx_tls_enabled(self):
        compose = COMPOSE_FILE.read_text(encoding="utf-8")
        # Phase E1: the TLS listener is on by default (mqtts 8883);
        # the legacy classroom stack opts out explicitly via .env.
        assert "EMQX_TLS_ENABLED=${EMQX_TLS_ENABLED:-true}" in compose, (
            "Phase E1 flips broker TLS on by default (atomic MQTTS contract)"
        )
        assert "EMQX_TLS_ENABLED=${EMQX_TLS_ENABLED:-false}" not in compose

    def test_broker_dockerfile_exposes_tls_ports(self):
        dockerfile = BROKER_DOCKERFILE.read_text(encoding="utf-8")
        assert re.search(
            r"^EXPOSE\s+1883\s+8083\s+8883\s+18083\s*$", dockerfile, re.MULTILINE
        ), "Dockerfile must EXPOSE 1883 8083 8883 18083 (WSS 8084 removed)"
        assert "8084" not in dockerfile, "port 8084 must not reappear in the Dockerfile"


class TestComposeConfigValidation:
    """L5: `docker compose config -q` must validate the tracked compose file."""

    @pytest.mark.skipif(
        shutil.which("docker") is None,
        reason="docker CLI not available (skip cleanly instead of erroring)",
    )
    def test_docker_compose_config_validates(self):
        proc = subprocess.run(
            ["docker", "compose", "config", "-q"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=120,
        )
        assert proc.returncode == 0, (
            f"docker compose config -q failed:\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
        )


# ---------------------------------------------------------------------------
# Phase 5B — Task B1: de-superuser the server bootstrap role (E8)
# ---------------------------------------------------------------------------


class TestPhaseBEmqxSuperuserScoping:
    """Task B1: the `server` bootstrap user must NOT be an EMQX superuser.

    The scoped ACL already grants `server` full `smarthome/#` access; a
    superuser bypasses ACL evaluation entirely, which is unjustified for the
    web service account.
    """

    def test_entrypoint_bootstrap_server_is_not_superuser(self):
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        assert 'bootstrap_line "server" "$EMQX_SERVER_PASSWORD" "false"' in script, (
            "the server role must be bootstrapped with is_superuser=false"
        )

    def test_entrypoint_bootstrap_declares_no_superuser_rows(self):
        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        bootstrap_calls = [
            line.strip()
            for line in script.splitlines()
            if line.strip().startswith("bootstrap_line ")
        ]
        assert len(bootstrap_calls) == 2, "expected exactly two bootstrap rows (esp32, server)"
        for line in bootstrap_calls:
            assert line.endswith('"false"'), (
                f"no bootstrap user may be a superuser, found: {line}"
            )

    def test_bootstrap_csv_marks_every_role_non_superuser(self, tmp_path):
        # Functional: run the real entrypoint with auth enabled (stock exec
        # stubbed) and inspect the generated hashed bootstrap CSV.
        etc = tmp_path / "etc"
        (etc / "certs").mkdir(parents=True)
        shutil.copy2(ACL_FILE, etc / "acl.conf.template")
        (etc / "emqx.conf").write_text("## test emqx.conf\n", encoding="utf-8")

        script = ENTRYPOINT_FILE.read_text(encoding="utf-8")
        assert STOCK_ENTRYPOINT_LINE in script
        stubbed = script.replace(STOCK_ENTRYPOINT_LINE, 'echo "STOCK_ENTRYPOINT_STUB $@"')
        stub = tmp_path / "entrypoint-stubbed.sh"
        stub.write_text(stubbed, encoding="utf-8")
        stub.chmod(0o755)

        env = dict(os.environ)
        env["EMQX_ETC_DIR"] = str(etc)
        env["EMQX_TLS_ENABLED"] = "false"
        env["EMQX_AUTH_ENABLED"] = "true"
        env["EMQX_ESP32_PASSWORD"] = "test-esp32-pass"
        env["EMQX_SERVER_PASSWORD"] = "test-server-pass"
        env.pop("EMQX_SECURITY_PROFILE", None)
        proc = subprocess.run(
            ["sh", str(stub), "emqx", "foreground"],
            capture_output=True,
            text=True,
            env=env,
            timeout=120,
        )
        assert proc.returncode == 0, f"entrypoint failed:\n{proc.stderr}"

        bootstrap = etc / "emqx-auth-bootstrap.csv"
        assert bootstrap.is_file(), "auth=true must generate the hashed bootstrap CSV"
        rows = [
            line.split(",")
            for line in bootstrap.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        assert rows[0] == ["user_id", "password_hash", "salt", "is_superuser"]
        users = {row[0]: row for row in rows[1:]}
        assert set(users) == {"esp32", "server"}, (
            "the mobile broker role must stay removed from the bootstrap"
        )
        for user, row in users.items():
            assert row[3] == "false", f"bootstrap user {user!r} must have is_superuser=false"
        # Hashed rows only: no plaintext password may reach disk.
        csv_text = bootstrap.read_text(encoding="utf-8")
        for plaintext in ("test-esp32-pass", "test-server-pass"):
            assert plaintext not in csv_text


# ---------------------------------------------------------------------------
# Phase 5B — Task B2: secure compose defaults + .env.example + legacy hatch
# ---------------------------------------------------------------------------


class TestPhaseBComposeSecureDefaults:
    """Task B2: secure-by-default compose, .env.example, documented escape hatch."""

    ENV_EXAMPLE_FILE = REPO_ROOT / ".env.example"
    SERVER_README = REPO_ROOT / "server" / "README.md"
    DEVELOPMENT_DOCS = REPO_ROOT / "docs" / "development.md"

    REQUIRED_ENV_KEYS = (
        "EMQX_ESP32_PASSWORD",
        "EMQX_SERVER_PASSWORD",
        "SERVER_AUTH_TOKEN",
        "MQTT_PASSWORD",
        "CORS_ALLOWED_ORIGINS",
    )

    # -- compose defaults ---------------------------------------------------

    def test_compose_defaults_to_hardened_profile_and_auth(self):
        compose = COMPOSE_FILE.read_text(encoding="utf-8")
        assert "EMQX_SECURITY_PROFILE=${EMQX_SECURITY_PROFILE:-hardened}" in compose
        assert "EMQX_AUTH_ENABLED=${EMQX_AUTH_ENABLED:-true}" in compose
        # The legacy defaults must be gone, not merely shadowed.
        assert "EMQX_AUTH_ENABLED=${EMQX_AUTH_ENABLED:-false}" not in compose
        assert "EMQX_SECURITY_PROFILE=${EMQX_SECURITY_PROFILE:-legacy}" not in compose

    def test_compose_wires_server_mqtt_credentials(self):
        compose = COMPOSE_FILE.read_text(encoding="utf-8")
        assert "MQTT_USERNAME=${MQTT_USERNAME:-server}" in compose, (
            "the server container must default to the scoped 'server' broker role"
        )
        assert "MQTT_PASSWORD=${MQTT_PASSWORD:-${EMQX_SERVER_PASSWORD:-}}" in compose, (
            "the server container must inherit EMQX_SERVER_PASSWORD unless overridden"
        )

    def test_compose_enforces_phase_e_atomic_mqtts_contract(self):
        # Phase E1: MQTTS is enabled as ONE consistent set. Flipping any piece
        # alone breaks the broker link (TLS handshake to a plaintext listener,
        # plaintext creds to a TLS listener, hardened startup refusing an
        # unmounted CA) — so the pinning test asserts the atomic contract.
        compose = COMPOSE_FILE.read_text(encoding="utf-8")
        assert "EMQX_TLS_ENABLED=${EMQX_TLS_ENABLED:-true}" in compose, (
            "broker TLS listeners must be on by default"
        )
        assert "MQTT_PORT=${MQTT_PORT:-8883}" in compose, (
            "server must default to the mqtts listener port"
        )
        assert "MQTT_USERNAME=${MQTT_USERNAME:-server}" in compose, (
            "the server container must default to the scoped 'server' broker role"
        )
        assert "MQTT_PASSWORD=${MQTT_PASSWORD:-${EMQX_SERVER_PASSWORD:-}}" in compose, (
            "the server container must inherit EMQX_SERVER_PASSWORD unless overridden"
        )
        assert "MQTT_TLS_CA=${MQTT_TLS_CA-/run/certs/ca.crt}" in compose, (
            "server must default to the mounted CA for mqtts verification"
        )
        assert "MQTT_TLS_INSECURE=${MQTT_TLS_INSECURE:-false}" in compose, (
            "certificate verification must stay on by default"
        )
        assert "./certs/ca.crt:/run/certs/ca.crt:ro" in compose, (
            "the CA must be mounted read-only into the server container"
        )
        assert "SERVER_SECURITY_PROFILE=${SERVER_SECURITY_PROFILE:-hardened}" in compose, (
            "the web-server container must default to the hardened profile"
        )
        assert "CORS_ALLOWED_ORIGINS=${CORS_ALLOWED_ORIGINS:-}" in compose, (
            "the stale ':-*' CORS default must stay gone (hardened refuses '*')"
        )
        # The plaintext 1883 compose default must be gone, not merely shadowed.
        assert "MQTT_PORT=1883" not in compose

    # -- .env.example ---------------------------------------------------------

    def test_env_example_exists_with_required_keys(self):
        assert self.ENV_EXAMPLE_FILE.is_file(), ".env.example must exist at repo root"
        text = self.ENV_EXAMPLE_FILE.read_text(encoding="utf-8")
        for key in self.REQUIRED_ENV_KEYS:
            assert re.search(rf"^{key}=", text, re.MULTILINE), (
                f".env.example must define {key}"
            )

    def test_env_example_carries_generation_hints(self):
        text = self.ENV_EXAMPLE_FILE.read_text(encoding="utf-8")
        assert "openssl rand -hex 32" in text, "must hint how to generate secrets"
        assert "EMQX_SERVER_PASSWORD" in text and "MQTT_PASSWORD" in text
        assert re.search(r"MQTT_PASSWORD", text) and re.search(
            r"match", text, re.IGNORECASE
        ), "MQTT_PASSWORD must be documented as matching EMQX_SERVER_PASSWORD"
        assert "gen-certs.sh" in text, "must point at scripts/gen-certs.sh for PKI"

    def test_env_example_contains_no_real_secrets(self):
        # Every secret value must be an empty placeholder — examples never
        # carry credentials, and no test-generated password may leak in.
        text = self.ENV_EXAMPLE_FILE.read_text(encoding="utf-8")
        for key in ("EMQX_ESP32_PASSWORD", "EMQX_SERVER_PASSWORD",
                    "SERVER_AUTH_TOKEN", "MQTT_PASSWORD"):
            match = re.search(rf"^{key}=(.*)$", text, re.MULTILINE)
            assert match is not None, f"{key} missing from .env.example"
            assert match.group(1).strip() == "", f"{key} must be an empty placeholder"

    def test_env_ignored_but_env_example_tracked(self):
        # Ground truth via git check-ignore (same pattern as the certs/ tests).
        def ignored(rel):
            return subprocess.run(
                ["git", "check-ignore", "-q", rel],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=30,
            ).returncode == 0

        assert ignored(".env"), ".env must stay git-ignored"
        assert not ignored(".env.example"), ".env.example must be tracked (un-ignore it in .gitignore)"

    # -- documented legacy escape hatch ----------------------------------------

    # Phase E review M1: the escape hatch is only safe as ONE consistent
    # override set (broker TLS/auth off, server legacy, plaintext MQTT port,
    # TLS CAs and cert pair cleared, HTTP dashboard port, open CORS). Every
    # doc that documents the hatch must list the complete set — flipping a
    # subset leaves a half-broken stack (e.g. TLS on against a plaintext
    # listener).
    LEGACY_ESCAPE_HATCH_KEYS = (
        "EMQX_SECURITY_PROFILE=legacy",
        "EMQX_AUTH_ENABLED=false",
        "EMQX_TLS_ENABLED=false",
        "SERVER_SECURITY_PROFILE=legacy",
        "MQTT_PORT=1883",
        "MQTT_TLS_CA=",
        "WEB_TLS_CERT=",
        "WEB_TLS_KEY=",
        "WEB_PUBLISH_PORT=5000",
        "CORS_ALLOWED_ORIGINS=*",
    )

    @pytest.mark.parametrize(
        "path",
        ["server/README.md", "docs/development.md", ".env.example"],
        ids=["server-readme", "dev-docs", "env-example"],
    )
    def test_docs_document_complete_legacy_escape_hatch(self, path):
        text = (REPO_ROOT / path).read_text(encoding="utf-8")
        assert "EMQX_SECURITY_PROFILE=legacy" in text, (
            f"{path} must document the classroom legacy profile escape hatch"
        )
        assert "EMQX_AUTH_ENABLED=false" in text, (
            f"{path} must document disabling EMQX auth for the legacy profile"
        )
        for key in self.LEGACY_ESCAPE_HATCH_KEYS:
            assert key in text, f"{path} must document {key} in the legacy escape hatch"

    def test_server_readme_describes_phase_e_tls_defaults(self):
        # Phase E review M1: the pre-Phase-E note ("plaintext MQTT 1883 until
        # Phase E") must be gone; the README must describe the new defaults:
        # EMQX TLS 8883, server MQTTS with the mounted CA, dashboard
        # served over HTTPS on the published 8443 port.
        text = self.SERVER_README.read_text(encoding="utf-8")
        for needle in ("8883", "8443", "MQTT_TLS_CA"):
            assert needle in text, f"server/README.md must describe the Phase E default {needle!r}"
        assert "plaintext `MQTT_PORT=1883`" not in text, (
            "the stale 'plaintext 1883 until Phase E' note must be removed"
        )
        assert "stays opt-in until TLS is enabled" not in text

    def test_development_docs_describe_phase_e_and_drop_stale_note(self):
        text = (REPO_ROOT / "docs" / "development.md").read_text(encoding="utf-8")
        assert "8883" in text, "development.md must describe the mqtts 8883 default"
        assert "plaintext `MQTT_PORT=1883`" not in text, (
            "the stale 'plaintext 1883 until Phase E' note must be removed"
        )

    def test_env_example_describes_phase_e_tls_defaults(self):
        text = self.ENV_EXAMPLE_FILE.read_text(encoding="utf-8")
        for needle in ("8883", "8443", "gen-certs.sh"):
            assert needle in text, f".env.example must describe the Phase E default {needle!r}"

    def test_docs_document_env_and_certs_bootstrap(self):
        for path in (self.SERVER_README, self.DEVELOPMENT_DOCS):
            text = path.read_text(encoding="utf-8")
            assert ".env.example" in text, f"{path} must reference .env.example"
            assert "gen-certs.sh" in text, f"{path} must reference scripts/gen-certs.sh"
