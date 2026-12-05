import json
import os
from typing import Any, Dict, Tuple

COMMAND_ACTIONS = {
    "LIGHT": {"ON", "OFF"},
    "DOOR": {"OPEN", "CLOSE"},
}
MAX_COMMAND_PAYLOAD_BYTES = 192


def validate_command_payload(
    device: Any, device_id: Any, action: Any, data: Any
) -> Tuple[str, int, str, Dict[str, Any], str]:
    """Validate and compactly serialize an MQTT command payload.

    Returns (device, device_id, action, data, serialized_json).
    Raises ValueError if any field violates the MQTT command contract.
    """
    if not isinstance(device, str):
        raise ValueError("Invalid 'device': must be a string (LIGHT or DOOR)")
    norm_device = device.strip().upper()
    if norm_device not in COMMAND_ACTIONS:
        raise ValueError(
            f"Unsupported device '{device}'. Allowed: {', '.join(sorted(COMMAND_ACTIONS))}"
        )

    if not isinstance(device_id, int) or isinstance(device_id, bool):
        raise ValueError("Invalid 'id': must be an integer in [0, 255]")
    if device_id < 0 or device_id > 255:
        raise ValueError("Invalid 'id': must be in range 0..255")

    if not isinstance(action, str):
        raise ValueError("Invalid 'action': must be a string")
    norm_action = action.strip().upper()
    allowed_actions = COMMAND_ACTIONS[norm_device]
    if norm_action not in allowed_actions:
        raise ValueError(
            f"Invalid action '{action}' for {norm_device}. Allowed: {', '.join(sorted(allowed_actions))}"
        )

    if not isinstance(data, dict):
        raise ValueError("Invalid 'data': must be a JSON object")

    payload = {
        "device": norm_device,
        "id": device_id,
        "action": norm_action,
        "data": data,
    }
    serialized = json.dumps(payload, separators=(",", ":"))
    if len(serialized.encode("utf-8")) > MAX_COMMAND_PAYLOAD_BYTES:
        raise ValueError(f"Command payload exceeds {MAX_COMMAND_PAYLOAD_BYTES} bytes")

    return norm_device, device_id, norm_action, data, serialized


class Config:
    """Server and MQTT Configuration Settings"""
    BROKER_HOST = os.getenv("MQTT_BROKER", "127.0.0.1")
    BROKER_PORT = int(os.getenv("MQTT_PORT", "1883"))
    WEB_HOST = os.getenv("WEB_HOST", "0.0.0.0")
    WEB_PORT = int(os.getenv("WEB_PORT", "5000"))

    # MQTT Topics
    TOPIC_CMD = "smarthome/cmd"
    TOPIC_LOGS = "smarthome/logs"
    TOPIC_RULES = "smarthome/rules"

    CLIENT_ID = "SmartHome_Web_Service"
    MAX_LOG_HISTORY = 300

    # Persistent Event History (SQLite)
    DB_FILE = os.getenv(
        "EVENT_DB_FILE",
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "events.db"),
    )
    MAX_DB_EVENTS = int(os.getenv("MAX_DB_EVENTS", "10000"))

    # Optional MQTT authentication / TLS (Task 4). Empty defaults keep the
    # anonymous, plaintext connection of the local/classroom deployment.
    MQTT_USERNAME = os.getenv("MQTT_USERNAME", "")
    MQTT_PASSWORD = os.getenv("MQTT_PASSWORD", "")
    MQTT_TLS_CA = os.getenv("MQTT_TLS_CA", "")
    MQTT_TLS_INSECURE = os.getenv("MQTT_TLS_INSECURE", "false").strip().lower() in (
        "1",
        "true",
        "yes",
    )

    # HTTP API protection (Task 4): empty token disables write-endpoint auth;
    # CORS_ALLOWED_ORIGINS="*" allows every origin (backwards compatible).
    SERVER_AUTH_TOKEN = os.getenv("SERVER_AUTH_TOKEN", "")
    CORS_ALLOWED_ORIGINS = os.getenv("CORS_ALLOWED_ORIGINS", "*")

    # Rules Engine
    RULES_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "rules.json")
    MAX_RULE_EVENTS = 100

    # RFID Whitelist
    RFID_FILE = os.getenv(
        "RFID_FILE",
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "rfid_cards.json"),
    )
