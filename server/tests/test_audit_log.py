"""Phase 5C — Task C5: durable audit logging + GET /api/audit.

Covers (plans/phase-5-security-hardening.md Task C5):
- `AuditLog` SQLite sink: WAL mode, thread-safe inserts, newest-first
  paginated reads, bounded retention (AUDIT_MAX_ROWS pruned on insert).
- Controller records: 401 auth failures (with auth_used flag), 429 rate
  limit hits, write operations (POST/PUT/DELETE with resource ids), and SSE
  stream starts — never logging raw tokens/secrets.
- GET /api/audit: Bearer-gated in hardened (401/200), open in legacy,
  paginated via limit/offset, strict 400s on malformed pagination.
"""

import json
import sqlite3
import threading
import urllib.parse
from http.server import HTTPServer
from socketserver import ThreadingMixIn
from unittest.mock import MagicMock

import pytest

from config import Config
from controllers.api_controller import ApiController, RateLimiter
from services.audit_log import AuditLog
from services.log_store import LogStore
from services.rfid_store import RfidWhitelistStore
from services.rule_engine import RuleEngine

TEST_TOKEN = "audit-secret-token"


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


# ---------------------------------------------------------------------------
# AuditLog service unit tests
# ---------------------------------------------------------------------------


class TestAuditLogService:
    def test_record_and_query_round_trip(self, tmp_path):
        audit = AuditLog(db_path=str(tmp_path / "audit.db"), max_rows=100)
        audit.record(
            ip="203.0.113.7", method="POST", path="/api/cmd",
            status=200, auth_used=True, detail="command:LIGHT:1:ON",
        )
        rows = audit.query()
        assert len(rows) == 1
        row = rows[0]
        assert row["ip"] == "203.0.113.7"
        assert row["method"] == "POST"
        assert row["path"] == "/api/cmd"
        assert row["status"] == 200
        assert row["auth_used"] is True
        assert row["detail"] == "command:LIGHT:1:ON"
        assert isinstance(row["ts"], float)
        assert isinstance(row["id"], int)
        audit.close()

    def test_detail_defaults_to_empty_string(self, tmp_path):
        audit = AuditLog(db_path=str(tmp_path / "audit.db"), max_rows=100)
        audit.record(ip="10.0.0.1", method="GET", path="/api/logs", status=200, auth_used=False)
        assert audit.query()[0]["detail"] == ""
        audit.close()

    def test_query_newest_first(self, tmp_path):
        audit = AuditLog(db_path=str(tmp_path / "audit.db"), max_rows=100)
        for i in range(3):
            audit.record(ip="10.0.0.1", method="GET", path=f"/p{i}", status=200, auth_used=False)
        assert [row["path"] for row in audit.query()] == ["/p2", "/p1", "/p0"]
        audit.close()

    def test_pagination_limit_offset(self, tmp_path):
        audit = AuditLog(db_path=str(tmp_path / "audit.db"), max_rows=100)
        for i in range(5):
            audit.record(ip="10.0.0.1", method="GET", path=f"/p{i}", status=200, auth_used=False)
        page = audit.query(limit=2, offset=1)
        assert [row["path"] for row in page] == ["/p3", "/p2"]
        audit.close()

    def test_retention_prunes_on_insert(self, tmp_path):
        audit = AuditLog(db_path=str(tmp_path / "audit.db"), max_rows=3)
        for i in range(5):
            audit.record(ip="10.0.0.1", method="GET", path=f"/p{i}", status=200, auth_used=False)
        assert audit.count() == 3
        assert [row["path"] for row in audit.query()] == ["/p4", "/p3", "/p2"]
        audit.close()

    def test_wal_mode_enabled(self, tmp_path):
        audit = AuditLog(db_path=str(tmp_path / "audit.db"), max_rows=100)
        mode = audit._conn.execute("PRAGMA journal_mode").fetchone()[0]
        assert mode.lower() == "wal"
        audit.close()

    def test_table_schema_columns(self, tmp_path):
        audit = AuditLog(db_path=str(tmp_path / "audit.db"), max_rows=100)
        cols = {
            row[1] for row in audit._conn.execute("PRAGMA table_info(audit_events)")
        }
        assert cols == {"id", "ts", "ip", "method", "path", "status", "auth_used", "detail"}
        audit.close()

    def test_thread_safety(self, tmp_path):
        audit = AuditLog(db_path=str(tmp_path / "audit.db"), max_rows=1000)
        errors = []

        def worker(n):
            try:
                for i in range(20):
                    audit.record(
                        ip=f"10.0.0.{n}", method="GET", path=f"/p{i}", status=200, auth_used=False
                    )
            except Exception as e:  # pragma: no cover
                errors.append(e)

        threads = [threading.Thread(target=worker, args=(n,)) for n in range(5)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        assert not errors
        assert audit.count() == 100
        audit.close()

    def test_close_is_idempotent(self, tmp_path):
        audit = AuditLog(db_path=str(tmp_path / "audit.db"), max_rows=100)
        audit.close()
        audit.close()

    def test_shares_events_db_file(self, tmp_path):
        """The audit table lives next to events in the same SQLite file (WAL)."""
        db = str(tmp_path / "events.db")
        audit = AuditLog(db_path=db, max_rows=10)
        audit.record(ip="10.0.0.1", method="GET", path="/p", status=200, auth_used=False)
        # A second connection sees the table (same file, WAL readers).
        raw = sqlite3.connect(db)
        try:
            tables = {
                row[0]
                for row in raw.execute("SELECT name FROM sqlite_master WHERE type='table'")
            }
            assert "audit_events" in tables
        finally:
            raw.close()
            audit.close()


class TestAuditConfig:
    def test_max_rows_default(self):
        assert Config.AUDIT_MAX_ROWS == 10000

    def test_db_file_defaults_to_events_db(self):
        assert Config.AUDIT_DB_FILE == Config.DB_FILE
        assert Config.AUDIT_DB_FILE.endswith("events.db")


# ---------------------------------------------------------------------------
# Controller integration (live server, hardened profile with token)
# ---------------------------------------------------------------------------


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True


def _make_handler(tmp_dir, audit_log=None, rate_limiter=None, profile="hardened"):
    log_store = LogStore(max_history=50)
    mqtt = MagicMock()
    mqtt.broker_host = "127.0.0.1"
    mqtt.broker_port = 1883
    mqtt.connected = True
    mqtt.send_command = MagicMock(return_value=True)
    rfid_store = RfidWhitelistStore(rfid_file=str(tmp_dir / "rfid.json"))
    rule_engine = RuleEngine(
        mqtt_service=mqtt, log_store=log_store,
        rules_file=str(tmp_dir / "rules.json"), max_events=100,
    )
    handler_cls = type(
        "AuditApiController",
        (ApiController,),
        {
            "log_store": log_store,
            "mqtt_service": mqtt,
            "rule_engine": rule_engine,
            "rfid_store": rfid_store,
            "auth_token": TEST_TOKEN,
            "security_profile": profile,
            "audit_log": audit_log,
            "rate_limiter": rate_limiter,
        },
    )
    return handler_cls, log_store, mqtt, rule_engine


def _start_server(handler_cls):
    server = ThreadedHTTPServer(("127.0.0.1", 0), handler_cls)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, f"http://127.0.0.1:{port}"


def _bearer(token):
    return {"Authorization": f"Bearer {token}"}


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
def audit_api(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("audit_rules")
    audit = AuditLog(db_path=str(tmp / "audit.db"), max_rows=500)
    handler_cls, log_store, mqtt, rule_engine = _make_handler(tmp, audit_log=audit)
    server, thread, base = _start_server(handler_cls)
    yield {"base": base, "audit": audit, "log_store": log_store, "mqtt": mqtt}
    _stop(server, thread)
    with rule_engine._lock:
        for timer in list(rule_engine._timers.values()):
            timer.cancel()
    audit.close()


def _stop(server, thread):
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
    assert not thread.is_alive()


def _rows_for(audit, **match):
    rows = audit.query(limit=1000)
    for key, value in match.items():
        rows = [r for r in rows if r[key] == value]
    return rows


class TestAuditRecording:
    def test_401_auth_failure_recorded_without_token(self, audit_api):
        status, _, _ = _request(audit_api["base"], "/api/cmd", method="POST", body={
            "device": "LIGHT", "id": 1, "action": "ON", "data": {},
        })
        assert status == 401
        rows = _rows_for(audit_api["audit"], status=401, path="/api/cmd", method="POST")
        assert len(rows) >= 1
        assert rows[0]["auth_used"] is False
        assert rows[0]["detail"] == "auth_failed"

    def test_401_with_wrong_token_records_auth_used(self, audit_api):
        status, _, _ = _request(
            audit_api["base"], "/api/cmd", method="POST",
            body={"device": "LIGHT", "id": 1, "action": "ON"},
            headers=_bearer("wrong-token"),
        )
        assert status == 401
        rows = _rows_for(audit_api["audit"], status=401)
        assert any(row["auth_used"] is True for row in rows)

    def test_429_rate_limit_hit_recorded(self, tmp_path_factory):
        tmp = tmp_path_factory.mktemp("audit_ratelimit")
        audit = AuditLog(db_path=str(tmp / "audit.db"), max_rows=100)
        limiter = RateLimiter(buckets={"read": (1, 0.0001)})
        handler_cls, _, _, rule_engine = _make_handler(tmp, audit_log=audit, rate_limiter=limiter)
        server, thread, base = _start_server(handler_cls)
        try:
            assert _request(base, "/api/logs", headers=_bearer(TEST_TOKEN))[0] == 200
            status, _, _ = _request(base, "/api/logs")
            assert status == 429
            rows = _rows_for(audit, status=429, path="/api/logs")
            assert len(rows) == 1
            assert rows[0]["detail"] == "rate_limit:read"
        finally:
            _stop(server, thread)
            with rule_engine._lock:
                for timer in list(rule_engine._timers.values()):
                    timer.cancel()
            audit.close()

    def test_command_write_op_recorded_with_resource_ids(self, audit_api):
        status, _, body = _request(
            audit_api["base"], "/api/cmd", method="POST",
            body={"device": "LIGHT", "id": 3, "action": "OFF", "data": {}},
            headers=_bearer(TEST_TOKEN),
        )
        assert status == 200
        rows = _rows_for(
            audit_api["audit"], status=200, method="POST", path="/api/cmd",
            detail="command:LIGHT:3:OFF",
        )
        assert len(rows) == 1
        assert rows[0]["auth_used"] is True

    def test_rule_lifecycle_ops_recorded_with_ids(self, audit_api):
        payload = {
            "name": "Audit rule",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "hello"}],
        }
        status, _, body = _request(
            audit_api["base"], "/api/rules", method="POST", body=payload,
            headers=_bearer(TEST_TOKEN),
        )
        assert status == 201
        assert len(_rows_for(audit_api["audit"], status=201, detail="rule_create")) == 1
        rule_id = json.loads(body)["rule"]["id"]

        status, _, _ = _request(
            audit_api["base"], f"/api/rules/{rule_id}", method="PUT",
            body={**payload, "name": "Audit rule renamed"}, headers=_bearer(TEST_TOKEN),
        )
        assert status == 200
        assert len(_rows_for(
            audit_api["audit"], status=200, detail=f"rule_update:{rule_id}"
        )) == 1

        status, _, _ = _request(
            audit_api["base"], f"/api/rules/{rule_id}", method="DELETE",
            headers=_bearer(TEST_TOKEN),
        )
        assert status == 200
        assert len(_rows_for(
            audit_api["audit"], status=200, detail=f"rule_delete:{rule_id}"
        )) == 1

    def test_rfid_write_ops_recorded(self, audit_api):
        status, _, body = _request(
            audit_api["base"], "/api/rfid", method="POST",
            body={"uid": "ABCD0307", "cardName": "Audit Card"},
            headers=_bearer(TEST_TOKEN),
        )
        assert status == 201
        assert len(_rows_for(audit_api["audit"], status=201, detail="rfid_create")) == 1

        status, _, _ = _request(
            audit_api["base"], "/api/rfid/ABCD0307", method="PUT",
            body={"cardName": "Renamed"}, headers=_bearer(TEST_TOKEN),
        )
        assert status == 200
        assert len(_rows_for(
            audit_api["audit"], status=200, detail="rfid_update:ABCD0307"
        )) == 1

        status, _, _ = _request(
            audit_api["base"], "/api/rfid/ABCD0307", method="DELETE",
            headers=_bearer(TEST_TOKEN),
        )
        assert status == 200
        assert len(_rows_for(
            audit_api["audit"], status=200, detail="rfid_delete:ABCD0307"
        )) == 1

    def test_sse_start_recorded(self, audit_api):
        import http.client
        import time as time_module

        port = int(audit_api["base"].rsplit(":", 1)[1])
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request("GET", "/api/stream", headers=_bearer(TEST_TOKEN))
            resp = conn.getresponse()
            assert resp.status == 200
            resp.close()
        finally:
            conn.close()
        # The row is written right after the handshake headers flush; poll
        # briefly so a descheduled handler thread cannot flake the assert.
        deadline = time_module.monotonic() + 5.0
        rows = []
        while time_module.monotonic() < deadline:
            rows = _rows_for(
                audit_api["audit"], status=200, detail="sse_start", path="/api/stream"
            )
            if rows:
                break
            time_module.sleep(0.05)
        assert len(rows) >= 1

    def test_reads_are_not_recorded(self, audit_api):
        before = audit_api["audit"].count()
        _request(audit_api["base"], "/api/logs", headers=_bearer(TEST_TOKEN))
        _request(audit_api["base"], "/api/health")
        assert audit_api["audit"].count() == before

    def test_no_token_ever_reaches_the_audit_trail(self, audit_api):
        rows = audit_api["audit"].query(limit=1000)
        for row in rows:
            blob = json.dumps(row)
            assert TEST_TOKEN not in blob
            assert "wrong-token" not in blob
            assert "Bearer" not in blob


class TestAuditCommittedBeforeResponse:
    """Finding M2: a write op's audit row must be committed to SQLite BEFORE
    the HTTP response goes out — a client that observed the 200 must never
    miss the audit entry (the old code wrote it after the response body)."""

    def test_audit_recorded_before_response_headers_are_sent(self, tmp_path_factory):
        tmp = tmp_path_factory.mktemp("audit_order")
        events = []
        events_lock = threading.Lock()

        class OrderTrackingAuditLog:
            def record(self, **kwargs):
                with events_lock:
                    events.append("audit")

            def query(self, **kwargs):
                return []

            def close(self):
                pass

        store = LogStore(max_history=10)
        mqtt = MagicMock()
        mqtt.broker_host = "127.0.0.1"
        mqtt.broker_port = 1883
        mqtt.connected = True

        class OrderController(ApiController):
            log_store = store
            mqtt_service = mqtt
            rule_engine = None
            rfid_store = None
            auth_token = TEST_TOKEN
            security_profile = "hardened"
            audit_log = OrderTrackingAuditLog()
            rate_limiter = None

            def end_headers(self):
                with events_lock:
                    events.append("headers")
                super().end_headers()

        server, thread, base = _start_server(OrderController)
        try:
            status, _, _ = _request(
                base, "/api/clear", method="POST", headers=_bearer(TEST_TOKEN)
            )
            assert status == 200
            with events_lock:
                # audit commit strictly before any response header byte.
                assert events == ["audit", "headers"]
        finally:
            _stop(server, thread)

    def test_write_audit_row_queryable_immediately_after_response(
        self, tmp_path_factory
    ):
        """Client-side view of the M2 race: right after the 200 returns, the
        audit row is already committed (no polling/waiting allowed)."""
        tmp = tmp_path_factory.mktemp("audit_immediate")
        audit = AuditLog(db_path=str(tmp / "audit.db"), max_rows=100)
        handler_cls, _, _, _ = _make_handler(tmp, audit_log=audit)
        server, thread, base = _start_server(handler_cls)
        try:
            status, _, _ = _request(
                base, "/api/clear", method="POST", headers=_bearer(TEST_TOKEN)
            )
            assert status == 200
            rows = _rows_for(audit, status=200, detail="clear_logs", path="/api/clear")
            assert len(rows) == 1
        finally:
            _stop(server, thread)
            audit.close()


class TestAuditEndpoint:
    def test_gated_in_hardened_401_without_token(self, audit_api):
        status, _, _ = _request(audit_api["base"], "/api/audit")
        assert status == 401

    def test_returns_rows_with_token(self, audit_api):
        audit_api["audit"].record(
            ip="203.0.113.9", method="POST", path="/api/cmd",
            status=200, auth_used=True, detail="command:DOOR:1:OPEN",
        )
        status, _, body = _request(
            audit_api["base"], "/api/audit", headers=_bearer(TEST_TOKEN)
        )
        assert status == 200
        rows = json.loads(body)
        assert isinstance(rows, list) and rows
        assert {"id", "ts", "ip", "method", "path", "status", "auth_used", "detail"} <= set(rows[0])
        assert any(row["detail"] == "command:DOOR:1:OPEN" for row in rows)

    def test_pagination_parameters(self, audit_api):
        audit = audit_api["audit"]
        for i in range(4):
            audit.record(ip="10.0.0.1", method="GET", path=f"/seed{i}", status=200, auth_used=False)
        status, _, body = _request(
            audit_api["base"], "/api/audit?limit=2&offset=1", headers=_bearer(TEST_TOKEN)
        )
        assert status == 200
        paths = [row["path"] for row in json.loads(body)]
        # Newest first; offset=1 skips the newest row (/seed3).
        assert paths == ["/seed2", "/seed1"]

    def test_invalid_limit_is_400(self, audit_api):
        status, _, _ = _request(
            audit_api["base"], "/api/audit?limit=zero", headers=_bearer(TEST_TOKEN)
        )
        assert status == 400

    def test_negative_offset_is_400(self, audit_api):
        status, _, _ = _request(
            audit_api["base"], "/api/audit?offset=-1", headers=_bearer(TEST_TOKEN)
        )
        assert status == 400

    def test_oversized_limit_is_400(self, audit_api):
        status, _, _ = _request(
            audit_api["base"], f"/api/audit?limit={2**63}", headers=_bearer(TEST_TOKEN)
        )
        assert status == 400

    def test_legacy_profile_keeps_audit_open(self, tmp_path_factory):
        tmp = tmp_path_factory.mktemp("audit_legacy")
        audit = AuditLog(db_path=str(tmp / "audit.db"), max_rows=100)
        handler_cls, _, _, rule_engine = _make_handler(tmp, audit_log=audit, profile="legacy")
        server, thread, base = _start_server(handler_cls)
        try:
            status, _, body = _request(base, "/api/audit")
            assert status == 200
            assert json.loads(body) == []
        finally:
            _stop(server, thread)
            with rule_engine._lock:
                for timer in list(rule_engine._timers.values()):
                    timer.cancel()
            audit.close()

    def test_without_audit_sink_endpoint_returns_empty_list(self, tmp_path_factory):
        tmp = tmp_path_factory.mktemp("audit_none")
        handler_cls, _, _, rule_engine = _make_handler(tmp, audit_log=None, profile="legacy")
        server, thread, base = _start_server(handler_cls)
        try:
            status, _, body = _request(base, "/api/audit")
            assert status == 200
            assert json.loads(body) == []
        finally:
            _stop(server, thread)
            with rule_engine._lock:
                for timer in list(rule_engine._timers.values()):
                    timer.cancel()
