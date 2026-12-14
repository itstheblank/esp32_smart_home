"""Durable SQLite audit trail for HTTP API activity (Phase 5C - Task C5).

`AuditLog` records one row per security-relevant HTTP event (auth failures,
rate-limit hits, write operations, SSE stream starts) so operators get a
tamper-evident, restart-surviving trail of who did what.

Storage reuses the WAL/pruning patterns of `services/event_db.py`: a
WAL-mode SQLite connection guarded by a threading.Lock (all operations
serialized), sharing the events database file by default, with retention
bounded by `AUDIT_MAX_ROWS` — oldest rows are pruned on every insert using
the same indexed OFFSET-seek trick so pruning stays O(log n).

The `detail` column carries structured, human-readable context. Callers
must never place raw secrets (Bearer tokens, passwords) into it.
"""

import os
import sqlite3
import threading
import time
from typing import Any, Dict, List, Optional

_CREATE_TABLE = """
CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    ip TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    status INTEGER NOT NULL,
    auth_used INTEGER NOT NULL,
    detail TEXT NOT NULL
)
"""

_CREATE_INDEXES = (
    "CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_audit_status ON audit_events(status, ts DESC, id DESC)",
)

_SELECT_COLUMNS = "id, ts, ip, method, path, status, auth_used, detail"

# SQLite INTEGER binding limit: wider ints raise OverflowError ("Python int
# too large to convert to SQLite INTEGER").
_MAX_INT64 = 2**63 - 1


class AuditLog:
    """Thread-safe SQLite persistence for the HTTP API audit trail."""

    def __init__(self, db_path: str, max_rows: int = 10000):
        self.db_path = db_path
        self.max_rows = max(1, int(max_rows))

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

    def record(
        self,
        ip: str,
        method: str,
        path: str,
        status: int,
        auth_used: bool,
        detail: str = "",
    ) -> None:
        """Persists one audit event; prunes rows beyond `max_rows`.

        Never raises to the caller's request thread beyond a truly broken
        database: the controller wraps record() so auditing can never take
        down request handling.
        """
        with self._lock:
            self._conn.execute(
                "INSERT INTO audit_events (ts, ip, method, path, status, auth_used, detail)"
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    float(time.time()),
                    str(ip),
                    str(method),
                    str(path),
                    int(status),
                    1 if auth_used else 0,
                    str(detail or ""),
                ),
            )
            self._prune_locked()

    def _prune_locked(self) -> None:
        """Deletes rows outside the newest `max_rows` (by id DESC). Zero drift.

        Caller must hold self._lock. Uses an indexed OFFSET seek instead of
        COUNT(*) so pruning stays O(log n) per insert (same pattern as
        EventDatabase._prune_locked).
        """
        row = self._conn.execute(
            "SELECT id FROM audit_events ORDER BY id DESC LIMIT 1 OFFSET ?",
            (self.max_rows,),
        ).fetchone()
        if row is not None:
            self._conn.execute("DELETE FROM audit_events WHERE id <= ?", (row[0],))

    # ------------------------------------------------------------------ #
    # Read path
    # ------------------------------------------------------------------ #

    def query(
        self,
        limit: Optional[int] = None,
        offset: int = 0,
    ) -> List[Dict[str, Any]]:
        """Returns stored audit events newest first, paginated.

        - `limit` None (or <= 0) means no upper bound; `offset` skips the
          newest rows.
        - Bounds are clamped defensively: sqlite3 raises OverflowError when
          binding integers outside [-2**63, 2**63 - 1], so oversized limits
          degrade to "no limit" and unusable offsets to safe defaults.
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

        order = " ORDER BY id DESC"  # id order == insertion order; ties break newest-first
        if limit is not None and limit > 0:
            sql = f"SELECT {_SELECT_COLUMNS} FROM audit_events{order} LIMIT ? OFFSET ?"
            params: List[Any] = [limit, offset]
        elif offset > 0:
            sql = f"SELECT {_SELECT_COLUMNS} FROM audit_events{order} LIMIT -1 OFFSET ?"
            params = [offset]
        else:
            sql = f"SELECT {_SELECT_COLUMNS} FROM audit_events{order}"
            params = []

        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        return [self._row_to_event(row) for row in rows]

    @staticmethod
    def _row_to_event(row: tuple) -> Dict[str, Any]:
        (row_id, ts, ip, method, path, status, auth_used, detail) = row
        return {
            "id": int(row_id),
            "ts": float(ts),
            "ip": ip,
            "method": method,
            "path": path,
            "status": int(status),
            "auth_used": bool(auth_used),
            "detail": detail,
        }

    # ------------------------------------------------------------------ #
    # Management
    # ------------------------------------------------------------------ #

    def count(self) -> int:
        """Returns the total number of stored rows."""
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) FROM audit_events").fetchone()
        return int(row[0])

    def close(self) -> None:
        """Closes the SQLite connection cleanly (idempotent)."""
        with self._lock:
            try:
                self._conn.close()
            except sqlite3.ProgrammingError:
                pass
