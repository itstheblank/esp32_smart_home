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
