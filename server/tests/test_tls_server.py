"""Phase E — Task E2: native HTTPS on the Python web server (no new deps).

Covers (plans/phase-5-security-hardening.md Task E2):
- `Config.WEB_TLS_CERT` / `Config.WEB_TLS_KEY` (empty default = plain HTTP).
- `validate_web_tls`: one env var without the other fails fast (SystemExit),
  both set but a file missing/unreadable fails fast, whitespace-only counts
  as unset, and the real `python main.py` entrypoint honours the guard.
- `build_web_ssl_context`: real TLS server context, TLSv1.2 minimum.
- Live integration: a TLS-wrapped ThreadingHTTPServer serves /api/health to
  an HTTPS client that trusts the fixture CA (200), rejects a client without
  the CA (CERTIFICATE_VERIFY_FAILED), and rejects plain HTTP on the TLS port.

TLS material is generated with the openssl CLI in a tmp_path fixture
(skipif openssl is unavailable — mirrors TestPhaseACertGeneration).
"""

import http.client
import importlib
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import MagicMock

import pytest

import main as main_module
from controllers.api_controller import ApiController
from main import build_web_ssl_context, validate_web_tls
from services.log_store import LogStore

SERVER_DIR = Path(__file__).resolve().parents[1]

TLS_ENV_KEYS = ("WEB_TLS_CERT", "WEB_TLS_KEY")


@pytest.fixture
def config_factory():
    """Reloads server/config.py under a controlled env; restores afterwards."""
    import config as config_module

    baseline = {key: os.environ.get(key) for key in TLS_ENV_KEYS}

    def _reload(**values):
        for key in TLS_ENV_KEYS:
            os.environ.pop(key, None)
        for key, value in values.items():
            if value is not None:
                os.environ[key] = value
        return importlib.reload(config_module)

    yield _reload

    for key in TLS_ENV_KEYS:
        saved = baseline.get(key)
        if saved is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = saved
    importlib.reload(config_module)


class TestWebTlsConfig:
    def test_web_tls_env_defaults_empty(self, config_factory):
        cfg = config_factory()
        assert cfg.Config.WEB_TLS_CERT == ""
        assert cfg.Config.WEB_TLS_KEY == ""

    def test_web_tls_env_override(self, config_factory):
        cfg = config_factory(
            WEB_TLS_CERT="/run/certs/server.crt",
            WEB_TLS_KEY="/run/certs/server.key",
        )
        assert cfg.Config.WEB_TLS_CERT == "/run/certs/server.crt"
        assert cfg.Config.WEB_TLS_KEY == "/run/certs/server.key"


class TestValidateWebTls:
    def test_both_unset_passes(self, capsys):
        validate_web_tls("", "")
        assert capsys.readouterr().err == ""

    def test_whitespace_only_counts_as_unset(self, capsys):
        validate_web_tls("   ", "")
        assert capsys.readouterr().err == ""

    def test_cert_without_key_fails_fast(self, capsys):
        with pytest.raises(SystemExit) as excinfo:
            validate_web_tls("/run/certs/server.crt", "")
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "WEB_TLS_CERT" in stderr
        assert "WEB_TLS_KEY" in stderr

    def test_key_without_cert_fails_fast(self, capsys):
        with pytest.raises(SystemExit) as excinfo:
            validate_web_tls("", "/run/certs/server.key")
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "WEB_TLS_CERT" in stderr
        assert "WEB_TLS_KEY" in stderr

    def test_missing_cert_file_fails_fast(self, tmp_path, capsys):
        cert = tmp_path / "server.crt"  # never created
        key = tmp_path / "server.key"
        key.write_text("KEY\n", encoding="utf-8")
        with pytest.raises(SystemExit) as excinfo:
            validate_web_tls(str(cert), str(key))
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "WEB_TLS_CERT" in stderr
        assert str(cert) in stderr

    def test_missing_key_file_fails_fast(self, tmp_path, capsys):
        cert = tmp_path / "server.crt"
        cert.write_text("CERT\n", encoding="utf-8")
        key = tmp_path / "server.key"  # never created
        with pytest.raises(SystemExit) as excinfo:
            validate_web_tls(str(cert), str(key))
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "WEB_TLS_KEY" in stderr
        assert str(key) in stderr

    def test_both_files_present_passes(self, tmp_path, capsys):
        cert = tmp_path / "server.crt"
        cert.write_text("CERT\n", encoding="utf-8")
        key = tmp_path / "server.key"
        key.write_text("KEY\n", encoding="utf-8")
        validate_web_tls(str(cert), str(key))
        assert capsys.readouterr().err == ""


class TestBuildWebSslContext:
    def test_returns_server_context_with_tls12_minimum(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            cert, key, _ = _generate_certs(Path(tmp))
            ssl_ctx = build_web_ssl_context(str(cert), str(key))
        assert isinstance(ssl_ctx, ssl.SSLContext)
        assert ssl_ctx.minimum_version == ssl.TLSVersion.TLSv1_2


class TestEntrypointFailFast:
    def test_main_py_refuses_half_configured_web_tls(self, tmp_path):
        """One of WEB_TLS_CERT/WEB_TLS_KEY without the other must exit
        non-zero before binding any port (same pattern as the profile guards)."""
        env = dict(os.environ)
        env["SERVER_SECURITY_PROFILE"] = "legacy"
        env["WEB_TLS_CERT"] = str(tmp_path / "server.crt")
        env.pop("WEB_TLS_KEY", None)
        env["EVENT_DB_FILE"] = str(tmp_path / "events.db")
        env["WEB_PORT"] = "0"
        try:
            proc = subprocess.run(
                [sys.executable, "main.py"],
                cwd=str(SERVER_DIR),
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
        except subprocess.TimeoutExpired:
            pytest.fail(
                "main.py started serving instead of failing fast on a "
                "half-configured WEB_TLS_CERT/WEB_TLS_KEY pair"
            )
        assert proc.returncode != 0, "half-configured TLS pair must not start"
        stderr = proc.stderr
        assert "WEB_TLS_CERT" in stderr
        assert "WEB_TLS_KEY" in stderr


# ---------------------------------------------------------------------------
# Live TLS integration (openssl fixture)
# ---------------------------------------------------------------------------


def _run_openssl(*args, cwd):
    subprocess.run(
        ["openssl", *args],
        cwd=str(cwd),
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )


def _generate_certs(out_dir: Path):
    """Generates ca.crt/ca.key + server.crt/server.key (SAN IP:127.0.0.1)."""
    _run_openssl(
        "req", "-x509", "-newkey", "rsa:2048", "-keyout", "ca.key", "-out", "ca.crt",
        "-days", "2", "-nodes", "-subj", "/CN=Test TLS CA",
        "-addext", "basicConstraints=critical,CA:TRUE",
        cwd=out_dir,
    )
    _run_openssl(
        "req", "-newkey", "rsa:2048", "-keyout", "server.key", "-out", "server.csr",
        "-nodes", "-subj", "/CN=127.0.0.1",
        cwd=out_dir,
    )
    ext = out_dir / "server.ext"
    ext.write_text(
        "basicConstraints=critical,CA:FALSE\n"
        "keyUsage=critical,digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=serverAuth\n"
        "subjectAltName=IP:127.0.0.1\n",
        encoding="utf-8",
    )
    _run_openssl(
        "x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key",
        "-CAcreateserial", "-days", "2", "-sha256", "-extfile", "server.ext",
        "-out", "server.crt",
        cwd=out_dir,
    )
    return out_dir / "server.crt", out_dir / "server.key", out_dir / "ca.crt"


def _make_handler_class():
    """ApiController subclass with mocked MQTT (mirrors test_auth_security)."""
    mqtt = MagicMock()
    mqtt.connected = True
    handler_cls = type(
        "TlsApiController",
        (ApiController,),
        {
            "log_store": LogStore(max_history=10),
            "mqtt_service": mqtt,
            "rule_engine": None,
            "rfid_store": None,
            "auth_token": "",
            "cors_allowed_origins": "",
            "security_profile": "legacy",
        },
    )
    return handler_cls


@pytest.fixture(scope="module")
def tls_material(tmp_path_factory):
    if shutil.which("openssl") is None:
        pytest.skip("openssl CLI not available (skip cleanly instead of erroring)")
    return _generate_certs(tmp_path_factory.mktemp("tls_pki"))


@pytest.fixture
def tls_server(tls_material):
    """main.py's TLS-enabled ThreadingHTTPServer on an ephemeral port.

    Uses the production server class and its worker-thread handshake design
    (tls_ssl_context attribute) instead of wrapping the listening socket, so
    the live tests exercise exactly what `python main.py` runs.
    """
    cert, key, ca = tls_material
    httpd = main_module.ThreadedHTTPServer(("127.0.0.1", 0), _make_handler_class())
    httpd.tls_ssl_context = build_web_ssl_context(str(cert), str(key))
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield {"port": port, "ca": ca}
    httpd.shutdown()
    httpd.server_close()
    thread.join(timeout=5)
    assert not thread.is_alive()


class TestLiveTlsServer:
    def test_https_client_with_ca_gets_health_200(self, tls_server):
        ctx = ssl.create_default_context(cafile=str(tls_server["ca"]))
        with urllib.request.urlopen(
            f"https://127.0.0.1:{tls_server['port']}/api/health",
            context=ctx,
            timeout=5,
        ) as resp:
            assert resp.status == 200
            payload = json.loads(resp.read().decode("utf-8"))
        assert payload["status"] == "ok"
        assert payload["connected"] is True

    def test_https_client_without_ca_fails_verification(self, tls_server):
        # No context -> default verified client -> the self-managed CA must
        # be REQUIRED, not optional (fail closed, like MQTT_TLS_CA).
        with pytest.raises(urllib.error.URLError) as excinfo:
            urllib.request.urlopen(
                f"https://127.0.0.1:{tls_server['port']}/api/health", timeout=5
            )
        assert "CERTIFICATE_VERIFY_FAILED" in str(excinfo.value)

    def test_plain_http_request_to_tls_port_fails(self, tls_server):
        conn = http.client.HTTPConnection("127.0.0.1", tls_server["port"], timeout=5)
        conn.request("GET", "/api/health")
        with pytest.raises((OSError, http.client.HTTPException)):
            conn.getresponse()
        conn.close()


class TestHandshakeInWorkerThread:
    """Phase E review H1: the TLS handshake must run in the worker thread,
    never inside the accept loop. A TCP client that connects but never sends
    a ClientHello (port scanner, misconfigured probe, half-open socket) must
    not stall serve_forever() and starve every other client."""

    def test_stalled_clienthello_does_not_block_legitimate_client(self, tls_server):
        port = tls_server["port"]
        stalled = socket.create_connection(("127.0.0.1", port), timeout=5)
        try:
            # Nothing is ever sent: no ClientHello reaches the server.
            start = time.monotonic()
            ctx = ssl.create_default_context(cafile=str(tls_server["ca"]))
            with urllib.request.urlopen(
                f"https://127.0.0.1:{port}/api/health", context=ctx, timeout=2
            ) as resp:
                assert resp.status == 200
                payload = json.loads(resp.read().decode("utf-8"))
            elapsed = time.monotonic() - start
            assert payload["status"] == "ok"
            assert elapsed < 2.0, (
                f"stalled TCP client blocked the server for {elapsed:.2f}s"
            )
        finally:
            stalled.close()

    def test_failed_handshake_connection_is_dropped_and_server_survives(
        self, tls_server
    ):
        port = tls_server["port"]
        stalled = socket.create_connection(("127.0.0.1", port), timeout=5)
        try:
            stalled.sendall(b"G")  # garbage: not a TLS ClientHello
            stalled.settimeout(10)
            try:
                data = stalled.recv(1024)
                assert data == b"", "server must close a failed handshake"
            except (ConnectionResetError, OSError):
                pass  # an RST proves the server dropped it too
        finally:
            stalled.close()
        ctx = ssl.create_default_context(cafile=str(tls_server["ca"]))
        with urllib.request.urlopen(
            f"https://127.0.0.1:{port}/api/health", context=ctx, timeout=5
        ) as resp:
            assert resp.status == 200

    def test_sse_stream_works_over_tls_after_handshake(self, tls_server):
        # The handshake timeout must be cleared again once the handshake
        # succeeded, so long-lived SSE streams (/api/stream) are never cut
        # off by it.
        ctx = ssl.create_default_context(cafile=str(tls_server["ca"]))
        conn = http.client.HTTPSConnection(
            "127.0.0.1", tls_server["port"], context=ctx, timeout=5
        )
        try:
            conn.request("GET", "/api/stream")
            resp = conn.getresponse()
            assert resp.status == 200
            assert resp.headers.get("Content-Type") == "text/event-stream"
            resp.close()
        finally:
            conn.close()
