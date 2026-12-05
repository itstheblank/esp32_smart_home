"""Persistent SQLite-backed event history for MQTT telemetry.

`EventDatabase` stores every log entry in a WAL-mode SQLite database so the
dashboard can page through the *full* history (not just the in-memory
`LogStore` window) and history survives server restarts.

Concurrency: the ThreadingHTTPServer request threads and the Paho MQTT
callback thread all funnel through one `check_same_thread=False` connection
guarded by a `threading.Lock` (every operation is serialized), so concurrent
`insert_event` / `query_events` calls can never hit
`sqlite3.OperationalError: database is locked`.
"""

import json
import math
import os
import sqlite3
import threading
import time
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

_INVALID_SINCE = ValueError(
    "Invalid 'since' parameter: expected ISO-8601 timestamp or Unix epoch seconds"
)

_CREATE_TABLE = """
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    time_str TEXT NOT NULL,
    topic TEXT NOT NULL,
    device TEXT NOT NULL,
    device_id_json TEXT NOT NULL,
    action TEXT NOT NULL,
    success INTEGER,
    data_json TEXT NOT NULL,
    raw TEXT NOT NULL
)
"""

_CREATE_INDEXES = (
    "CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_events_device_ts ON events(device, ts DESC, id DESC)",
)

_SELECT_COLUMNS = "id, ts, time_str, topic, device, device_id_json, action, success, data_json, raw"

# SQLite INTEGER binding limit: wider ints raise OverflowError ("Python int
# too large to convert to SQLite INTEGER").
_MAX_INT64 = 2**63 - 1


def _coerce_text(value: Any) -> str:
    """Coerces an optional entry field to a non-null TEXT value."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return str(value)


def _json_safe(value: Any) -> Any:
    """Returns a copy of `value` with non-finite floats replaced by None.

    NaN/Infinity are not valid JSON (RFC 8259) and would poison strict
    consumers (browsers, jq, SQLite json1); null keeps the rest of the
    payload intact.
    """
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    return value


def _dump_json(value: Any, fallback: Any) -> str:
    """Serializes `value` to strict JSON, degrading cleanly instead of
    writing non-standard NaN/Infinity tokens or unparseable data.

    Non-finite floats are sanitized to null; non-serializable objects fall
    back to `fallback` (always a JSON-native value such as "" or {}).
    """
    try:
        return json.dumps(value, allow_nan=False)
    except (TypeError, ValueError):
        pass
    try:
        return json.dumps(_json_safe(value), allow_nan=False)
    except (TypeError, ValueError):
        return json.dumps(fallback, allow_nan=False)


def _load_json(text: str, fallback: Any) -> Any:
    """Deserializes a JSON TEXT column, falling back cleanly on corrupt data."""
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return fallback


def _validate_positive_float(value: Any, name: str) -> float:
    """Coerces `value` to a finite positive float; raises ValueError otherwise.

    Rejects bools (bool is an int subclass), non-numbers, NaN/Infinity and
    non-positive magnitudes so energy math can never divide by zero or emit
    non-finite JSON.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"Invalid '{name}' parameter: must be a positive finite number")
    as_float = float(value)
    if not math.isfinite(as_float) or as_float <= 0.0:
        raise ValueError(f"Invalid '{name}' parameter: must be a positive finite number")
    return as_float


def parse_since(value: Any) -> float:
    """Parses a `since` filter value into Unix epoch seconds.

    Accepts int/float epoch seconds or a numeric string (must be finite and
    >= 0), or an ISO-8601 datetime string via `datetime.fromisoformat`
    (a trailing 'Z' is treated as UTC; offset-aware values are honored and
    naive values are interpreted as local time, consistently).

    Raises ValueError on invalid input.
    """
    if isinstance(value, bool):
        raise _INVALID_SINCE
    if isinstance(value, (int, float)):
        ts = float(value)
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            raise _INVALID_SINCE
        try:
            ts = float(text)
        except ValueError:
            iso = text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text
            try:
                ts = datetime.fromisoformat(iso).timestamp()
            except ValueError:
                raise _INVALID_SINCE from None
    else:
        raise _INVALID_SINCE

    if not math.isfinite(ts) or ts < 0:
        raise _INVALID_SINCE
    return ts


class EventDatabase:
    """Thread-safe SQLite persistence for MQTT event history."""

    def __init__(self, db_path: str, max_events: int = 10000):
        self.db_path = db_path
        self.max_events = max(1, int(max_events))

        # Ensure the parent directory exists (e.g. server/data/ on fresh installs).
        parent_dir = os.path.dirname(os.path.abspath(db_path))
        os.makedirs(parent_dir, exist_ok=True)

        self._lock = threading.Lock()
        # Single shared connection; all use is serialized through self._lock.
        self._conn = sqlite3.connect(db_path, check_same_thread=False, isolation_level=None)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.execute("PRAGMA busy_timeout=5000")
        self._conn.execute(_CREATE_TABLE)
        for statement in _CREATE_INDEXES:
            self._conn.execute(statement)

    # ------------------------------------------------------------------ #
    # Write path
    # ------------------------------------------------------------------ #

    def insert_event(self, entry: Dict) -> Dict:
        """Normalizes and persists one event; returns the normalized entry.

        The returned dict carries the resolved `ts` (Unix epoch seconds) plus
        the full MqttService log shape, ready for in-memory history, SSE
        subscribers and listeners. Oldest rows are pruned whenever the table
        grows past `max_events`.
        """
        if not isinstance(entry, dict):
            raise TypeError("entry must be a dict")

        ts = self._resolve_ts(entry)
        time_str = _coerce_text(entry.get("time", ""))
        topic = _coerce_text(entry.get("topic", ""))
        device = _coerce_text(entry.get("device", ""))
        action = _coerce_text(entry.get("action", ""))
        raw = _coerce_text(entry.get("raw", ""))

        # Preserve the original JSON type of the device id (int 1 vs str "").
        device_id_json = _dump_json(entry.get("id", ""), "")

        success = entry.get("success")
        if success is None:
            success_val = None  # NULL in the DB, None after round-trip
        elif success is True:
            success_val = 1
        elif success is False:
            success_val = 0
        else:
            success_val = 1 if success else 0

        data = entry.get("data", {})
        if data is None:
            data = {}
        data_json = _dump_json(data, {})

        normalized = {
            "time": time_str,
            "ts": ts,
            "topic": topic,
            "device": device,
            "id": json.loads(device_id_json),
            "action": action,
            "success": None if success_val is None else bool(success_val),
            "data": json.loads(data_json),
            "raw": raw,
        }

        with self._lock:
            self._conn.execute(
                "INSERT INTO events"
                " (ts, time_str, topic, device, device_id_json, action, success, data_json, raw)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (ts, time_str, topic, device, device_id_json, action, success_val, data_json, raw),
            )
            self._prune_locked()

        return normalized

    @staticmethod
    def _resolve_ts(entry: Dict) -> float:
        """Resolves the event timestamp: numeric `ts`, else ISO `timestamp`, else now."""
        ts = entry.get("ts")
        if isinstance(ts, (int, float)) and not isinstance(ts, bool):
            ts = float(ts)
            if math.isfinite(ts):
                return ts

        timestamp = entry.get("timestamp")
        if isinstance(timestamp, str) and timestamp.strip():
            try:
                return parse_since(timestamp)
            except ValueError:
                pass

        return time.time()

    def _prune_locked(self) -> None:
        """Deletes rows outside the newest `max_events` (by id DESC). Zero drift.

        Caller must hold self._lock. Uses an indexed OFFSET seek instead of
        COUNT(*) so pruning stays O(log n) per insert.
        """
        row = self._conn.execute(
            "SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?",
            (self.max_events,),
        ).fetchone()
        if row is not None:
            self._conn.execute("DELETE FROM events WHERE id <= ?", (row[0],))

    # ------------------------------------------------------------------ #
    # Read path
    # ------------------------------------------------------------------ #

    def query_events(
        self,
        device: Optional[str] = None,
        limit: Optional[int] = None,
        offset: int = 0,
        since: Optional[float] = None,
    ) -> List[Dict]:
        """Returns stored events newest first as MqttService-shaped log dicts.

        - `device` filter is ignored when None or "ALL".
        - `since` (epoch seconds) keeps rows with `ts >= since`.
        - `limit` None (or <= 0) means no upper limit; `offset` skips the
          newest rows (`LIMIT -1 OFFSET ?` when only offset is given).
        - Ordered by `ts DESC, id DESC` so out-of-order timestamps still read
          chronologically and equal timestamps break ties newest-first.

        Bounds are clamped defensively: sqlite3 raises OverflowError when
        binding integers outside [-2**63, 2**63 - 1], so oversized limits
        degrade to "no limit", oversized offsets to the largest bindable
        value (which still skips past every row), and unusable values to
        safe defaults.
        """
        if limit is not None:
            try:
                limit = int(limit)
            except (TypeError, ValueError, OverflowError):
                limit = None
            else:
                if limit > _MAX_INT64:
                    limit = None

        try:
            offset = int(offset)
        except (TypeError, ValueError, OverflowError):
            offset = 0
        if offset < 0:
            offset = 0
        elif offset > _MAX_INT64:
            offset = _MAX_INT64

        clauses: List[str] = []
        params: List[Any] = []
        if device and device != "ALL":
            clauses.append("device = ?")
            params.append(device)
        if since is not None:
            clauses.append("ts >= ?")
            params.append(float(since))
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        order = " ORDER BY ts DESC, id DESC"

        if limit is not None and limit > 0:
            sql = f"SELECT {_SELECT_COLUMNS} FROM events{where}{order} LIMIT ? OFFSET ?"
            params.extend([limit, offset])
        elif offset > 0:
            sql = f"SELECT {_SELECT_COLUMNS} FROM events{where}{order} LIMIT -1 OFFSET ?"
            params.append(offset)
        else:
            sql = f"SELECT {_SELECT_COLUMNS} FROM events{where}{order}"

        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        return [self._row_to_event(row) for row in rows]

    @staticmethod
    def _row_to_event(row: Tuple) -> Dict:
        (_, ts, time_str, topic, device, device_id_json, action, success, data_json, raw) = row
        return {
            "time": time_str,
            "ts": ts,
            "topic": topic,
            "device": device,
            "id": _load_json(device_id_json, ""),
            "action": action,
            "success": None if success is None else bool(success),
            "data": _load_json(data_json, {}),
            "raw": raw,
        }

    # ------------------------------------------------------------------ #
    # Energy telemetry (Phase 4 - Task 5)
    # ------------------------------------------------------------------ #

    def compute_light_energy_stats(
        self,
        now_ts: Optional[float] = None,
        window_hours: float = 24.0,
        power_watts: float = 10.0,
        device_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Integrates LIGHT ON/OFF log intervals into duty-cycle / energy stats.

        The light state is reconstructed from the persisted event log: the
        latest successful ON/OFF transition *before* `window_start` seeds the
        initial state (so a light switched on yesterday still accumulates
        energy today), then every in-window transition switches the state at
        its timestamp. Returns camelCase keys matching the mobile
        `EnergyStats` interface served by `GET /api/stats/energy`.

        Raises ValueError for non-positive or non-finite `window_hours` /
        `power_watts` so bad caller input never produces silent zero stats.
        """
        window_hours_f = _validate_positive_float(window_hours, "window_hours")
        power_watts_f = _validate_positive_float(power_watts, "power_watts")
        if now_ts is not None:
            end_ts = _validate_positive_float(now_ts, "now_ts")
        else:
            end_ts = time.time()

        window_seconds = window_hours_f * 3600.0
        window_start = end_ts - window_seconds

        device_clause = ""
        params_common: List[Any] = []
        if device_id is not None:
            # `device_id_json` stores the JSON-encoded id (int 1 vs str "");
            # filtering by its serialized form only when explicitly requested
            # keeps the aggregate across all instances the default behavior.
            device_clause = " AND device_id_json = ?"
            params_common.append(_dump_json(device_id, ""))

        with self._lock:
            prior_row = self._conn.execute(
                "SELECT action FROM events"
                " WHERE device = 'LIGHT' AND action IN ('ON', 'OFF')"
                " AND (success IS NULL OR success = 1) AND ts < ?"
                f"{device_clause}"
                " ORDER BY ts DESC, id DESC LIMIT 1",
                [window_start, *params_common],
            ).fetchone()

            window_rows = self._conn.execute(
                "SELECT ts, action FROM events"
                " WHERE device = 'LIGHT' AND action IN ('ON', 'OFF')"
                " AND (success IS NULL OR success = 1)"
                " AND ts >= ? AND ts <= ?"
                f"{device_clause}"
                " ORDER BY ts ASC, id ASC",
                [window_start, end_ts, *params_common],
            ).fetchall()

            has_data_row = self._conn.execute(
                "SELECT 1 FROM events"
                " WHERE device = 'LIGHT' AND action IN ('ON', 'OFF')"
                " AND (success IS NULL OR success = 1)"
                f"{device_clause}"
                " LIMIT 1",
                params_common,
            ).fetchone()

        # Seed with the prior state so a light already ON before the window
        # keeps accumulating energy from window_start.
        is_on = bool(prior_row is not None and prior_row[0] == "ON")
        cursor = window_start
        on_seconds = 0.0
        for row_ts, action in window_rows:
            ts = float(row_ts)
            if is_on:
                on_seconds += max(0.0, ts - cursor)
            is_on = action == "ON"
            cursor = ts
        if is_on:
            # Still ON at the end of the window: integrate up to end_ts.
            on_seconds += max(0.0, end_ts - cursor)

        # Out-of-order / future timestamps can never produce negative or
        # oversized totals.
        on_seconds = min(window_seconds, max(0.0, on_seconds))
        duty_cycle_percent = round((on_seconds / window_seconds) * 100.0, 2)
        estimated_wh = round((on_seconds / 3600.0) * power_watts_f, 3)
        has_data = has_data_row is not None
        light_state = ("ON" if is_on else "OFF") if has_data else "UNKNOWN"

        return {
            "windowHours": round(window_hours_f, 2),
            "onSeconds": round(on_seconds, 2),
            "windowSeconds": round(window_seconds, 2),
            "dutyCyclePercent": duty_cycle_percent,
            "estimatedWh": estimated_wh,
            "powerWatts": power_watts_f,
            "lightState": light_state,
            "sampleCount": len(window_rows),
            "hasData": has_data,
        }

    # ------------------------------------------------------------------ #
    # Management
    # ------------------------------------------------------------------ #

    def clear(self) -> None:
        """Deletes all rows from the events table."""
        with self._lock:
            self._conn.execute("DELETE FROM events")

    def count(self) -> int:
        """Returns the total number of stored rows."""
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) FROM events").fetchone()
        return int(row[0])

    def close(self) -> None:
        """Closes the SQLite connection cleanly (idempotent)."""
        with self._lock:
            self._conn.close()
