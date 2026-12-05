"""Tests for server/services/event_db.py (EventDatabase) and its integration
with LogStore and the ApiController /api/logs pagination/filtering API.

Every database is created under pytest's tmp_path so the real
server/data/events.db is never dirtied by tests.
"""

import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import HTTPServer
from socketserver import ThreadingMixIn
from unittest.mock import MagicMock

import pytest

from controllers.api_controller import ApiController
from services.event_db import EventDatabase, parse_since
from services.log_store import LogStore
from services.rule_engine import RuleEngine


def _entry(device="LIGHT", dev_id=1, action="ON", data=None, ts=None, time_str="12:00:00", success=True):
    entry = {
        "time": time_str,
        "topic": "smarthome/logs",
        "device": device,
        "id": dev_id,
        "action": action,
        "success": success,
        "data": data if data is not None else {},
        "raw": f"{device}/{action}",
    }
    if ts is not None:
        entry["ts"] = ts
    return entry


@pytest.fixture()
def db(tmp_path):
    """Function-scoped EventDatabase on tmp_path (max_events=100)."""
    database = EventDatabase(db_path=str(tmp_path / "events.db"), max_events=100)
    yield database
    database.close()


# --------------------------------------------------------------------- #
# EventDatabase: schema, durability, WAL
# --------------------------------------------------------------------- #


class TestSchemaAndDurability:
    def test_wal_mode_enabled(self, db):
        mode = db._conn.execute("PRAGMA journal_mode").fetchone()[0]
        assert str(mode).lower() == "wal"

    def test_table_and_indexes_created(self, db):
        rows = db._conn.execute(
            "SELECT name FROM sqlite_master WHERE type IN ('table', 'index')"
        ).fetchall()
        names = {name for (name,) in rows}
        assert "events" in names
        assert "idx_events_ts" in names
        assert "idx_events_device_ts" in names

    def test_creates_missing_parent_directory(self, tmp_path):
        db_path = tmp_path / "nested" / "deep" / "events.db"
        database = EventDatabase(db_path=str(db_path), max_events=10)
        try:
            database.insert_event(_entry(dev_id=1))
            assert database.count() == 1
            assert db_path.exists()
        finally:
            database.close()

    def test_persists_across_close_and_reopen(self, tmp_path):
        """Restart simulation: close the DB, reopen it, history survives."""
        db_path = str(tmp_path / "events.db")
        first = EventDatabase(db_path=db_path, max_events=100)
        first.insert_event(_entry(dev_id=1, ts=1000.0, time_str="10:00:00"))
        first.insert_event(_entry(dev_id=2, ts=2000.0, time_str="11:00:00"))
        first.close()

        second = EventDatabase(db_path=db_path, max_events=100)
        try:
            events = second.query_events()
            assert [e["id"] for e in events] == [2, 1]
            assert events[0]["time"] == "11:00:00"
            assert events[0]["ts"] == 2000.0
            assert events[0]["topic"] == "smarthome/logs"
        finally:
            second.close()

    def test_close_is_idempotent_and_reopen_works(self, tmp_path):
        db_path = str(tmp_path / "events.db")
        database = EventDatabase(db_path=db_path, max_events=10)
        database.insert_event(_entry(dev_id=1))
        database.close()
        database.close()  # must not raise

        reopened = EventDatabase(db_path=db_path, max_events=10)
        try:
            assert reopened.count() == 1
        finally:
            reopened.close()


# --------------------------------------------------------------------- #
# EventDatabase: insert normalization and type fidelity
# --------------------------------------------------------------------- #


class TestInsertEvent:
    def test_returns_normalized_entry_with_log_shape(self, db):
        entry = _entry(dev_id=9, action="OFF", data={"level": 3})
        normalized = db.insert_event(entry)
        assert set(normalized.keys()) == {
            "time", "ts", "topic", "device", "id", "action", "success", "data", "raw",
        }
        assert normalized["id"] == 9
        assert normalized["device"] == "LIGHT"
        assert normalized["action"] == "OFF"
        assert isinstance(normalized["ts"], float)
        # The original entry dict is not mutated.
        assert "ts" not in entry

    def test_defaults_ts_to_now(self, db):
        before = time.time()
        normalized = db.insert_event({"device": "LIGHT", "id": 1})
        after = time.time()
        assert before <= normalized["ts"] <= after
        assert db.query_events()[0]["ts"] == normalized["ts"]

    def test_honors_explicit_ts(self, db):
        db.insert_event({"device": "LIGHT", "id": 1, "ts": 12345.5})
        assert db.query_events()[0]["ts"] == 12345.5

    def test_uses_iso_timestamp_field_when_ts_missing(self, db):
        dt = datetime(2026, 6, 1, 12, 30, 45, tzinfo=timezone.utc)
        normalized = db.insert_event({"device": "LIGHT", "id": 1, "timestamp": dt.isoformat()})
        assert normalized["ts"] == pytest.approx(dt.timestamp())

    def test_ignores_invalid_timestamp_field_and_falls_back_to_now(self, db):
        before = time.time()
        normalized = db.insert_event({"device": "LIGHT", "id": 1, "timestamp": "not-a-date"})
        after = time.time()
        assert before <= normalized["ts"] <= after

    def test_preserves_id_and_success_types(self, db):
        """entry["id"] must come back as int 1 when originally 1, "" when originally ""."""
        db.insert_event({"time": "12:00:00", "topic": "t", "device": "LIGHT",
                         "id": 1, "action": "ON", "success": True, "data": {}, "raw": "r1"})
        db.insert_event({"time": "12:00:01", "topic": "t", "device": "LIGHT",
                         "id": "", "action": "OFF", "success": False, "data": {}, "raw": "r2"})
        db.insert_event({"time": "12:00:02", "topic": "t", "device": "LIGHT",
                         "id": "7", "action": "ON", "success": None, "data": {}, "raw": "r3"})

        by_raw = {e["raw"]: e for e in db.query_events()}
        assert by_raw["r1"]["id"] == 1 and isinstance(by_raw["r1"]["id"], int)
        assert by_raw["r1"]["success"] is True
        assert by_raw["r2"]["id"] == "" and isinstance(by_raw["r2"]["id"], str)
        assert by_raw["r2"]["success"] is False
        assert by_raw["r3"]["id"] == "7" and isinstance(by_raw["r3"]["id"], str)
        assert by_raw["r3"]["success"] is None

    def test_handles_non_dict_data_safely(self, db):
        db.insert_event({"device": "LIGHT", "id": 1, "data": "text"})
        db.insert_event({"device": "LIGHT", "id": 2, "data": [1, 2, 3]})
        db.insert_event({"device": "LIGHT", "id": 3, "data": None})
        db.insert_event({"device": "LIGHT", "id": 4, "data": {"value": object()}})  # unserializable

        assert db.count() == 4  # nothing raised, nothing lost
        by_id = {e["id"]: e for e in db.query_events()}
        assert by_id[1]["data"] == "text"
        assert by_id[2]["data"] == [1, 2, 3]
        assert by_id[3]["data"] == {}
        assert by_id[4]["data"] == {}

    def test_nan_inf_data_sanitized_to_strict_json(self, db):
        """NaN/Infinity are invalid JSON (RFC 8259): stored as null, siblings kept."""
        data = {
            "temperature": float("nan"),
            "voltage": float("inf"),
            "current": float("-inf"),
            "humidity": 55,
        }
        db.insert_event(_entry(dev_id=1, data=data))

        event = db.query_events()[0]
        assert event["data"] == {
            "temperature": None,
            "voltage": None,
            "current": None,
            "humidity": 55,
        }

        # The stored column itself must parse with a strict JSON parser.
        row = db._conn.execute("SELECT data_json FROM events").fetchone()
        assert "NaN" not in row[0] and "Infinity" not in row[0]

        def _reject_constant(name):
            raise ValueError(f"non-standard JSON constant: {name}")

        json.loads(row[0], parse_constant=_reject_constant)  # must not raise

    def test_nan_inf_in_list_and_non_dict_data_sanitized(self, db):
        db.insert_event(_entry(dev_id=2, data=[1.0, float("nan"), float("inf")]))
        db.insert_event(_entry(dev_id=3, data=float("nan")))

        by_id = {e["id"]: e for e in db.query_events()}
        assert by_id[2]["data"] == [1.0, None, None]
        assert by_id[3]["data"] is None

    def test_non_finite_id_is_sanitized(self, db):
        db.insert_event({"device": "LIGHT", "id": float("inf"), "action": "ON"})
        assert db.query_events()[0]["id"] is None

    def test_nested_data_dict_roundtrips(self, db):
        data = {"temperature": 22.5, "meta": {"units": "C", "samples": [1, 2, 3]}}
        db.insert_event(_entry(dev_id=5, data=data))
        assert db.query_events()[0]["data"] == data

    def test_missing_fields_become_empty_strings(self, db):
        db.insert_event({"device": "LIGHT"})
        event = db.query_events()[0]
        assert event["time"] == ""
        assert event["topic"] == ""
        assert event["action"] == ""
        assert event["raw"] == ""
        assert event["id"] == ""
        assert event["data"] == {}


# --------------------------------------------------------------------- #
# EventDatabase: query_events filtering, pagination, ordering
# --------------------------------------------------------------------- #


class TestQueryEvents:
    def test_orders_newest_first_even_with_out_of_order_ts(self, db):
        db.insert_event(_entry(dev_id=1, ts=300.0))
        db.insert_event(_entry(dev_id=2, ts=100.0))
        db.insert_event(_entry(dev_id=3, ts=200.0))
        # Equal ts breaks ties by id DESC (newest inserted first).
        db.insert_event(_entry(dev_id=4, ts=100.0))
        db.insert_event(_entry(dev_id=5, ts=100.0))

        assert [e["id"] for e in db.query_events()] == [1, 3, 5, 4, 2]
        ts_list = [e["ts"] for e in db.query_events()]
        assert ts_list == sorted(ts_list, reverse=True)

    def test_device_filter(self, db):
        db.insert_event(_entry(device="LIGHT", dev_id=1, ts=1000.0))
        db.insert_event(_entry(device="DOOR", dev_id=2, ts=1001.0))
        db.insert_event(_entry(device="LIGHT", dev_id=3, ts=1002.0))

        assert [e["id"] for e in db.query_events(device="LIGHT")] == [3, 1]
        assert [e["id"] for e in db.query_events(device="DOOR")] == [2]
        assert len(db.query_events(device=None)) == 3
        assert len(db.query_events(device="ALL")) == 3

    def test_limit_and_offset_pagination(self, db):
        for i in range(6):
            db.insert_event(_entry(dev_id=i, ts=1000.0 + i))

        assert len(db.query_events()) == 6  # limit=None -> everything
        assert [e["id"] for e in db.query_events(limit=2)] == [5, 4]
        assert [e["id"] for e in db.query_events(offset=2)] == [3, 2, 1, 0]
        assert [e["id"] for e in db.query_events(limit=2, offset=2)] == [3, 2]
        assert [e["id"] for e in db.query_events(limit=2, offset=5)] == [0]
        assert db.query_events(limit=2, offset=6) == []

    def test_since_epoch_filter(self, db):
        for i in range(5):
            db.insert_event(_entry(dev_id=i, ts=1000.0 + i))

        assert [e["id"] for e in db.query_events(since=1002.0)] == [4, 3, 2]
        assert len(db.query_events(since=0.0)) == 5
        assert len(db.query_events(since=None)) == 5

    def test_combined_filters(self, db):
        for i in range(6):
            device = "LIGHT" if i % 2 == 0 else "DOOR"
            db.insert_event(_entry(device=device, dev_id=i, ts=1000.0 + i))

        events = db.query_events(device="LIGHT", since=1001.0, limit=1, offset=1)
        assert [e["id"] for e in events] == [2]

    def test_clamps_oversized_limit_and_offset(self, db):
        """Bindings beyond SQLite's INTEGER range must clamp, never OverflowError."""
        for i in range(4):
            db.insert_event(_entry(dev_id=i, ts=1000.0 + i))

        # limit beyond 2**63 - 1 degrades to "no limit".
        assert [e["id"] for e in db.query_events(limit=2**63)] == [3, 2, 1, 0]
        # Exactly 2**63 - 1 is bindable and returns everything.
        assert [e["id"] for e in db.query_events(limit=2**63 - 1)] == [3, 2, 1, 0]
        # offset beyond 2**63 - 1 clamps to the largest bindable value: skips all.
        assert db.query_events(offset=2**63) == []
        assert db.query_events(limit=2, offset=2**63) == []
        assert db.query_events(limit=2**63, offset=2**63) == []

    def test_tolerates_unusable_bounds(self, db):
        """Non-numeric / non-finite bounds degrade to safe defaults instead of raising."""
        for i in range(2):
            db.insert_event(_entry(dev_id=i, ts=1000.0 + i))

        assert len(db.query_events(limit="abc")) == 2      # ValueError -> no limit
        assert len(db.query_events(limit=float("inf"))) == 2  # int(inf) overflows -> no limit
        assert len(db.query_events(offset=float("nan"))) == 2  # ValueError -> offset 0
        assert len(db.query_events(limit=None, offset=None)) == 2  # TypeError -> defaults
        assert [e["id"] for e in db.query_events(limit="abc", offset="abc")] == [1, 0]


# --------------------------------------------------------------------- #
# EventDatabase: retention pruning, clear, count
# --------------------------------------------------------------------- #


class TestRetentionAndManagement:
    def test_prunes_oldest_beyond_max_events(self, tmp_path):
        database = EventDatabase(db_path=str(tmp_path / "events.db"), max_events=10)
        try:
            for i in range(15):
                database.insert_event(_entry(dev_id=i, ts=1000.0 + i))
            assert database.count() == 10
            events = database.query_events()
            # Exactly the newest 10 survive (dev_id 5..14).
            assert [e["id"] for e in events] == list(range(14, 4, -1))
        finally:
            database.close()

    def test_pruning_never_drifts_past_max_events(self, tmp_path):
        database = EventDatabase(db_path=str(tmp_path / "events.db"), max_events=7)
        try:
            for i in range(30):
                database.insert_event(_entry(dev_id=i, ts=1000.0 + i))
                assert database.count() <= 7
            assert database.count() == 7
            assert [e["id"] for e in database.query_events()] == list(range(29, 22, -1))
        finally:
            database.close()

    def test_clear_removes_all_rows(self, db):
        for i in range(5):
            db.insert_event(_entry(dev_id=i))
        assert db.count() == 5
        db.clear()
        assert db.count() == 0
        assert db.query_events() == []


# --------------------------------------------------------------------- #
# EventDatabase: concurrent multi-threaded access
# --------------------------------------------------------------------- #


class TestConcurrentAccess:
    def test_concurrent_inserts_and_reads_never_hit_lock_errors(self, tmp_path):
        """Writers + readers across threads: no 'database is locked', no losses."""
        database = EventDatabase(db_path=str(tmp_path / "events.db"), max_events=1000)
        try:
            errors = []
            inserts_per_writer = 20
            writers = 6

            def writer(offset):
                try:
                    for i in range(inserts_per_writer):
                        database.insert_event(
                            _entry(device="LIGHT" if i % 2 else "DOOR", dev_id=offset + i)
                        )
                except Exception as e:
                    errors.append(e)

            def reader():
                try:
                    for _ in range(10):
                        database.query_events(limit=5)
                        database.query_events(device="LIGHT", limit=3, offset=1)
                except Exception as e:
                    errors.append(e)

            threads = [
                threading.Thread(target=writer, args=(w * inserts_per_writer,))
                for w in range(writers)
            ]
            threads += [threading.Thread(target=reader) for _ in range(3)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=30)

            assert not any(t.is_alive() for t in threads)
            assert errors == []
            assert database.count() == writers * inserts_per_writer
        finally:
            database.close()


# --------------------------------------------------------------------- #
# parse_since
# --------------------------------------------------------------------- #


class TestParseSince:
    def test_accepts_epoch_numbers(self):
        assert parse_since(1000) == 1000.0
        assert parse_since(1000.5) == 1000.5
        assert parse_since(0) == 0.0

    def test_accepts_epoch_strings(self):
        assert parse_since("1000") == 1000.0
        assert parse_since("1000.75") == 1000.75
        assert parse_since("  1000  ") == 1000.0
        assert parse_since("0") == 0.0

    def test_accepts_iso_8601_with_z_suffix(self):
        assert parse_since("1970-01-01T00:16:40Z") == 1000.0
        assert parse_since("1970-01-01T00:16:40z") == 1000.0

    def test_accepts_iso_8601_with_offsets(self):
        assert parse_since("1970-01-01T00:16:40+00:00") == 1000.0
        assert parse_since("1970-01-01T02:16:40+02:00") == 1000.0
        assert parse_since("1969-12-31T19:16:40-05:00") == 1000.0

    def test_interprets_naive_iso_as_local_time(self):
        naive = "2026-06-01T12:30:45"
        assert parse_since(naive) == pytest.approx(datetime.fromisoformat(naive).timestamp())

    def test_rejects_invalid_values(self):
        for bad in ("abc", "", "   ", "not-a-date", None, [], {}, True, False,
                    -1, -0.5, "nan", "inf", "-inf"):
            with pytest.raises(ValueError):
                parse_since(bad)

    def test_rejects_nonfinite_floats(self):
        for bad in (float("nan"), float("inf"), float("-inf")):
            with pytest.raises(ValueError):
                parse_since(bad)


# --------------------------------------------------------------------- #
# LogStore backed by EventDatabase
# --------------------------------------------------------------------- #


class TestLogStoreWithEventDatabase:
    def test_startup_preload_loads_recent_history(self, db):
        for i in range(10):
            db.insert_event(_entry(dev_id=i, ts=1000.0 + i))

        store = LogStore(max_history=5, event_db=db)
        # In-memory window holds the newest 5, oldest->newest.
        assert [e["id"] for e in store._history] == [5, 6, 7, 8, 9]
        # Public reads serve the full persistent history, newest first.
        assert [e["id"] for e in store.get_logs()] == [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]
        assert [e["id"] for e in store.get_logs(limit=5)] == [9, 8, 7, 6, 5]

    def test_startup_preload_empty_db(self, db):
        store = LogStore(max_history=5, event_db=db)
        assert store.get_logs() == []

    def test_add_log_persists_and_notifies_subscribers(self, db):
        store = LogStore(max_history=10, event_db=db)
        q = store.subscribe()
        store.add_log(_entry(dev_id=42))

        received = q.get(timeout=1)
        assert received["id"] == 42
        assert isinstance(received["ts"], float)  # normalized with resolved ts
        assert db.count() == 1
        assert [e["id"] for e in store.get_logs()] == [42]

    def test_reads_full_persistent_history_beyond_max_history(self, db):
        """In-memory window is capped, but /api/logs-style reads hit SQLite."""
        store = LogStore(max_history=3, event_db=db)
        for i in range(6):
            store.add_log(_entry(dev_id=i, ts=1000.0 + i))

        assert len(store._history) == 3
        assert [e["id"] for e in store.get_logs()] == [5, 4, 3, 2, 1, 0]
        assert [e["id"] for e in store.get_logs(limit=2)] == [5, 4]
        assert [e["id"] for e in store.get_logs(limit=2, offset=4)] == [1, 0]

    def test_clear_empties_memory_and_database(self, db):
        store = LogStore(max_history=10, event_db=db)
        for i in range(3):
            store.add_log(_entry(dev_id=i))
        store.clear()
        assert store.get_logs() == []
        assert db.count() == 0

    def test_since_offset_limit_work_in_memory_without_event_db(self):
        store = LogStore()
        assert store.event_db is None
        for i in range(6):
            store.add_log(_entry(dev_id=i, ts=1000.0 + i))

        assert [e["id"] for e in store.get_logs(since=1002.0)] == [5, 4, 3, 2]
        assert [e["id"] for e in store.get_logs(offset=2)] == [3, 2, 1, 0]
        assert [e["id"] for e in store.get_logs(limit=2, offset=1)] == [4, 3]

        # Entries without ts still flow when no since filter is given.
        store.add_log(_entry(dev_id=99))
        assert len(store.get_logs()) == 7

    def test_preload_with_zero_max_history_loads_nothing(self, db):
        """max_history <= 0 must not make the preload pull every persisted row."""
        for i in range(10):
            db.insert_event(_entry(dev_id=i, ts=1000.0 + i))

        store = LogStore(max_history=0, event_db=db)
        assert store._history == []
        # Public reads still serve the full persistent history via the DB path.
        assert [e["id"] for e in store.get_logs()] == list(range(9, -1, -1))

    def test_preload_with_negative_max_history_loads_nothing(self, db):
        for i in range(5):
            db.insert_event(_entry(dev_id=i, ts=1000.0 + i))

        store = LogStore(max_history=-3, event_db=db)
        assert store._history == []
        assert [e["id"] for e in store.get_logs()] == [4, 3, 2, 1, 0]

    def test_get_logs_degrades_to_memory_when_db_query_fails(self, db):
        """If the persistent query raises, get_logs falls back to the in-memory window."""

        class _ExplodingDb:
            def query_events(self, **kwargs):
                raise RuntimeError("db down")

            def insert_event(self, entry):
                raise RuntimeError("db down")

        store = LogStore(max_history=5, event_db=_ExplodingDb())
        store.add_log(_entry(dev_id=7))  # insert fails -> in-memory fallback with resolved ts

        logs = store.get_logs()  # query fails -> in-memory fallback
        assert [e["id"] for e in logs] == [7]
        assert isinstance(logs[0]["ts"], float)

    def test_clear_survives_db_clear_failure(self, db):
        class _BrokenClearDb:
            def query_events(self, **kwargs):
                return []

            def clear(self):
                raise RuntimeError("db down")

        store = LogStore(max_history=5, event_db=_BrokenClearDb())
        store.add_log(_entry(dev_id=1))
        store.clear()  # must not raise
        assert store._history == []

    def test_backwards_compatible_without_event_db(self):
        store = LogStore(max_history=5)
        entry = _entry(dev_id=7)
        store.add_log(entry)
        assert store.get_logs() == [entry]  # untouched, no ts injected
        store.clear()
        assert store.get_logs() == []


# --------------------------------------------------------------------- #
# ApiController GET /api/logs through a live HTTP server (with SQLite)
# --------------------------------------------------------------------- #


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    """Same as server/main.py's server: daemon threads for SSE + concurrency."""
    daemon_threads = True


def _start_server(tmp_path, db_path, max_history=3):
    """Boots a live ThreadedHTTPServer with LogStore + EventDatabase (tmp files)."""
    event_db = EventDatabase(db_path=db_path, max_events=10000)
    log_store = LogStore(max_history=max_history, event_db=event_db)

    mqtt = MagicMock()
    mqtt.broker_host = "127.0.0.1"
    mqtt.broker_port = 1883
    mqtt.connected = True
    mqtt.send_command = MagicMock(return_value=True)

    rule_engine = RuleEngine(
        mqtt_service=mqtt,
        log_store=log_store,
        rules_file=str(tmp_path / "rules.json"),
        max_events=100,
    )

    handler = type("ApiHandlerWithDb", (ApiController,), {
        "log_store": log_store,
        "mqtt_service": mqtt,
        "rule_engine": rule_engine,
    })
    server = ThreadedHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    return {
        "base": f"http://127.0.0.1:{port}",
        "log_store": log_store,
        "event_db": event_db,
        "db_path": db_path,
        "mqtt": mqtt,
        "engine": rule_engine,
        "server": server,
        "thread": thread,
    }


def _stop_server(ctx):
    ctx["server"].shutdown()
    ctx["server"].server_close()
    ctx["thread"].join(timeout=5)
    assert not ctx["thread"].is_alive()
    with ctx["engine"]._lock:
        for timer in list(ctx["engine"]._timers.values()):
            timer.cancel()
    ctx["event_db"].close()


@pytest.fixture()
def api_with_db(tmp_path):
    """Function-scoped live HTTP server backed by a real EventDatabase."""
    ctx = _start_server(tmp_path, str(tmp_path / "events.db"), max_history=3)
    yield ctx
    _stop_server(ctx)


def _request(base, path, method="GET", body=None):
    req = urllib.request.Request(base + path, method=method)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req.add_header("Content-Type", "application/json")
        req.add_header("Content-Length", str(len(data)))
    try:
        with urllib.request.urlopen(req, data=data, timeout=5) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


class TestApiLogsWithDatabase:
    def test_logs_return_full_persistent_history(self, api_with_db):
        store = api_with_db["log_store"]
        for i in range(6):
            store.add_log(_entry(dev_id=i, ts=1000.0 + i))

        status, headers, body = _request(api_with_db["base"], "/api/logs")
        assert status == 200
        assert headers["Content-Type"].startswith("application/json")
        logs = json.loads(body)
        assert isinstance(logs, list)
        # max_history is 3, yet the API serves the full persistent history.
        assert [e["id"] for e in logs] == [5, 4, 3, 2, 1, 0]
        assert all(isinstance(e["id"], int) for e in logs)
        assert all(isinstance(e["ts"], float) for e in logs)

    def test_logs_offset_and_limit_paginate(self, api_with_db):
        store = api_with_db["log_store"]
        for i in range(6):
            store.add_log(_entry(dev_id=i, ts=1000.0 + i))

        status, _, body = _request(api_with_db["base"], "/api/logs?limit=2")
        assert status == 200
        assert [e["id"] for e in json.loads(body)] == [5, 4]

        status, _, body = _request(api_with_db["base"], "/api/logs?limit=2&offset=2")
        assert [e["id"] for e in json.loads(body)] == [3, 2]

        status, _, body = _request(api_with_db["base"], "/api/logs?offset=4")
        assert [e["id"] for e in json.loads(body)] == [1, 0]

        status, _, body = _request(api_with_db["base"], "/api/logs?offset=99")
        assert json.loads(body) == []

    def test_logs_since_epoch(self, api_with_db):
        store = api_with_db["log_store"]
        for i in range(5):
            store.add_log(_entry(dev_id=i, ts=1000.0 + i))

        status, _, body = _request(api_with_db["base"], "/api/logs?since=1002")
        assert status == 200
        assert [e["id"] for e in json.loads(body)] == [4, 3, 2]

    def test_logs_since_iso_8601(self, api_with_db):
        store = api_with_db["log_store"]
        for i in range(5):
            store.add_log(_entry(dev_id=i, ts=1000.0 + i))

        # 1970-01-01T00:16:43Z == Unix epoch 1003.
        since = urllib.parse.quote("1970-01-01T00:16:43Z")
        status, _, body = _request(api_with_db["base"], f"/api/logs?since={since}")
        assert status == 200
        assert [e["id"] for e in json.loads(body)] == [4, 3]

    def test_logs_combined_device_limit_offset_since(self, api_with_db):
        store = api_with_db["log_store"]
        for i in range(6):
            device = "LIGHT" if i % 2 == 0 else "DOOR"
            store.add_log(_entry(device=device, dev_id=i, ts=1000.0 + i))

        status, _, body = _request(
            api_with_db["base"], "/api/logs?device=LIGHT&since=1001&limit=1&offset=1"
        )
        assert status == 200
        assert [e["id"] for e in json.loads(body)] == [2]

    def test_logs_invalid_offset_rejected(self, api_with_db):
        for bad in ("-1", "abc", "1.5"):
            status, _, body = _request(api_with_db["base"], f"/api/logs?offset={bad}")
            assert status == 400
            payload = json.loads(body)
            assert payload["status"] == "error"
            assert "offset" in payload["message"]

    def test_logs_oversized_bounds_rejected(self, api_with_db):
        """SQLite binding overflow must surface as HTTP 400, never a 500/traceback."""
        for bad in (str(2**63), str(10**30)):
            status, _, body = _request(api_with_db["base"], f"/api/logs?limit={bad}")
            assert status == 400
            assert "limit" in json.loads(body)["message"]

            status, _, body = _request(api_with_db["base"], f"/api/logs?offset={bad}")
            assert status == 400
            assert "offset" in json.loads(body)["message"]

    def test_logs_max_int64_bounds_served(self, api_with_db):
        """2**63 - 1 is bindable end-to-end: limit returns all rows, offset skips all."""
        store = api_with_db["log_store"]
        for i in range(3):
            store.add_log(_entry(dev_id=i, ts=1000.0 + i))

        status, _, body = _request(api_with_db["base"], f"/api/logs?limit={2**63 - 1}")
        assert status == 200
        assert [e["id"] for e in json.loads(body)] == [2, 1, 0]

        status, _, body = _request(api_with_db["base"], f"/api/logs?offset={2**63 - 1}")
        assert status == 200
        assert json.loads(body) == []

    def test_logs_invalid_since_rejected(self, api_with_db):
        for bad in ("not-a-timestamp", "2026-13-45T99:99:99", "-5", "nan"):
            status, _, body = _request(
                api_with_db["base"], f"/api/logs?since={urllib.parse.quote(bad)}"
            )
            assert status == 400
            payload = json.loads(body)
            assert payload["status"] == "error"
            assert "since" in payload["message"]

    def test_persistence_across_log_store_restart(self, api_with_db, tmp_path):
        """Events written before a restart are served by a fresh stack."""
        ctx = api_with_db
        for i in range(4):
            ctx["log_store"].add_log(_entry(dev_id=i))

        status, _, body = _request(ctx["base"], "/api/logs")
        assert status == 200
        assert [e["id"] for e in json.loads(body)] == [3, 2, 1, 0]

        # Simulate a process restart: brand-new EventDatabase + LogStore on
        # the same SQLite file, behind a new HTTP server.
        restarted = _start_server(tmp_path, ctx["db_path"], max_history=2)
        try:
            status, _, body = _request(restarted["base"], "/api/logs")
            assert status == 200
            assert [e["id"] for e in json.loads(body)] == [3, 2, 1, 0]

            status, _, body = _request(restarted["base"], "/api/logs?limit=2")
            assert [e["id"] for e in json.loads(body)] == [3, 2]

            status, _, body = _request(restarted["base"], "/api/logs?offset=3")
            assert [e["id"] for e in json.loads(body)] == [0]
        finally:
            _stop_server(restarted)
