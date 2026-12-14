"""Unit tests for server/services/log_store.py (LogStore)."""

import queue
import threading

import pytest

from services.log_store import LogStore


def _entry(device="LIGHT", dev_id=1, action="ON", value=None):
    return {
        "time": "12:00:00",
        "topic": "smarthome/logs",
        "device": device,
        "id": dev_id,
        "action": action,
        "success": True,
        "data": value if value is not None else {},
        "raw": f"{device}/{action}",
    }


class TestHistoryEviction:
    def test_default_max_history_is_300(self):
        store = LogStore()
        assert store.max_history == 300

    def test_history_evicts_oldest_at_300(self):
        store = LogStore()  # default MAX_LOG_HISTORY = 300
        for i in range(305):
            store.add_log(_entry(dev_id=i))

        logs = store.get_logs()
        assert len(logs) == 300
        # Oldest 5 entries (id 0..4) evicted, newest first ordering.
        assert logs[0]["id"] == 304
        assert logs[-1]["id"] == 5
        assert all(entry["id"] >= 5 for entry in logs)

    def test_custom_max_history(self):
        store = LogStore(max_history=5)
        for i in range(7):
            store.add_log(_entry(dev_id=i))
        logs = store.get_logs()
        assert len(logs) == 5
        assert [entry["id"] for entry in logs] == [6, 5, 4, 3, 2]


class TestGetLogs:
    def test_get_logs_newest_first(self):
        store = LogStore()
        for i in range(3):
            store.add_log(_entry(dev_id=i))
        assert [entry["id"] for entry in store.get_logs()] == [2, 1, 0]

    def test_get_logs_device_filter(self):
        store = LogStore()
        store.add_log(_entry(device="LIGHT", dev_id=1))
        store.add_log(_entry(device="DOOR", dev_id=2))
        store.add_log(_entry(device="LIGHT", dev_id=3))

        light_logs = store.get_logs(device="LIGHT")
        assert len(light_logs) == 2
        assert all(entry["device"] == "LIGHT" for entry in light_logs)

        door_logs = store.get_logs(device="DOOR")
        assert len(door_logs) == 1
        assert door_logs[0]["id"] == 2

    def test_get_logs_device_all_returns_everything(self):
        store = LogStore()
        store.add_log(_entry(device="LIGHT"))
        store.add_log(_entry(device="DOOR"))
        assert len(store.get_logs(device="ALL")) == 2

    def test_get_logs_limit(self):
        store = LogStore()
        for i in range(10):
            store.add_log(_entry(dev_id=i))
        logs = store.get_logs(limit=5)
        assert len(logs) == 5
        # Limit keeps the most recent entries.
        assert [entry["id"] for entry in logs] == [9, 8, 7, 6, 5]

    def test_get_logs_device_and_limit_combined(self):
        store = LogStore()
        for i in range(6):
            store.add_log(_entry(device="LIGHT", dev_id=i))
        for i in range(3):
            store.add_log(_entry(device="DOOR", dev_id=i))

        logs = store.get_logs(device="LIGHT", limit=2)
        assert [entry["id"] for entry in logs] == [5, 4]

    def test_get_logs_returns_copy(self):
        store = LogStore()
        store.add_log(_entry())
        logs = store.get_logs()
        logs.clear()
        assert len(store.get_logs()) == 1


class TestInMemoryPaginationGuards:
    """Negative pagination bounds must not wrap around Python slicing."""

    @staticmethod
    def _ts_entry(dev_id, ts):
        entry = _entry(dev_id=dev_id)
        entry["ts"] = ts
        return entry

    def test_negative_offset_does_not_wrap(self):
        """offset=-1 must skip nothing, not return only the newest row."""
        store = LogStore(max_history=10)
        for i in range(4):
            store.add_log(self._ts_entry(i, 1000.0 + i))
        assert [e["id"] for e in store.get_logs(offset=-1)] == [3, 2, 1, 0]
        assert [e["id"] for e in store.get_logs(offset=-3, limit=2)] == [3, 2]

    def test_negative_limit_does_not_trim_newest(self):
        """limit=-1 means 'no limit' (SQLite-path semantics), not 'drop the newest row'."""
        store = LogStore(max_history=10)
        for i in range(4):
            store.add_log(self._ts_entry(i, 1000.0 + i))
        assert [e["id"] for e in store.get_logs(limit=-1)] == [3, 2, 1, 0]

    def test_get_logs_tolerates_non_dict_entries(self):
        """Non-dict history entries must degrade cleanly instead of raising."""
        store = LogStore(max_history=10)
        store.add_log("garbage")  # non-dict entry lands in _history
        store.add_log(self._ts_entry(1, 1000.0))

        assert len(store.get_logs()) == 2
        assert [e["id"] for e in store.get_logs(device="LIGHT")] == [1]
        assert [e["id"] for e in store.get_logs(since=999.0)] == [1]
        assert [e["id"] for e in store.get_logs(limit=1)] == [1]


class TestClear:
    def test_clear_empties_history(self):
        store = LogStore()
        for i in range(10):
            store.add_log(_entry(dev_id=i))
        store.clear()
        assert store.get_logs() == []

    def test_clear_then_add(self):
        store = LogStore()
        store.add_log(_entry())
        store.clear()
        store.add_log(_entry(dev_id=42))
        logs = store.get_logs()
        assert len(logs) == 1 and logs[0]["id"] == 42


class TestSubscribers:
    def test_subscriber_receives_entries(self):
        store = LogStore()
        q = store.subscribe()
        entry = _entry(dev_id=7)
        store.add_log(entry)
        assert q.get(timeout=1) == entry

    def test_multiple_subscribers_each_receive_copy(self):
        store = LogStore()
        q1 = store.subscribe()
        q2 = store.subscribe()
        store.add_log(_entry(dev_id=1))
        assert q1.get(timeout=1)["id"] == 1
        assert q2.get(timeout=1)["id"] == 1

    def test_unsubscribe_stops_delivery(self):
        store = LogStore()
        q = store.subscribe()
        store.unsubscribe(q)
        store.add_log(_entry())
        with pytest.raises(queue.Empty):
            q.get(timeout=0.1)

    def test_unsubscribe_unknown_queue_is_noop(self):
        store = LogStore()
        q = queue.Queue(maxsize=10)
        store.unsubscribe(q)  # must not raise

    def test_queue_overflow_drops_oldest_without_stalling(self):
        """Queue overflow must drop the oldest queued item, not stall or detach."""
        store = LogStore()
        q = store.subscribe()  # maxsize=100
        # Push far more entries than the queue can hold.
        for i in range(150):
            store.add_log(_entry(dev_id=i))

        assert store._subscribers == [q]  # subscriber still attached
        assert q.qsize() == 100  # queue full, oldest dropped

        # Newest entry must be present; add_log must not have blocked.
        assert q.get_nowait()["id"] == 50
        assert q.get_nowait()["id"] == 51

    def test_overflow_with_active_consumer_does_not_stall(self):
        """With a slow consumer, overflow drops oldest but newest entries still flow."""
        store = LogStore()
        q = store.subscribe()
        received = []

        def consumer():
            while True:
                try:
                    received.append(q.get(timeout=0.2))
                except queue.Empty:
                    return

        t = threading.Thread(target=consumer, daemon=True)
        t.start()
        for i in range(250):
            store.add_log(_entry(dev_id=i))
        t.join(timeout=5)
        assert not t.is_alive()  # consumer never stalled

        # Consumer drained the queue: exactly the newest 100 entries survive
        # (oldest dropped on overflow), newest item intact, subscriber attached.
        assert [entry["id"] for entry in received] == list(range(150, 250))
        assert store._subscribers == [q]

    def test_listener_callback_invoked_and_removable(self):
        store = LogStore()
        seen = []
        cb = lambda entry: seen.append(entry)  # noqa: E731
        store.add_listener(cb)
        store.add_log(_entry(dev_id=1))
        store.add_log(_entry(dev_id=2))
        assert [entry["id"] for entry in seen] == [1, 2]

        store.remove_listener(cb)
        store.add_log(_entry(dev_id=3))
        assert len(seen) == 2

    def test_listener_error_does_not_break_store(self):
        store = LogStore()

        def bad_cb(_entry):
            raise RuntimeError("boom")

        store.add_listener(bad_cb)
        store.add_log(_entry())  # must not raise
        assert len(store.get_logs()) == 1
        store.remove_listener(bad_cb)

    def test_concurrent_add_log_is_thread_safe(self):
        store = LogStore(max_history=300)

        def producer(offset):
            for i in range(100):
                store.add_log(_entry(dev_id=offset + i))

        threads = [threading.Thread(target=producer, args=(o,)) for o in range(0, 400, 100)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5)

        logs = store.get_logs()
        assert len(logs) == 300  # capped, never corrupted
        ids = [entry["id"] for entry in logs]
        assert len(set(ids)) == 300  # no duplicates / lost-lock corruption
