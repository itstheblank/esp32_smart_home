"""Unit tests for server/services/mqtt_service.py (MqttService).

No live broker is required: only the in-process message handler
(`_on_message`) and the disconnected command path are exercised.
"""

import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from services.log_store import LogStore
from services.mqtt_service import MqttService


@pytest.fixture
def log_store():
    store = LogStore()
    yield store
    store.clear()


@pytest.fixture
def service(log_store):
    """MqttService without start()/stop() — the paho client is never connected."""
    return MqttService(log_store=log_store, broker_host="127.0.0.1", broker_port=1883)


def _msg(topic="smarthome/logs", payload=b""):
    return SimpleNamespace(topic=topic, payload=payload)


class TestOnMessage:
    def test_valid_v2_json_is_normalized(self, service, log_store):
        payload = json.dumps({
            "device": "LIGHT",
            "id": 2,
            "action": "ON",
            "success": True,
            "data": {"brightness": 80},
        }).encode("utf-8")

        service._on_message(None, None, _msg("smarthome/logs", payload))

        logs = log_store.get_logs()
        assert len(logs) == 1
        entry = logs[0]
        assert entry["device"] == "LIGHT"
        assert entry["id"] == 2
        assert entry["action"] == "ON"
        assert entry["success"] is True
        assert entry["data"] == {"brightness": 80}
        assert entry["topic"] == "smarthome/logs"
        assert entry["raw"] == payload.decode("utf-8")
        assert entry["time"]  # timestamped

    def test_malformed_raw_payload_is_wrapped_safely(self, service, log_store):
        service._on_message(None, None, _msg("smarthome/logs", b"not json at all"))

        logs = log_store.get_logs()
        assert len(logs) == 1
        entry = logs[0]
        assert entry["device"] == ""
        assert entry["id"] == ""
        assert entry["action"] == ""
        assert entry["success"] is None
        assert entry["data"] == {}
        assert entry["raw"] == "not json at all"

    def test_partial_json_payload_defaults_missing_fields(self, service, log_store):
        service._on_message(None, None, _msg("smarthome/logs", b'{"device":"DOOR"}'))

        entry = log_store.get_logs()[0]
        assert entry["device"] == "DOOR"
        assert entry["id"] == ""
        assert entry["action"] == ""
        assert entry["success"] is None
        assert entry["data"] == {}

    def test_json_scalar_payload_dropped_safely(self, service, log_store):
        # A JSON scalar has no .get(); the outer handler swallows the error
        # instead of crashing — nothing is stored.
        service._on_message(None, None, _msg("smarthome/logs", b'12345'))
        assert log_store.get_logs() == []

    def test_invalid_utf8_does_not_raise_or_store(self, service, log_store):
        # decode("utf-8") fails -> caught by the outer handler -> no log stored.
        service._on_message(None, None, _msg("smarthome/logs", b"\xff\xfe\xfa"))
        assert log_store.get_logs() == []

    def test_topic_is_preserved_per_message(self, service, log_store):
        service._on_message(None, None, _msg("smarthome/cmd", b'{"device":"LIGHT","id":1,"action":"ON"}'))
        service._on_message(None, None, _msg("smarthome/logs", b'{"device":"DOOR","id":1,"action":"CLOSE"}'))

        entries = log_store.get_logs()
        assert {e["topic"] for e in entries} == {"smarthome/cmd", "smarthome/logs"}


class TestSendCommand:
    def test_send_command_fails_when_disconnected(self, service, log_store):
        assert service.connected is False
        assert service.send_command("LIGHT", 1, "ON", {"x": 1}) is False

    def test_send_command_publishes_compact_json_when_connected(self, service, log_store):
        service.connected = True
        service.client = MagicMock()
        service.client.publish.return_value = SimpleNamespace(rc=0)  # MQTT_ERR_SUCCESS

        ok = service.send_command("LIGHT", 1, "ON", {"x": 1})
        assert ok is True
        args, kwargs = service.client.publish.call_args
        assert args[0] == "smarthome/cmd"
        assert args[1] == '{"device":"LIGHT","id":1,"action":"ON","data":{"x":1}}'
        assert kwargs == {"qos": 0, "retain": False}

    def test_send_command_reports_publish_error(self, service, log_store):
        service.connected = True
        service.client = MagicMock()
        service.client.publish.return_value = SimpleNamespace(rc=4)

        assert service.send_command("LIGHT", 1, "ON") is False

    def test_send_command_validates_payload(self, service):
        with pytest.raises(ValueError):
            service.send_command("TV", 1, "ON")  # unsupported device
        with pytest.raises(ValueError):
            service.send_command("LIGHT", 300, "ON")  # id out of range

    def test_send_command_none_data_defaults_to_empty_object(self, service):
        service.connected = True
        service.client = MagicMock()
        service.client.publish.return_value = SimpleNamespace(rc=0)

        service.send_command("DOOR", 1, "CLOSE")
        assert service.client.publish.call_args.args[1] == '{"device":"DOOR","id":1,"action":"CLOSE","data":{}}'


class TestLifecycle:
    def test_stop_without_start_is_safe(self, service, log_store):
        # loop_stop()/disconnect() on a never-connected client must not raise.
        service.stop()

    def test_initial_state(self, service, log_store):
        assert service.connected is False
        assert service.broker_host == "127.0.0.1"
        assert service.broker_port == 1883
