import json
import os
from typing import Any, Dict, Tuple

COMMAND_ACTIONS = {
    "LIGHT": {"ON", "OFF"},
    "DOOR": {"OPEN", "CLOSE"},
}
MAX_COMMAND_PAYLOAD_BYTES = 160

# Security profile (Phase 5C - Task C1): "hardened" is the default for real
# deployments (auth token mandatory, GETs gated, strict CORS); "legacy" is the
# explicit classroom escape hatch restoring the pre-hardening behaviour.
ALLOWED_SECURITY_PROFILES = ("hardened", "legacy")


def resolve_security_profile(raw: Any) -> str:
    """Normalizes and validates the SERVER_SECURITY_PROFILE value.

    Accepts any string (or None); case and surrounding whitespace are
    ignored. Raises ValueError naming the env var for anything outside
    ALLOWED_SECURITY_PROFILES, so a typo can never silently downgrade
    the deployment to a weaker posture than intended.
    """
    value = ("" if raw is None else str(raw)).strip().lower()
    if value not in ALLOWED_SECURITY_PROFILES:
        raise ValueError(
            f"Invalid SERVER_SECURITY_PROFILE {raw!r}: "
            f"must be one of {', '.join(ALLOWED_SECURITY_PROFILES)}"
        )
    return value


_RATE_LIMIT_UNITS = {"sec": 1.0, "min": 60.0, "hour": 3600.0}


def resolve_rate_limit(raw: Any, env_name: str = "RATE_LIMIT") -> Tuple[int, float]:
    """Parses a "<count>/<unit>" rate limit into (capacity, refill_per_second).

    Accepts units sec/min/hour (case-insensitive); "30/min" becomes
    (30, 0.5) — a client may burst to 30 requests and then sustain one
    every 2 seconds. Raises ValueError naming `env_name` for malformed,
    zero or negative values so a typo fails fast at startup instead of
    silently disabling (or iron-fisting) a limit.
    """
    text = ("" if raw is None else str(raw)).strip().lower()
    count_text, sep, unit_text = text.partition("/")
    invalid = ValueError(
        f"Invalid {env_name} {raw!r}: expected '<count>/<sec|min|hour>', e.g. '30/min'"
    )
    if not sep or not count_text or not unit_text:
        raise invalid
    try:
        count = int(count_text)
    except ValueError:
        raise invalid from None
    unit_seconds = _RATE_LIMIT_UNITS.get(unit_text)
    if unit_seconds is None or count < 1:
        raise invalid
    return count, count / unit_seconds


def resolve_positive_int(raw: Any, env_name: str) -> int:
    """Parses a strict positive integer from an environment value.

    Accepts plain ASCII digits only (no signs, separators or other digit
    systems); rejects zero, negatives and malformed values with a
    ValueError naming `env_name` so a typo fails fast at startup instead of
    silently disabling a bound (rate-limit caps, audit retention).
    """
    text = ("" if raw is None else str(raw)).strip()
    invalid = ValueError(
        f"Invalid {env_name} {raw!r}: expected a positive integer, e.g. '10000'"
    )
    if not (text.isascii() and text.isdigit()):
        raise invalid from None
    value = int(text)
    if value < 1:
        raise invalid
    return value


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
    serialized = json.dumps(payload, separators=(",", ":"), allow_nan=False)
    if len(serialized.encode("utf-8")) > MAX_COMMAND_PAYLOAD_BYTES:
        raise ValueError(f"Command payload exceeds {MAX_COMMAND_PAYLOAD_BYTES} bytes")

    return norm_device, device_id, norm_action, data, serialized


class Config:
    """Server and MQTT Configuration Settings"""
    BROKER_HOST = os.getenv("MQTT_BROKER", "127.0.0.1")
    BROKER_PORT = int(os.getenv("MQTT_PORT", "1883"))
    WEB_HOST = os.getenv("WEB_HOST", "0.0.0.0")
    WEB_PORT = int(os.getenv("WEB_PORT", "5000"))

    # Phase E (Task E2): native HTTPS. When both paths are set the web server
    # wraps its listening socket in TLS (TLSv1.2 minimum, stdlib ssl only —
    # no new dependency); empty defaults keep the plain-HTTP behaviour.
    # main.validate_web_tls fails fast when only one of the pair is set or a
    # file is missing/unreadable.
    WEB_TLS_CERT = os.getenv("WEB_TLS_CERT", "")
    WEB_TLS_KEY = os.getenv("WEB_TLS_KEY", "")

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

    # HTTP API protection (Task 4): empty token disables write-endpoint auth.
    # Phase 5C (Task C3): CORS_ALLOWED_ORIGINS defaults to "" (no cross-origin
    # allowed); under the default "hardened" profile main.py refuses to start
    # without a non-empty SERVER_AUTH_TOKEN and rejects an explicit "*" (see
    # validate_startup_security), while "legacy" keeps the old behaviours.
    SERVER_AUTH_TOKEN = os.getenv("SERVER_AUTH_TOKEN", "")
    CORS_ALLOWED_ORIGINS = os.getenv("CORS_ALLOWED_ORIGINS", "")
    SECURITY_PROFILE = resolve_security_profile(
        os.getenv("SERVER_SECURITY_PROFILE", "hardened")
    )

    # Phase 5D (Task D1): lab escape hatch for webhook targets inside private
    # IP ranges (SSRF blocklist). Only honoured under SERVER_SECURITY_PROFILE=legacy;
    # the hardened profile fails fast at startup when this is enabled (see
    # main.validate_startup_security).
    ALLOW_PRIVATE_WEBHOOK_TARGETS = os.getenv(
        "ALLOW_PRIVATE_WEBHOOK_TARGETS", "false"
    ).strip().lower() in ("1", "true", "yes")

    # Phase 5C (Task C4): per-IP token-bucket rate limits. Values are
    # "<count>/<sec|min|hour>" (burst capacity / sustained refill); the SSE
    # value is a concurrent-stream cap per IP, and MAX_IPS bounds the
    # in-memory bucket map against spoofed-address memory growth.
    RATE_LIMIT_CMD = resolve_rate_limit(os.getenv("RATE_LIMIT_CMD", "30/min"), "RATE_LIMIT_CMD")
    RATE_LIMIT_WRITE = resolve_rate_limit(os.getenv("RATE_LIMIT_WRITE", "60/min"), "RATE_LIMIT_WRITE")
    RATE_LIMIT_READ = resolve_rate_limit(os.getenv("RATE_LIMIT_READ", "240/min"), "RATE_LIMIT_READ")
    RATE_LIMIT_SSE = resolve_positive_int(os.getenv("RATE_LIMIT_SSE", "5"), "RATE_LIMIT_SSE")
    RATE_LIMIT_MAX_IPS = resolve_positive_int(
        os.getenv("RATE_LIMIT_MAX_IPS", "10000"), "RATE_LIMIT_MAX_IPS"
    )

    # Phase 5C (Task C5): durable audit trail. Shares the events SQLite file
    # (WAL mode supports multiple connections) so `sqlite3 events.db` shows
    # both telemetry and audit rows; AUDIT_MAX_ROWS bounds retention.
    AUDIT_DB_FILE = os.getenv("AUDIT_DB_FILE", DB_FILE)
    AUDIT_MAX_ROWS = resolve_positive_int(os.getenv("AUDIT_MAX_ROWS", "10000"), "AUDIT_MAX_ROWS")

    # Rules Engine
    RULES_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "rules.json")
    MAX_RULE_EVENTS = 100

    # RFID Whitelist
    RFID_FILE = os.getenv(
        "RFID_FILE",
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "rfid_cards.json"),
    )
