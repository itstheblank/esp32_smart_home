"""Tests for Phase 4 - Task 5 light energy telemetry.

Covers:
- `EventDatabase.compute_light_energy_stats` interval integration over the
  SQLite LIGHT ON/OFF log.
- `LogStore.get_light_energy_stats` in-memory parity (`event_db is None`),
  parameter validation, and the closed-DB fallback to the in-memory window.
- `GET /api/stats/energy` served through a live ThreadedHTTPServer
  (200 default/custom `hours` & `watts`, 400 on invalid values).

Every database lives under pytest's tmp_path so the real
server/data/events.db is never dirtied.
"""

import json
import threading
import time
import urllib.error
import urllib.request
from http.server import HTTPServer
from socketserver import ThreadingMixIn
from unittest.mock import MagicMock

import pytest

from controllers.api_controller import ApiController
from services.event_db import EventDatabase
from services.log_store import LogStore

HOURS_24_SECONDS = 24.0 * 3600.0


def _entry(device="LIGHT", dev_id=1, action="ON", ts=None, success=True):
    entry = {
        "time": "12:00:00",
        "topic": "smarthome/logs",
        "device": device,
        "id": dev_id,
        "action": action,
        "success": success,
        "data": {},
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
# EventDatabase.compute_light_energy_stats
# --------------------------------------------------------------------- #


class TestComputeLightEnergyStats:
    def test_on_off_interval_counted(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(action="ON", ts=end - 1800))
        db.insert_event(_entry(action="OFF", ts=end - 600))

        stats = db.compute_light_energy_stats(now_ts=end)

        assert stats["onSeconds"] == 1200.0
        assert stats["sampleCount"] == 2
        assert stats["hasData"] is True
        assert stats["lightState"] == "OFF"
        assert stats["windowHours"] == 24.0
        assert stats["windowSeconds"] == HOURS_24_SECONDS
        assert stats["powerWatts"] == 10.0
        assert stats["dutyCyclePercent"] == round(1200.0 / HOURS_24_SECONDS * 100.0, 2)
        assert stats["estimatedWh"] == round((1200.0 / 3600.0) * 10.0, 3)

    def test_continuous_on_integrates_until_window_end(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(action="ON", ts=end - 3600))

        stats = db.compute_light_energy_stats(now_ts=end)

        assert stats["onSeconds"] == 3600.0
        assert stats["lightState"] == "ON"
        assert stats["dutyCyclePercent"] == 4.17  # 3600/86400*100
        assert stats["estimatedWh"] == 10.0  # 1h @ 10W

    def test_on_state_carried_in_from_before_window(self, db):
        end = 1_000_000.0
        # Turned ON long before the window start: the whole window is ON.
        db.insert_event(_entry(action="ON", ts=end - 3 * HOURS_24_SECONDS))

        stats = db.compute_light_energy_stats(now_ts=end)

        assert stats["sampleCount"] == 0  # no transitions inside the window
        assert stats["onSeconds"] == HOURS_24_SECONDS
        assert stats["dutyCyclePercent"] == 100.0
        assert stats["estimatedWh"] == 240.0  # 24h @ 10W
        assert stats["lightState"] == "ON"
        assert stats["hasData"] is True

    def test_off_state_carried_in_from_before_window(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(action="ON", ts=end - 3 * HOURS_24_SECONDS))
        db.insert_event(_entry(action="OFF", ts=end - 2 * HOURS_24_SECONDS))

        stats = db.compute_light_energy_stats(now_ts=end)

        assert stats["onSeconds"] == 0.0
        assert stats["dutyCyclePercent"] == 0.0
        assert stats["estimatedWh"] == 0.0
        assert stats["lightState"] == "OFF"
        assert stats["hasData"] is True

    def test_duplicate_on_transitions_do_not_double_count(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(action="ON", ts=end - 1000))
        db.insert_event(_entry(action="ON", ts=end - 500))

        stats = db.compute_light_energy_stats(now_ts=end)

        assert stats["onSeconds"] == 1000.0  # from the first ON to end_ts
        assert stats["lightState"] == "ON"
        assert stats["dutyCyclePercent"] == 1.16  # 1000/86400*100
        assert stats["estimatedWh"] == 2.778  # 1000s @ 10W

    def test_failed_events_are_ignored(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(action="ON", ts=end - 1000, success=False))

        stats = db.compute_light_energy_stats(now_ts=end)

        assert stats["onSeconds"] == 0.0
        assert stats["hasData"] is False
        assert stats["lightState"] == "UNKNOWN"

    def test_failed_off_does_not_end_a_carried_in_on(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(action="ON", ts=end - 2 * HOURS_24_SECONDS))
        db.insert_event(_entry(action="OFF", ts=end - 100, success=False))

        stats = db.compute_light_energy_stats(now_ts=end)

        assert stats["onSeconds"] == HOURS_24_SECONDS  # failed OFF ignored
        assert stats["lightState"] == "ON"

    def test_empty_db_reports_unknown(self, db):
        stats = db.compute_light_energy_stats(now_ts=1_000_000.0)

        assert stats["hasData"] is False
        assert stats["lightState"] == "UNKNOWN"
        assert stats["onSeconds"] == 0.0
        assert stats["sampleCount"] == 0
        assert stats["dutyCyclePercent"] == 0.0
        assert stats["estimatedWh"] == 0.0

    def test_non_light_devices_are_ignored(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(device="DOOR", action="OPEN", ts=end - 5000))
        db.insert_event(_entry(device="DOOR", action="CLOSE", ts=end - 100))

        stats = db.compute_light_energy_stats(now_ts=end)

        assert stats["hasData"] is False
        assert stats["lightState"] == "UNKNOWN"
        assert stats["onSeconds"] == 0.0

    def test_device_id_filter(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(dev_id=1, action="ON", ts=end - 1000))
        db.insert_event(_entry(dev_id=2, action="OFF", ts=end - 500))

        stats_id1 = db.compute_light_energy_stats(now_ts=end, device_id=1)
        assert stats_id1["onSeconds"] == 1000.0
        assert stats_id1["lightState"] == "ON"

        stats_id2 = db.compute_light_energy_stats(now_ts=end, device_id=2)
        assert stats_id2["onSeconds"] == 0.0
        assert stats_id2["lightState"] == "OFF"

        # Without an explicit device_id, every LIGHT instance aggregates.
        stats_all = db.compute_light_energy_stats(now_ts=end)
        assert stats_all["onSeconds"] == 500.0
        assert stats_all["sampleCount"] == 2

    def test_precision_of_duty_cycle_and_wh(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(action="ON", ts=end - 1234))

        stats = db.compute_light_energy_stats(now_ts=end)

        assert stats["onSeconds"] == 1234.0
        assert stats["dutyCyclePercent"] == 1.43  # 1234/86400*100 -> 1.4282
        assert stats["estimatedWh"] == 3.428  # 1234s @ 10W -> 3.42777...

    def test_custom_window_and_power(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(action="ON", ts=end - 1800))

        stats = db.compute_light_energy_stats(now_ts=end, window_hours=1, power_watts=100)

        assert stats["windowHours"] == 1.0
        assert stats["windowSeconds"] == 3600.0
        assert stats["powerWatts"] == 100.0
        assert stats["onSeconds"] == 1800.0
        assert stats["dutyCyclePercent"] == 50.0
        assert stats["estimatedWh"] == 50.0

    def test_fractional_window_hours(self, db):
        stats = db.compute_light_energy_stats(now_ts=1_000_000.0, window_hours=0.5)

        assert stats["windowHours"] == 0.5
        assert stats["windowSeconds"] == 1800.0

    @pytest.mark.parametrize(
        "kwargs",
        [
            {"window_hours": 0},
            {"window_hours": -1},
            {"window_hours": 0.0},
            {"window_hours": float("nan")},
            {"window_hours": float("inf")},
            {"window_hours": "24"},
            {"power_watts": 0},
            {"power_watts": -5},
            {"power_watts": float("nan")},
            {"power_watts": "10"},
            {"now_ts": -1},
        ],
    )
    def test_invalid_inputs_raise_value_error(self, db, kwargs):
        with pytest.raises(ValueError):
            db.compute_light_energy_stats(**kwargs)

    def test_defaults_use_current_time(self, db):
        before = time.time()
        stats = db.compute_light_energy_stats()
        after = time.time()

        assert HOURS_24_SECONDS - (after - before) <= stats["windowSeconds"]
        assert stats["windowSeconds"] <= HOURS_24_SECONDS


# --------------------------------------------------------------------- #
# LogStore in-memory parity + fallback
# --------------------------------------------------------------------- #


class TestLogStoreEnergyStats:
    def _seeded_entries(self, end):
        return [
            _entry(action="ON", ts=end - 3000),
            _entry(action="OFF", ts=end - 1500),
            _entry(action="ON", ts=end - 600),
            _entry(device="DOOR", action="OPEN", ts=end - 100),
        ]

    def test_in_memory_matches_event_db_result(self, db):
        end = 1_000_000.0
        entries = self._seeded_entries(end)
        for entry in entries:
            db.insert_event(entry)
        db_stats = db.compute_light_energy_stats(now_ts=end)

        store = LogStore(max_history=50)
        for entry in entries:
            store.add_log(entry)
        mem_stats = store.get_light_energy_stats(now_ts=end)

        assert mem_stats == db_stats
        assert mem_stats["onSeconds"] == 2100.0
        assert mem_stats["lightState"] == "ON"

    def test_in_memory_device_id_parity(self, db):
        end = 1_000_000.0
        entries = [
            _entry(dev_id=1, action="ON", ts=end - 1000),
            _entry(dev_id=2, action="OFF", ts=end - 500),
        ]
        for entry in entries:
            db.insert_event(entry)
        db_stats = db.compute_light_energy_stats(now_ts=end, device_id=1)

        store = LogStore(max_history=50)
        for entry in entries:
            store.add_log(entry)
        mem_stats = store.get_light_energy_stats(now_ts=end, device_id=1)

        assert mem_stats == db_stats
        assert mem_stats["onSeconds"] == 1000.0

    def test_in_memory_empty_history_unknown(self):
        store = LogStore(max_history=50)
        stats = store.get_light_energy_stats(now_ts=1_000_000.0)

        assert stats["hasData"] is False
        assert stats["lightState"] == "UNKNOWN"

    def test_invalid_parameters_raise_value_error(self):
        store = LogStore(max_history=50)
        with pytest.raises(ValueError):
            store.get_light_energy_stats(window_hours=0)
        with pytest.raises(ValueError):
            store.get_light_energy_stats(power_watts=-1)

    def test_closed_db_falls_back_to_in_memory(self, db):
        end = 1_000_000.0
        db.insert_event(_entry(action="ON", ts=end - 1000))
        store = LogStore(max_history=50, event_db=db)  # preload fills _history
        db.close()  # persistent store becomes unavailable

        stats = store.get_light_energy_stats(now_ts=end)  # must not raise

        assert stats["onSeconds"] == 1000.0
        assert stats["hasData"] is True
        assert stats["lightState"] == "ON"


# --------------------------------------------------------------------- #
# GET /api/stats/energy (live ThreadedHTTPServer)
# --------------------------------------------------------------------- #


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    """Same as server/main.py's server: daemon threads for concurrency."""
    daemon_threads = True


def _request(base, path):
    req = urllib.request.Request(base + path, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


@pytest.fixture()
def api():
    """Function-scoped live HTTP server with a fresh (empty) LogStore."""
    log_store = LogStore(max_history=300)
    mqtt = MagicMock()
    mqtt.broker_host = "127.0.0.1"
    mqtt.broker_port = 1883
    mqtt.connected = True

    handler = type(
        "EnergyApiController",
        (ApiController,),
        {"log_store": log_store, "mqtt_service": mqtt},
    )
    server = ThreadedHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    yield {"base": f"http://127.0.0.1:{port}", "log_store": log_store}

    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
    assert not thread.is_alive()


class TestEnergyApiEndpoint:
    def test_default_window_returns_computed_stats(self, api):
        now = time.time()
        api["log_store"].add_log(_entry(action="ON", ts=now - 1800))

        status, headers, body = _request(api["base"], "/api/stats/energy")

        assert status == 200
        assert headers["Content-Type"].startswith("application/json")
        # CORS (Phase 5C - Task C3): the default is NO cross-origin allowed;
        # the mobile/web origin must be explicitly allowlisted in deployment.
        assert "Access-Control-Allow-Origin" not in headers
        data = json.loads(body)
        assert data["hasData"] is True
        assert data["windowHours"] == 24.0
        assert data["windowSeconds"] == HOURS_24_SECONDS
        assert data["powerWatts"] == 10.0
        assert data["lightState"] == "ON"
        # The light is still ON at request time (>= the seeded 1800s).
        assert 1800.0 <= data["onSeconds"] <= 1830.0
        assert 2.08 <= data["dutyCyclePercent"] <= 2.12
        assert 5.0 <= data["estimatedWh"] <= 5.1

    def test_custom_hours_and_watts(self, api):
        now = time.time()
        api["log_store"].add_log(_entry(action="ON", ts=now - 1800))

        status, _, body = _request(
            api["base"], "/api/stats/energy?hours=1&watts=100"
        )

        assert status == 200
        data = json.loads(body)
        assert data["windowHours"] == 1.0
        assert data["windowSeconds"] == 3600.0
        assert data["powerWatts"] == 100.0
        # 1800s of a 1h window @ 100W -> ~50% duty, ~50Wh.
        assert 49.9 <= data["dutyCyclePercent"] <= 51.0
        assert 49.9 <= data["estimatedWh"] <= 51.0

    def test_no_telemetry_reports_unknown(self, api):
        status, _, body = _request(api["base"], "/api/stats/energy")

        assert status == 200
        data = json.loads(body)
        assert data["hasData"] is False
        assert data["lightState"] == "UNKNOWN"
        assert data["onSeconds"] == 0.0

    def test_hours_watts_boundaries_are_accepted(self, api):
        status, _, body = _request(
            api["base"], "/api/stats/energy?hours=168&watts=10000"
        )

        assert status == 200
        data = json.loads(body)
        assert data["windowHours"] == 168.0
        assert data["powerWatts"] == 10000.0

    @pytest.mark.parametrize("raw", ["0", "-1", "169", "1e400", "abc", "nan", "inf"])
    def test_invalid_hours_returns_400(self, api, raw):
        status, _, body = _request(api["base"], f"/api/stats/energy?hours={raw}")

        assert status == 400
        assert json.loads(body) == {
            "status": "error",
            "message": "Invalid 'hours' parameter: must be between 0 and 168",
        }

    @pytest.mark.parametrize("raw", ["0", "-5", "10001", "1e400", "abc", "nan"])
    def test_invalid_watts_returns_400(self, api, raw):
        status, _, body = _request(api["base"], f"/api/stats/energy?watts={raw}")

        assert status == 400
        assert json.loads(body) == {
            "status": "error",
            "message": "Invalid 'watts' parameter: must be between 0 and 10000",
        }

    def test_invalid_hours_prevents_computation(self, api):
        status, _, _ = _request(api["base"], "/api/stats/energy?hours=-3")
        assert status == 400
        # The store must never have been consulted with invalid parameters.
        assert api["log_store"].get_logs() == []

    def test_db_backed_log_store_serves_the_endpoint(self, db, api):
        now = time.time()
        db.insert_event(_entry(action="ON", ts=now - 600))
        api["log_store"].event_db = db  # switch the handler onto the DB path

        status, _, body = _request(api["base"], "/api/stats/energy")

        assert status == 200
        data = json.loads(body)
        assert data["hasData"] is True
        assert 600.0 <= data["onSeconds"] <= 630.0
        assert data["lightState"] == "ON"
