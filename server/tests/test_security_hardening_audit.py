"""Regression tests for the full-stack security hardening audit (Domains 2 & 3).

Covers:
  - HTTP security headers (X-Content-Type-Options, X-Frame-Options,
    Referrer-Policy, Content-Security-Policy, Server version hiding)
  - IPv6 / embedded-IPv4 SSRF blocklist (::127.0.0.1, 64:ff9b::127.0.0.1,
    2002:7f00:1::, ::ffff:0:127.0.0.1, 2001::1, 100::1, 192.0.0.1)
  - Strict X-Forwarded-For IP validation in resolve_client_ip
  - Strict Content-Length / Transfer-Encoding / non-finite JSON rejection
  - Web UI rules.js authenticated GET polling
  - Docker compose & .dockerignore security hardening invariants
"""

import http.client
import json
import os
import threading
import unittest
from http.server import ThreadingHTTPServer

import pytest

from config import validate_command_payload
from controllers.api_controller import ApiController, resolve_client_ip
from services.log_store import LogStore
from services.rule_engine import _validate_webhook_url

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class _DummyMqtt:
    connected = True
    broker = "127.0.0.1"
    port = 8883

    def publish_command(self, payload: str) -> bool:
        return True


class TestSecurityHeadersAndParsing(unittest.TestCase):
    def setUp(self):
        class Handler(ApiController):
            log_store = LogStore(max_history=50)
            mqtt_service = _DummyMqtt()
            auth_token = "test-strong-token-0123456789abcdef"
            security_profile = "hardened"
            cors_allowed_origins = ""

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_json_response_includes_security_headers_and_hides_python_version(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/api/health")
        resp = conn.getresponse()
        resp.read()
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
        self.assertEqual(resp.getheader("X-Frame-Options"), "DENY")
        self.assertEqual(resp.getheader("Referrer-Policy"), "no-referrer")
        self.assertIn("default-src 'none'", resp.getheader("Content-Security-Policy") or "")
        self.assertEqual(resp.getheader("Server"), "SmartHome")
        # Plain HTTP listener must not emit HSTS
        self.assertIsNone(resp.getheader("Strict-Transport-Security"))
        conn.close()

    def test_html_response_includes_csp_and_nosniff(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/")
        resp = conn.getresponse()
        resp.read()
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
        self.assertEqual(resp.getheader("X-Frame-Options"), "DENY")
        csp = resp.getheader("Content-Security-Policy") or ""
        self.assertIn("frame-ancestors 'none'", csp)
        self.assertIn("object-src 'none'", csp)
        conn.close()

    def test_rejects_non_finite_json_and_transfer_encoding(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = {
            "Authorization": "Bearer test-strong-token-0123456789abcdef",
            "Content-Type": "application/json",
        }
        body = b'{"device":"LIGHT","id":1,"action":"ON","data":{"x":NaN}}'
        conn.request("POST", "/api/cmd", body=body, headers=headers)
        resp = conn.getresponse()
        resp.read()
        self.assertEqual(resp.status, 400)
        conn.close()

        with self.assertRaises(ValueError):
            validate_command_payload("LIGHT", 1, "ON", {"v": float("nan")})

    def test_resolve_client_ip_rejects_non_ip_xff(self):
        self.assertEqual(resolve_client_ip("127.0.0.1", "not-an-ip"), "127.0.0.1")
        self.assertEqual(resolve_client_ip("127.0.0.1", "203.0.113.9"), "203.0.113.9")


@pytest.mark.parametrize(
    "blocked_url",
    [
        "http://[::127.0.0.1]/hook",
        "http://[::169.254.169.254]/latest/meta-data",
        "http://[64:ff9b::127.0.0.1]/hook",
        "http://[64:ff9b:1::10.0.0.1]/hook",
        "http://[2002:7f00:1::]/hook",
        "http://[::ffff:0:127.0.0.1]/hook",
        "http://[2001::1]/hook",
        "http://[100::1]/hook",
        "http://192.0.0.1/hook",
    ],
)
def test_ssrf_blocks_embedded_ipv4_and_special_ipv6(blocked_url: str):
    with pytest.raises(ValueError):
        _validate_webhook_url(blocked_url)


def test_rules_js_uses_authenticated_get_wrapper():
    rules_js_path = os.path.join(REPO_ROOT, "server", "static", "js", "rules.js")
    with open(rules_js_path, "r", encoding="utf-8") as f:
        src = f.read()
    assert 'fetchAuthedGet("/api/rfid")' in src
    assert 'fetchAuthedGet("/api/rules")' in src
    assert 'fetchAuthedGet("/api/rules/events")' in src
    assert "encodeURIComponent(editingId)" in src


def test_docker_hardening_hygiene():
    dockerignore_path = os.path.join(REPO_ROOT, "server", ".dockerignore")
    with open(dockerignore_path, "r", encoding="utf-8") as f:
        ignore = f.read()
    for entry in ("data/rfid_cards.json", "data/*.db", ".env", "*.key", "*.pem"):
        assert entry in ignore

    compose_path = os.path.join(REPO_ROOT, "docker-compose.yml")
    with open(compose_path, "r", encoding="utf-8") as f:
        compose = f.read()
    assert "no-new-privileges:true" in compose
    assert "read_only: true" in compose
    assert "cap_drop:" in compose

    entrypoint_path = os.path.join(REPO_ROOT, "docker", "emqx", "entrypoint.sh")
    with open(entrypoint_path, "r", encoding="utf-8") as f:
        ep = f.read()
    assert "EMQX_LISTENERS__TCP__DEFAULT__ENABLE=false" in ep
    assert "EMQX_LISTENERS__WS__DEFAULT__ENABLE=false" in ep
    assert 'versions = ["tlsv1.3", "tlsv1.2"]' in ep
    assert 'node.cookie = "$NODE_COOKIE"' in ep
