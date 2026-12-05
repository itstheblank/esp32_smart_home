"""Unit tests for server/services/rule_engine.py (RuleEngine)."""

import json
import threading
import time
import urllib.request
from unittest.mock import MagicMock

import pytest

from services.log_store import LogStore
from services.rule_engine import RuleEngine


@pytest.fixture
def log_store():
    store = LogStore()
    yield store
    store.clear()


@pytest.fixture
def mock_mqtt():
    mqtt = MagicMock()
    mqtt.send_command = MagicMock(return_value=True)
    return mqtt


@pytest.fixture
def engine(tmp_path, mock_mqtt, log_store):
    """RuleEngine bound to a tmp_path rules.json so tracked data/rules.json is never dirtied."""
    eng = RuleEngine(
        mqtt_service=mock_mqtt,
        log_store=log_store,
        rules_file=str(tmp_path / "rules.json"),
        max_events=100,
    )
    yield eng
    # Clean shutdown: cancel any tracked durationSec timers so no thread leaks.
    with eng._lock:
        timers = list(eng._timers.values())
    for timer in timers:
        timer.cancel()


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


def _command_action(device="LIGHT", action="OFF", **extra):
    action_spec = {"type": "command", "device": device, "id": 1, "action": action}
    action_spec.update(extra)
    return action_spec


# ---------------------------------------------------------------------------
# CRUD lifecycle + atomic persistence
# ---------------------------------------------------------------------------

class TestCrudAndPersistence:
    def test_create_and_list_rule(self, engine):
        rule = engine.create_rule({
            "name": "Light on",
            "match": {"device": "LIGHT", "id": 1},
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "light on"}],
        })
        assert rule["id"]
        assert rule["enabled"] is True
        assert rule["triggerCount"] == 0
        assert rule["lastTriggered"] is None
        assert len(engine.list_rules()) == 1

    def test_persistence_across_reload(self, engine, tmp_path):
        rule = engine.create_rule({
            "name": "Persisted",
            "match": {"device": "LIGHT"},
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "hi"}],
        })
        rules_file = tmp_path / "rules.json"

        # File exists and is valid JSON (atomic write completed via os.replace).
        data = json.loads(rules_file.read_text(encoding="utf-8"))
        assert len(data) == 1
        assert data[0]["name"] == "Persisted"
        # No stray temp files left behind next to the rules file.
        siblings = [p.name for p in rules_file.parent.iterdir() if p.name != "rules.json"]
        assert siblings == []

        # A new engine instance reloads the persisted rules.
        eng2 = RuleEngine(engine.mqtt_service, engine.log_store, str(rules_file))
        try:
            loaded = eng2.list_rules()
            assert len(loaded) == 1
            assert loaded[0]["id"] == rule["id"]
            assert loaded[0]["name"] == "Persisted"
        finally:
            with eng2._lock:
                for t in list(eng2._timers.values()):
                    t.cancel()

    def test_update_rule(self, engine):
        rule = engine.create_rule({"name": "Old", "actions": [{"type": "notify", "message": "a"}]})
        updated = engine.update_rule(rule["id"], {
            "name": "New",
            "actions": [{"type": "notify", "message": "b"}],
        })
        assert updated["name"] == "New"
        assert updated["id"] == rule["id"]
        assert engine.list_rules()[0]["name"] == "New"

    def test_update_unknown_rule_returns_none(self, engine):
        assert engine.update_rule("nope", {"name": "x", "actions": [{"type": "notify", "message": "m"}]}) is None

    def test_delete_rule(self, engine):
        rule = engine.create_rule({"name": "Temp", "actions": [{"type": "notify", "message": "m"}]})
        assert engine.delete_rule(rule["id"]) is True
        assert engine.list_rules() == []
        assert engine.delete_rule(rule["id"]) is False

    def test_set_enabled(self, engine):
        rule = engine.create_rule({"name": "Toggle", "actions": [{"type": "notify", "message": "m"}]})
        assert engine.set_enabled(rule["id"], False)["enabled"] is False
        assert engine.set_enabled(rule["id"], True)["enabled"] is True
        assert engine.set_enabled("missing", True) is None

    def test_deep_copy_isolation(self, engine):
        engine.create_rule({"name": "Isolated", "actions": [{"type": "notify", "message": "m"}]})
        snapshot = engine.list_rules()
        snapshot[0]["name"] = "MUTATED"
        assert engine.list_rules()[0]["name"] == "Isolated"


# ---------------------------------------------------------------------------
# Validation security checks
# ---------------------------------------------------------------------------

class TestSecurityValidation:
    def test_reject_door_open_command(self, engine):
        with pytest.raises(ValueError, match="DOOR OPEN"):
            engine.create_rule({
                "name": "Evil door",
                "actions": [{"type": "command", "device": "DOOR", "id": 1, "action": "OPEN"}],
            })

    def test_reject_door_open_as_off_action(self, engine):
        with pytest.raises(ValueError, match="DOOR OPEN"):
            engine.create_rule({
                "name": "Evil door timed",
                "actions": [{
                    "type": "command", "device": "DOOR", "id": 1, "action": "CLOSE",
                    "durationSec": 1, "offAction": "OPEN",
                }],
            })

    def test_timed_command_requires_off_action(self, engine):
        with pytest.raises(ValueError, match="offAction"):
            engine.create_rule({
                "name": "No revert",
                "actions": [{
                    "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                    "durationSec": 5,
                }],
            })

    def test_reject_invalid_duration(self, engine):
        for bad in (-1, "abc", float("nan"), float("inf"), True):
            with pytest.raises(ValueError):
                engine.create_rule({
                    "name": "Bad duration",
                    "actions": [{
                        "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                        "durationSec": bad, "offAction": "OFF",
                    }],
                })

    @pytest.mark.parametrize("url", [
        "http://127.0.0.1/hook",
        "http://localhost/hook",
        "http://sub.localhost/hook",
        "http://0.0.0.0/hook",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/hook",
        "http://[::ffff:127.0.0.1]/hook",
        "ftp://example.com/hook",
        "not-a-url",
    ])
    def test_reject_ssrf_webhook_urls(self, engine, url):
        with pytest.raises(ValueError):
            engine.create_rule({
                "name": "SSRF",
                "actions": [{"type": "webhook", "url": url}],
            })

    def test_accept_safe_webhook_url(self, engine):
        rule = engine.create_rule({
            "name": "Safe webhook",
            "actions": [{"type": "webhook", "url": "http://203.0.113.10/hook", "payload": {"a": 1}}],
        })
        assert rule["actions"][0]["url"] == "http://203.0.113.10/hook"

    def test_reject_unknown_operator(self, engine):
        with pytest.raises(ValueError, match="Unknown operator"):
            engine.create_rule({
                "name": "Bad op",
                "conditions": [{"field": "action", "operator": "regex", "value": "x"}],
                "actions": [{"type": "notify", "message": "m"}],
            })

    def test_reject_rule_without_actions(self, engine):
        with pytest.raises(ValueError, match="action"):
            engine.create_rule({"name": "No actions", "actions": []})

    def test_reject_empty_name(self, engine):
        with pytest.raises(ValueError, match="name"):
            engine.create_rule({"name": "  ", "actions": [{"type": "notify", "message": "m"}]})


# ---------------------------------------------------------------------------
# All 10 condition operators with AND/OR logic
# ---------------------------------------------------------------------------

class TestOperators:
    @pytest.mark.parametrize("field,operator,value,sample_data,expected", [
        ("data.temperature", "eq", 25, {"temperature": 25}, True),
        ("data.temperature", "eq", 25, {"temperature": "25"}, True),  # loose coercion
        ("data.temperature", "eq", 25, {"temperature": 26}, False),
        ("data.temperature", "neq", 25, {"temperature": 30}, True),
        ("data.temperature", "neq", 25, {"temperature": 25}, False),
        ("data.temperature", "gt", 20, {"temperature": 21}, True),
        ("data.temperature", "gt", 20, {"temperature": 20}, False),
        ("data.temperature", "gte", 20, {"temperature": 20}, True),
        ("data.temperature", "gte", 20, {"temperature": 19}, False),
        ("data.temperature", "lt", 20, {"temperature": 19}, True),
        ("data.temperature", "lt", 20, {"temperature": 20}, False),
        ("data.temperature", "lte", 20, {"temperature": 20}, True),
        ("data.temperature", "lte", 20, {"temperature": 21}, False),
        ("data.state", "contains", "on", {"state": "turned on"}, True),
        ("data.state", "contains", "off", {"state": "turned on"}, False),
        ("data.tags", "contains", "kitchen", {"tags": ["home", "kitchen"]}, True),
        ("data.state", "not_contains", "off", {"state": "turned on"}, True),
        ("data.state", "not_contains", "on", {"state": "turned on"}, False),
        ("data.missing", "exists", None, {"a": 1}, False),
        ("data.temperature", "exists", None, {"temperature": 5}, True),
        ("data.missing", "not_exists", None, {"a": 1}, True),
        ("data.temperature", "not_exists", None, {"temperature": 5}, False),
    ])
    def test_operator_truth_table(self, engine, field, operator, value, sample_data, expected):
        spec = {
            "name": "op test",
            "conditions": [{"field": field, "operator": operator, "value": value}],
            "actions": [{"type": "notify", "message": "m"}],
        }
        sample = _entry(data=sample_data)
        result = engine.test_rule(spec, sample)
        assert result["matched"] is expected, result

    def test_and_logic_requires_all(self, engine):
        spec = {
            "name": "AND rule",
            "logic": "AND",
            "conditions": [
                {"field": "data.temperature", "operator": "gt", "value": 30},
                {"field": "action", "operator": "eq", "value": "REPORT"},
            ],
            "actions": [{"type": "notify", "message": "m"}],
        }
        hot_report = _entry(action="REPORT", data={"temperature": 35})
        hot_other = _entry(action="PING", data={"temperature": 35})
        cool_report = _entry(action="REPORT", data={"temperature": 10})
        assert engine.test_rule(spec, hot_report)["matched"] is True
        assert engine.test_rule(spec, hot_other)["matched"] is False
        assert engine.test_rule(spec, cool_report)["matched"] is False

    def test_or_logic_requires_any(self, engine):
        spec = {
            "name": "OR rule",
            "logic": "OR",
            "conditions": [
                {"field": "data.temperature", "operator": "gt", "value": 30},
                {"field": "action", "operator": "eq", "value": "ERROR"},
            ],
            "actions": [{"type": "notify", "message": "m"}],
        }
        assert engine.test_rule(spec, _entry(action="PING", data={"temperature": 35}))["matched"] is True
        assert engine.test_rule(spec, _entry(action="ERROR", data={"temperature": 5}))["matched"] is True
        assert engine.test_rule(spec, _entry(action="PING", data={"temperature": 5}))["matched"] is False

    def test_match_block_filters_device_and_id(self, engine):
        spec = {
            "name": "device match",
            "match": {"device": "LIGHT", "id": 3},
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "m"}],
        }
        assert engine.test_rule(spec, _entry(device="LIGHT", dev_id=3))["matchBlockOk"] is True
        assert engine.test_rule(spec, _entry(device="DOOR", dev_id=3))["matchBlockOk"] is False
        assert engine.test_rule(spec, _entry(device="LIGHT", dev_id=4))["matchBlockOk"] is False


# ---------------------------------------------------------------------------
# Triggering, cooldownSec, durationSec timers
# ---------------------------------------------------------------------------

class TestTriggering:
    def test_notify_action_fires_and_no_feedback_loop(self, engine, log_store):
        engine.create_rule({
            "name": "Notify me",
            "match": {"device": "LIGHT"},
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "light switched on"}],
        })
        engine.handle_log(_entry(device="LIGHT", action="ON"))
        engine.handle_log(_entry(device="DOOR", action="OPEN"))  # no match

        system_logs = [e for e in log_store.get_logs() if e["device"] == "SYSTEM"]
        assert len(system_logs) == 1
        assert system_logs[0]["data"]["rule"] == "Notify me"
        # Rule-generated SYSTEM events must never re-trigger rules.
        engine.handle_log(system_logs[0])
        assert len([e for e in log_store.get_logs() if e["device"] == "SYSTEM"]) == 1

    def test_disabled_rule_does_not_fire(self, engine, mock_mqtt):
        rule = engine.create_rule({
            "name": "Disabled",
            "match": {"device": "LIGHT"},
            "actions": [{"type": "command", "device": "LIGHT", "id": 1, "action": "OFF"}],
        })
        engine.set_enabled(rule["id"], False)
        engine.handle_log(_entry(device="LIGHT", action="ON"))
        mock_mqtt.send_command.assert_not_called()
        assert engine.list_events() == []

    def test_command_action_publishes(self, engine, mock_mqtt):
        engine.create_rule({
            "name": "Reactor",
            "match": {"device": "LIGHT", "id": 2},
            "actions": [{"type": "command", "device": "LIGHT", "id": 2, "action": "OFF"}],
        })
        engine.handle_log(_entry(device="LIGHT", dev_id=2, action="ON"))
        mock_mqtt.send_command.assert_called_once_with("LIGHT", 2, "OFF", {})
        events = engine.list_events()
        assert len(events) == 1
        assert events[0]["ruleName"] == "Reactor"
        assert events[0]["actions"][0]["status"] == "ok"

    def test_cooldown_blocks_rapid_retrigger(self, engine, log_store):
        engine.create_rule({
            "name": "Cooldown",
            "cooldownSec": 60,
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{"type": "notify", "message": "m"}],
        })
        engine.handle_log(_entry())
        engine.handle_log(_entry())
        engine.handle_log(_entry())
        assert len([e for e in log_store.get_logs() if e["device"] == "SYSTEM"]) == 1
        assert engine.list_rules()[0]["triggerCount"] == 1

    def test_duration_sec_timer_fires_revert_command(self, engine, mock_mqtt):
        engine.create_rule({
            "name": "Timed light",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{
                "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                "durationSec": 0.2, "offAction": "OFF",
            }],
        })
        engine.handle_log(_entry())

        deadline = time.time() + 3
        while time.time() < deadline and mock_mqtt.send_command.call_count < 2:
            time.sleep(0.02)
        calls = mock_mqtt.send_command.call_args_list
        assert len(calls) == 2
        assert calls[0].args[:3] == ("LIGHT", 1, "ON")
        assert calls[1].args[:3] == ("LIGHT", 1, "OFF")

    def test_duration_sec_timer_cancelled_on_delete(self, engine, mock_mqtt):
        rule = engine.create_rule({
            "name": "Deleted before revert",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{
                "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                "durationSec": 5, "offAction": "OFF",
            }],
        })
        engine.handle_log(_entry())
        assert mock_mqtt.send_command.call_count == 1

        assert engine.delete_rule(rule["id"]) is True
        time.sleep(0.3)  # give the (cancelled) timer a chance to misfire
        assert mock_mqtt.send_command.call_count == 1  # revert never sent

    def test_duration_sec_timer_cancelled_on_disable(self, engine, mock_mqtt):
        rule = engine.create_rule({
            "name": "Disabled before revert",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{
                "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                "durationSec": 5, "offAction": "OFF",
            }],
        })
        engine.handle_log(_entry())
        engine.set_enabled(rule["id"], False)
        time.sleep(0.3)
        assert mock_mqtt.send_command.call_count == 1

    def test_retrigger_replaces_pending_timer(self, engine, mock_mqtt):
        engine.create_rule({
            "name": "Re-trigger",
            "conditions": [{"field": "action", "operator": "eq", "value": "ON"}],
            "actions": [{
                "type": "command", "device": "LIGHT", "id": 1, "action": "ON",
                "durationSec": 1.0, "offAction": "OFF",
            }],
        })
        engine.handle_log(_entry())
        time.sleep(0.15)
        engine.handle_log(_entry())  # re-trigger cancels first pending timer

        # Poll generously (loaded CI runners can be slow) until the second
        # timer fires its revert: 2x ON commands + 1x OFF revert.
        deadline = time.time() + 10
        while time.time() < deadline and mock_mqtt.send_command.call_count < 3:
            time.sleep(0.05)
        assert mock_mqtt.send_command.call_count >= 3

        # Wait past the full first-timer window (1.0s) plus margin so a
        # duplicate revert from a failed cancellation would have misfired.
        time.sleep(1.0 + 0.3)
        revert_calls = [c for c in mock_mqtt.send_command.call_args_list if c.args[2] == "OFF"]
        assert len(revert_calls) == 1
        with engine._lock:
            assert engine._timers == {}

    def test_max_events_capped(self, engine):
        engine = RuleEngine(engine.mqtt_service, engine.log_store, engine.rules_file, max_events=5)
        engine.create_rule({
            "name": "Spam",
            "conditions": [{"field": "data.i", "operator": "exists", "value": None}],
            "actions": [{"type": "notify", "message": "m"}],
        })
        for i in range(10):
            engine.handle_log(_entry(data={"i": i}))
        assert len(engine.list_events()) == 5


# ---------------------------------------------------------------------------
# Webhook execution (network mocked)
# ---------------------------------------------------------------------------

class TestWebhookExecution:
    def test_webhook_posts_payload(self, engine, monkeypatch):
        captured = {}

        class FakeResponse:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_open(req, timeout=5):
            captured["url"] = req.full_url
            captured["data"] = req.data
            captured["method"] = req.get_method()
            return FakeResponse()

        class FakeOpener:
            def open(self, req, timeout=5):
                return fake_open(req, timeout=timeout)

        monkeypatch.setattr(urllib.request, "build_opener", lambda *a, **kw: FakeOpener())

        rule = engine.create_rule({
            "name": "Hooked",
            "actions": [{"type": "webhook", "url": "http://203.0.113.10/hook", "payload": {"k": "v"}}],
        })
        entry = _entry(device="LIGHT", action="ON")
        # Call synchronously (production runs it in a daemon thread) so no thread leaks.
        engine._send_webhook(rule, rule["actions"][0], entry)

        assert captured["url"] == "http://203.0.113.10/hook"
        assert captured["method"] == "POST"
        body = json.loads(captured["data"].decode("utf-8"))
        assert body["rule"] == "Hooked"
        assert body["payload"] == {"k": "v"}
        assert body["trigger"]["device"] == "LIGHT"

    def test_webhook_failure_is_swallowed(self, engine, monkeypatch):
        def fake_open(req, timeout=5):
            raise OSError("network down")

        class FakeOpener:
            def open(self, req, timeout=5):
                return fake_open(req, timeout=timeout)

        monkeypatch.setattr(urllib.request, "build_opener", lambda *a, **kw: FakeOpener())
        rule = engine.create_rule({
            "name": "Failing hook",
            "actions": [{"type": "webhook", "url": "http://203.0.113.10/hook"}],
        })
        # Must not raise.
        engine._send_webhook(rule, rule["actions"][0], _entry())


# ---------------------------------------------------------------------------
# Concurrency: simultaneous handle_log() + delete_rule() must be safe
# ---------------------------------------------------------------------------

class TestConcurrency:
    def test_concurrent_handle_log_and_delete_rule(self, engine, mock_mqtt, tmp_path):
        """Review Focus: handle_log() racing delete_rule() must never corrupt state."""
        rule_ids = [
            engine.create_rule({
                "name": f"Rule {i}",
                "conditions": [{"field": "data.i", "operator": "exists", "value": None}],
                "actions": [{"type": "notify", "message": f"m{i}"}],
            })["id"]
            for i in range(8)
        ]

        errors = []
        stop = threading.Event()

        def evaluator():
            i = 0
            while not stop.is_set():
                try:
                    engine.handle_log(_entry(data={"i": i}))
                except Exception as exc:  # pragma: no cover - collected on failure
                    errors.append(exc)
                i += 1

        def deleter():
            for rid in rule_ids:
                try:
                    engine.delete_rule(rid)
                except Exception as exc:  # pragma: no cover - collected on failure
                    errors.append(exc)

        threads = [threading.Thread(target=evaluator, daemon=True) for _ in range(4)]
        threads.append(threading.Thread(target=deleter, daemon=True))
        for t in threads:
            t.start()
        threads[-1].join(timeout=10)
        stop.set()
        for t in threads:
            t.join(timeout=5)
        assert not any(t.is_alive() for t in threads)

        assert errors == []
        # All rules deleted exactly once, state consistent.
        assert engine.list_rules() == []
        with engine._lock:
            assert engine._timers == {}
        # Rules file is valid JSON with consistent content (atomic writes held up).
        data = json.loads((tmp_path / "rules.json").read_text(encoding="utf-8"))
        assert data == []
        # Engine remains fully functional afterwards.
        engine.create_rule({"name": "Post-race", "actions": [{"type": "notify", "message": "m"}]})
        assert len(engine.list_rules()) == 1
