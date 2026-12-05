import json
import queue
import threading
import time
from typing import List, Dict, Optional, Callable

from services.event_db import EventDatabase

def _entry_ts(entry: Dict) -> Optional[float]:
    """Returns the entry's numeric `ts` (epoch seconds) or None if absent."""
    if not isinstance(entry, dict):
        return None
    ts = entry.get("ts")
    if isinstance(ts, (int, float)) and not isinstance(ts, bool):
        return float(ts)
    return None


def _entry_success(entry: Dict) -> bool:
    """True unless the entry explicitly reports a failed action (`success=False`).

    Mirrors the SQLite predicate `(success IS NULL OR success = 1)`: unknown
    success counts as a real transition, explicit failure does not.
    """
    success = entry.get("success")
    return success is None or bool(success)


def _compute_light_energy_in_memory(
    entries: List[Dict],
    now_ts: Optional[float],
    window_hours: float,
    power_watts: float,
    device_id: Optional[int],
) -> Dict:
    """Integrates LIGHT ON/OFF intervals over in-memory history.

    Mirrors `EventDatabase.compute_light_energy_stats` byte-for-byte so unit
    tests and non-DB deployments get identical energy stats.
    """
    from services.event_db import _validate_positive_float

    window_hours_f = _validate_positive_float(window_hours, "window_hours")
    power_watts_f = _validate_positive_float(power_watts, "power_watts")
    end_ts = (
        _validate_positive_float(now_ts, "now_ts") if now_ts is not None else time.time()
    )

    window_seconds = window_hours_f * 3600.0
    window_start = end_ts - window_seconds

    transitions: List[tuple] = []
    has_data = False
    prior_action: Optional[str] = None
    prior_ts: Optional[float] = None
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        if entry.get("device") != "LIGHT":
            continue
        if device_id is not None and entry.get("id") != device_id:
            continue
        action = entry.get("action")
        if action not in ("ON", "OFF"):
            continue
        if not _entry_success(entry):
            continue
        has_data = True
        ts = _entry_ts(entry)
        if ts is None:
            continue
        if ts < window_start:
            # Track the latest transition before the window (entries are
            # stored oldest->newest, so the last hit wins).
            if prior_ts is None or ts >= prior_ts:
                prior_action = action
                prior_ts = ts
        elif ts <= end_ts:
            transitions.append((ts, action))

    transitions.sort(key=lambda item: (item[0],))

    is_on = prior_action == "ON"
    cursor = window_start
    on_seconds = 0.0
    for ts, action in transitions:
        if is_on:
            on_seconds += max(0.0, ts - cursor)
        is_on = action == "ON"
        cursor = ts
    if is_on:
        on_seconds += max(0.0, end_ts - cursor)

    on_seconds = min(window_seconds, max(0.0, on_seconds))
    duty_cycle_percent = round((on_seconds / window_seconds) * 100.0, 2)
    estimated_wh = round((on_seconds / 3600.0) * power_watts_f, 3)
    light_state = ("ON" if is_on else "OFF") if has_data else "UNKNOWN"

    return {
        "windowHours": round(window_hours_f, 2),
        "onSeconds": round(on_seconds, 2),
        "windowSeconds": round(window_seconds, 2),
        "dutyCyclePercent": duty_cycle_percent,
        "estimatedWh": estimated_wh,
        "powerWatts": power_watts_f,
        "lightState": light_state,
        "sampleCount": len(transitions),
        "hasData": has_data,
    }


class LogStore:
    """Thread-safe in-memory store for MQTT telemetry and SSE subscriber manager.

    Optionally backed by an `EventDatabase`: when one is injected, every log
    is persisted to SQLite and reads serve the full persistent history (not
    just the bounded in-memory window), with startup preload of the most
    recent `max_history` entries.
    """

    def __init__(self, max_history: int = 300, event_db: Optional[EventDatabase] = None):
        self.max_history = max_history
        self.event_db = event_db
        self._history: List[Dict] = []
        self._lock = threading.Lock()
        self._subscribers: List[queue.Queue] = []
        self._subs_lock = threading.Lock()
        self._listeners: List[Callable[[Dict], None]] = []
        self._listeners_lock = threading.Lock()

        if self.event_db is not None:
            self._preload_history()

    def _preload_history(self) -> None:
        """Loads up to `max_history` most recent persisted logs into `_history`.

        `query_events` returns newest->oldest; `_history` is stored
        oldest->newest to match in-memory insertion order. A non-positive
        `max_history` skips the preload entirely (querying with limit <= 0
        would load every row); later reads still serve the DB-backed path.
        """
        if self.max_history <= 0:
            return
        try:
            recent = self.event_db.query_events(limit=self.max_history)
        except Exception as e:
            print(f"Event history preload failed: {e}")
            return
        recent.reverse()
        with self._lock:
            self._history = recent

    def add_log(self, entry: Dict) -> None:
        """Adds a log entry, persists it, notifies all SSE subscribers and internal listeners."""
        if self.event_db is not None:
            try:
                # Persists the event and returns it normalized with a resolved `ts`.
                entry = self.event_db.insert_event(entry)
            except Exception as e:
                # Persistence must never break live logging / rules / SSE.
                print(f"Event DB insert failed: {e}")
                entry = dict(entry) if isinstance(entry, dict) else entry
                if isinstance(entry, dict) and _entry_ts(entry) is None:
                    entry["ts"] = time.time()

        with self._lock:
            self._history.append(entry)
            if len(self._history) > self.max_history:
                self._history.pop(0)

        # Notify active SSE subscribers (drop oldest queued item on overflow)
        with self._subs_lock:
            for q in self._subscribers:
                try:
                    q.put_nowait(entry)
                except queue.Full:
                    try:
                        q.get_nowait()
                    except queue.Empty:
                        pass
                    try:
                        q.put_nowait(entry)
                    except queue.Full:
                        pass

        # Notify internal listeners (e.g. RuleEngine)
        with self._listeners_lock:
            listeners = list(self._listeners)
        for listener in listeners:
            try:
                listener(entry)
            except Exception as e:
                print(f"Log listener error: {e}")

    def add_listener(self, callback: Callable[[Dict], None]) -> None:
        """Registers a callback invoked for every new log entry."""
        with self._listeners_lock:
            self._listeners.append(callback)

    def remove_listener(self, callback: Callable[[Dict], None]) -> None:
        """Unregisters a previously added callback."""
        with self._listeners_lock:
            if callback in self._listeners:
                self._listeners.remove(callback)

    def get_logs(
        self,
        device: Optional[str] = None,
        limit: Optional[int] = None,
        offset: int = 0,
        since: Optional[float] = None,
    ) -> List[Dict]:
        """Returns recent logs in reverse chronological order (newest first).

        With an `EventDatabase` injected, serves the full persistent history
        from SQLite; otherwise filters/paginates the in-memory `_history`
        (device / since / offset / limit) so behavior is consistent either
        way. If the persistent query fails, degrades to the in-memory
        window so reads never raise.
        """
        if self.event_db is not None:
            try:
                return self.event_db.query_events(
                    device=device, limit=limit, offset=offset, since=since
                )
            except Exception as e:
                # Degrade to the in-memory window rather than failing the
                # request when the persistent store is unavailable.
                print(f"Event DB query failed: {e}")

        with self._lock:
            logs = list(self._history)

        if device and device != "ALL":
            logs = [
                entry for entry in logs
                if isinstance(entry, dict) and entry.get("device") == device
            ]

        if since is not None:
            logs = [
                entry for entry in logs
                if _entry_ts(entry) is not None and _entry_ts(entry) >= since
            ]

        # Stable sort by ts (ascending) then reverse: newest first, equal ts
        # keeps newest-inserted first — same ordering as the SQLite path.
        logs.sort(key=lambda entry: _entry_ts(entry) if _entry_ts(entry) is not None else 0.0)
        logs.reverse()

        # Negative bounds would wrap around Python slicing (e.g. logs[-1:]
        # returns the newest row instead of skipping); clamp to 0 so the
        # in-memory path matches the SQLite path's pagination semantics.
        if offset < 0:
            offset = 0
        if limit is not None and limit < 0:
            limit = 0

        if offset:
            logs = logs[offset:]
        if limit:
            logs = logs[:limit]
        return logs

    def clear(self) -> None:
        """Clears all stored history (in-memory and persisted)."""
        with self._lock:
            self._history.clear()
            if self.event_db is not None:
                try:
                    self.event_db.clear()
                except Exception as e:
                    print(f"Event DB clear failed: {e}")

    def get_light_energy_stats(
        self,
        now_ts: Optional[float] = None,
        window_hours: float = 24.0,
        power_watts: float = 10.0,
        device_id: Optional[int] = None,
    ) -> Dict:
        """Returns LIGHT duty-cycle / estimated-Wh stats (Phase 4 - Task 5).

        Delegates to the persistent `EventDatabase` when one is injected; if
        the persistent store fails (e.g. the connection was closed), degrades
        cleanly to the same interval math over the in-memory `_history` so
        reads never raise. Without an `EventDatabase`, the in-memory path is
        the primary computation. Invalid parameters raise ValueError before
        any store access so callers can map them to HTTP 400.
        """
        if self.event_db is not None:
            try:
                return self.event_db.compute_light_energy_stats(
                    now_ts=now_ts,
                    window_hours=window_hours,
                    power_watts=power_watts,
                    device_id=device_id,
                )
            except ValueError:
                # Caller input errors must surface (HTTP 400), not fall back.
                raise
            except Exception as e:
                # Degrade to the in-memory window rather than failing the
                # request when the persistent store is unavailable.
                print(f"Event DB energy stats failed: {e}")

        with self._lock:
            history = list(self._history)
        return _compute_light_energy_in_memory(
            history, now_ts=now_ts, window_hours=window_hours,
            power_watts=power_watts, device_id=device_id,
        )

    def subscribe(self) -> queue.Queue:
        """Registers a new SSE client queue."""
        q = queue.Queue(maxsize=100)
        with self._subs_lock:
            self._subscribers.append(q)
        return q

    def unsubscribe(self, q: queue.Queue) -> None:
        """Unregisters an SSE client queue."""
        with self._subs_lock:
            if q in self._subscribers:
                self._subscribers.remove(q)
