"""Tests for Smart Home Server HTTP API CORS headers and MQTT telemetry timestamps.

Phase 5C — Task C3: CORS_ALLOWED_ORIGINS defaults to "" (no cross-origin
allowed); explicit allowlists keep working; the hardened profile refuses to
start with CORS_ALLOWED_ORIGINS="*" (wildcard + Bearer auth is unsafe) while
legacy still honours the wildcard explicitly.
"""

import http.client
import importlib
import json
import os
import sys
import threading
import time
import types
import unittest
from http.server import HTTPServer
from types import SimpleNamespace

SERVER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SERVER_DIR not in sys.path:
    sys.path.insert(0, SERVER_DIR)

# Allow running unit tests on machines without global paho-mqtt (e.g. Docker-only setups)
if "paho.mqtt.client" not in sys.modules:
    try:
        import paho.mqtt.client  # noqa: F401
    except ImportError:
        paho_mod = types.ModuleType("paho")
        paho_mqtt_mod = types.ModuleType("paho.mqtt")
        paho_client_mod = types.ModuleType("paho.mqtt.client")
        paho_client_mod.MQTT_ERR_SUCCESS = 0
        paho_client_mod.Client = object
        paho_mqtt_mod.client = paho_client_mod
        paho_mod.mqtt = paho_mqtt_mod
        sys.modules["paho"] = paho_mod
        sys.modules["paho.mqtt"] = paho_mqtt_mod
        sys.modules["paho.mqtt.client"] = paho_client_mod

from controllers.api_controller import ApiController  # noqa: E402
from main import validate_startup_security  # noqa: E402
from services.log_store import LogStore  # noqa: E402
from services.mqtt_service import MqttService  # noqa: E402


class _FakeMqttService:
    broker_host = "127.0.0.1"
    broker_port = 1883
    connected = True


class _FakeRuleEngine:
    def list_rules(self):
        return []

    def list_events(self):
        return []


class ServerColdJoinApiTests(unittest.TestCase):
    def setUp(self):
        self.log_store = LogStore(max_history=50)
        self.log_store.add_log(
            {
                "time": "12:00:00",
                "ts_ms": int(time.time() * 1000),
                "topic": "smarthome/logs",
                "device": "LIGHT",
                "id": 1,
                "action": "ON",
                "success": True,
                "data": {},
                "raw": '{"device":"LIGHT","id":1,"action":"ON","success":true,"data":{}}',
            }
        )

        class _TestController(ApiController):
            log_store = self.log_store
            mqtt_service = _FakeMqttService()
            rule_engine = _FakeRuleEngine()

        self.httpd = HTTPServer(("127.0.0.1", 0), _TestController)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def test_api_logs_returns_no_cors_header_for_unlisted_origin_cold_join(self):
        # Phase 5C (Task C3): the default is NO cross-origin allowed; a web
        # origin must be explicitly allowlisted via CORS_ALLOWED_ORIGINS.
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            conn.request("GET", "/api/logs", headers={"Origin": "http://localhost:8081"})
            resp = conn.getresponse()
            body = resp.read().decode("utf-8")
        finally:
            conn.close()

        self.assertEqual(resp.status, 200)
        self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))
        data = json.loads(body)
        self.assertEqual(len(data), 1)
        self.assertEqual(data[0]["device"], "LIGHT")

    def test_options_preflight_returns_204_without_cors_origin_by_default(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            conn.request("OPTIONS", "/api/logs", headers={"Origin": "http://localhost:8081"})
            resp = conn.getresponse()
            resp.read()
        finally:
            conn.close()

        self.assertEqual(resp.status, 204)
        self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))
        self.assertIn("GET", resp.getheader("Access-Control-Allow-Methods") or "")

    def test_mqtt_service_records_epoch_ts_ms_for_cold_join_jam_age_detection(self):
        store = LogStore(max_history=10)
        svc = MqttService.__new__(MqttService)
        svc.log_store = store
        svc._log_to_console = lambda *args, **kwargs: None

        before_ms = int(time.time() * 1000)
        msg = SimpleNamespace(
            topic="smarthome/cmd",
            payload=b'{"device":"DOOR","id":1,"action":"OPEN","data":{}}',
        )
        svc._on_message(None, None, msg)
        after_ms = int(time.time() * 1000)

        entries = store.get_logs()
        self.assertEqual(len(entries), 1)
        self.assertIn("ts_ms", entries[0])
        self.assertGreaterEqual(entries[0]["ts_ms"], before_ms)
        self.assertLessEqual(entries[0]["ts_ms"], after_ms)


class CorsConfigDefaultTests(unittest.TestCase):
    """Task C3: CORS_ALLOWED_ORIGINS defaults to "" (no cross-origin)."""

    def setUp(self):
        import config as config_module

        self._config_module = config_module
        self._saved = os.environ.get("CORS_ALLOWED_ORIGINS")
        os.environ.pop("CORS_ALLOWED_ORIGINS", None)
        importlib.reload(config_module)

    def tearDown(self):
        if self._saved is None:
            os.environ.pop("CORS_ALLOWED_ORIGINS", None)
        else:
            os.environ["CORS_ALLOWED_ORIGINS"] = self._saved
        importlib.reload(self._config_module)

    def test_default_is_no_cross_origin(self):
        self.assertEqual(self._config_module.Config.CORS_ALLOWED_ORIGINS, "")

    def test_explicit_allowlist_is_preserved(self):
        os.environ["CORS_ALLOWED_ORIGINS"] = "http://a.example,http://b.example"
        importlib.reload(self._config_module)
        self.assertEqual(
            self._config_module.Config.CORS_ALLOWED_ORIGINS,
            "http://a.example,http://b.example",
        )


class ExplicitAllowlistServerTests(unittest.TestCase):
    """Task C3: an explicit allowlist keeps echoing the exact matched origin."""

    def setUp(self):
        self.log_store = LogStore(max_history=10)

        class _TestController(ApiController):
            log_store = self.log_store
            mqtt_service = _FakeMqttService()
            rule_engine = _FakeRuleEngine()
            cors_allowed_origins = "http://localhost:8081"

        self.httpd = HTTPServer(("127.0.0.1", 0), _TestController)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def test_allowlisted_origin_gets_exact_origin_back(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            conn.request("GET", "/api/logs", headers={"Origin": "http://localhost:8081"})
            resp = conn.getresponse()
            resp.read()
        finally:
            conn.close()
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.getheader("Access-Control-Allow-Origin"), "http://localhost:8081")

    def test_unlisted_origin_gets_no_cors_header(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            conn.request("GET", "/api/logs", headers={"Origin": "http://evil.example"})
            resp = conn.getresponse()
            resp.read()
        finally:
            conn.close()
        self.assertEqual(resp.status, 200)
        self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))


class HardenedCorsStartupTests(unittest.TestCase):
    """Task C3: hardened refuses CORS_ALLOWED_ORIGINS="*" at startup."""

    def _capture_stderr(self):
        import io
        from unittest.mock import patch

        err = io.StringIO()
        return err, patch("sys.stderr", err)

    def test_hardened_rejects_wildcard_with_clear_stderr(self):
        err, patcher = self._capture_stderr()
        with patcher:
            with self.assertRaises(SystemExit) as ctx:
                validate_startup_security("hardened", "token", "*")
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertIn("CORS_ALLOWED_ORIGINS", err.getvalue())
        self.assertIn("SERVER_SECURITY_PROFILE", err.getvalue())

    def test_hardened_rejects_wildcard_inside_allowlist(self):
        # Finding N1: "*" anywhere in the comma-separated list is a wildcard.
        err, patcher = self._capture_stderr()
        with patcher:
            with self.assertRaises(SystemExit) as ctx:
                validate_startup_security(
                    "hardened", "token", "http://localhost:5173,*"
                )
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertIn("CORS_ALLOWED_ORIGINS", err.getvalue())

    def test_hardened_accepts_explicit_allowlist(self):
        validate_startup_security("hardened", "token", "http://localhost:5173")

    def test_hardened_accepts_empty_cors(self):
        validate_startup_security("hardened", "token", "")

    def test_legacy_still_honours_wildcard(self):
        validate_startup_security("legacy", "", "*")

    def test_legacy_wildcard_message_free_stderr(self):
        err, patcher = self._capture_stderr()
        with patcher:
            validate_startup_security("legacy", "", "*")
        self.assertEqual(err.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
