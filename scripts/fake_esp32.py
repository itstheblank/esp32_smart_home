#!/usr/bin/env python3
"""Fake ESP32 smart-home device for integration tests without hardware.

Implements MQTT contract v2.0.0 (docs/contracts/mqtt-contract.json):
- connects with client id FakeESP32_Test (never ESP32_SmartHome_Core),
- registers Last Will on smarthome/logs (retain=false):
  {"device":"SYSTEM","id":0,"action":"OFFLINE","success":true,"data":{}},
- publishes SYSTEM/ONLINE plus initial device logs (LIGHT/OFF, DOOR/CLOSE,
  MOTION_SENSOR/MOTION_CLEAR) on smarthome/logs with retain=false,
- subscribes smarthome/cmd, validates JSON commands fail-closed (<= 160 bytes),
  updates simulated state and publishes success:true logs for valid commands or
  bounded success:false logs (<= 192 bytes) while leaving state unchanged,
- on clean shutdown (SIGINT/SIGTERM/SIGBREAK) publishes SYSTEM/OFFLINE before
  DISCONNECT; on hard kill the broker publishes the registered LWT instead.

--replay FILE re-sends a recorded message trace. Each entry is
{"topic": "smarthome/logs", "payload": {... or "..."}, "retain": false, "delay_ms": 250}.

Uses only Python's standard library, speaking the MQTT 3.1.1 wire format via scripts/mqtt_wire.py.
"""

import argparse
from contextlib import ExitStack, suppress
from datetime import datetime
import json
from pathlib import Path
import signal
import sys
import time
import uuid

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from mqtt_wire import (  # noqa: E402
    MQTTError,
    RESERVED_ESP32_CLIENT_ID,
    connect_broker,
    encode_json,
    packet,
    parse_publish,
    port_number,
    publish,
    read_exact,
    read_packet,
    send_packet,
    send_ping,
    send_ping_request,
    subscribe_topic,
    timeout_seconds,
    utf8_field,
    validate_client_id,
)

CONTRACT_PATH = Path(__file__).resolve().parents[1] / "docs" / "contracts" / "mqtt-contract.json"
DEFAULT_LOGS_MAX_BYTES = 192
DEFAULT_CMD_MAX_BYTES = 160


class ShutdownRequested(Exception):
    """Raised when the process receives a graceful stop signal."""


def log(message):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {message}", flush=True)


def load_contract(path=CONTRACT_PATH):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def build_contract_config(contract):
    """Extract contract v2.0.0 topics, bounds, allowed commands, and LWT settings."""
    if contract.get("version") != "2.0.0":
        raise ValueError(f"Unsupported MQTT contract version: {contract.get('version')!r}")

    topics = {entry["topic"]: entry for entry in contract.get("topics", [])}
    cmd_entry = topics.get("smarthome/cmd")
    logs_entry = topics.get("smarthome/logs")
    if cmd_entry is None or logs_entry is None:
        raise ValueError("Contract v2.0.0 must define 'smarthome/cmd' and 'smarthome/logs'")

    conn = contract["connection"]
    lwt = conn["lastWill"]
    lwt_payload_bytes = encode_json(lwt["payload"])

    commands = {
        device: set(actions)
        for device, actions in cmd_entry.get("commands", {}).items()
    }

    return {
        "cmd_topic": cmd_entry["topic"],
        "cmd_retain": bool(cmd_entry.get("retain", False)),
        "cmd_max_bytes": int(cmd_entry.get("maxPayloadBytes", DEFAULT_CMD_MAX_BYTES)),
        "logs_topic": logs_entry["topic"],
        "logs_retain": bool(logs_entry.get("retain", False)),
        "logs_max_bytes": int(logs_entry.get("maxPayloadBytes", DEFAULT_LOGS_MAX_BYTES)),
        "commands": commands,
        "keep_alive": int(conn.get("keepAliveSec", 30)),
        "esp32_client_id": conn.get("esp32ClientId", RESERVED_ESP32_CLIENT_ID),
        "will": {
            "topic": lwt["topic"],
            "retain": bool(lwt.get("retain", False)),
            "payload": lwt_payload_bytes,
        },
        "online_payload": {
            "device": "SYSTEM",
            "id": 0,
            "action": "ONLINE",
            "success": True,
            "data": {},
        },
        "offline_payload": dict(lwt["payload"]),
    }


class VirtualEsp32State:
    """Pure simulated ESP32 actuator state matching src/core/command_dispatcher.cpp."""

    def __init__(self, config, light_id=1, door_id=1, motion_id=1, simulate_door_jam=False):
        self.config = config
        self.simulate_door_jam = bool(simulate_door_jam)
        self.unit_ids = {
            "LIGHT": light_id,
            "DOOR": door_id,
            "MOTION_SENSOR": motion_id,
        }
        self.light_state = "OFF"
        self.door_state = "CLOSE"
        self.motion_state = "MOTION_CLEAR"

    def initial_logs(self):
        return [
            {
                "device": "LIGHT",
                "id": self.unit_ids["LIGHT"],
                "action": self.light_state,
                "success": True,
                "data": {},
            },
            {
                "device": "DOOR",
                "id": self.unit_ids["DOOR"],
                "action": self.door_state,
                "success": True,
                "data": {},
            },
            {
                "device": "MOTION_SENSOR",
                "id": self.unit_ids["MOTION_SENSOR"],
                "action": self.motion_state,
                "success": True,
                "data": {},
            },
        ]

    def _bounded_failure_log(self, device, dev_id, action):
        entry = {
            "device": device,
            "id": dev_id,
            "action": action,
            "success": False,
            "data": {},
        }
        if len(encode_json(entry)) <= self.config["logs_max_bytes"]:
            return entry
        return {
            "device": "UNKNOWN",
            "id": dev_id if 0 <= dev_id <= 255 else 0,
            "action": "INVALID_JSON",
            "success": False,
            "data": {},
        }

    def handle_command(self, raw_payload):
        """Validate a raw `smarthome/cmd` payload and return a bounded `smarthome/logs` dict."""
        if len(raw_payload) > self.config["cmd_max_bytes"]:
            return self._bounded_failure_log("UNKNOWN", 0, "INVALID_JSON")

        try:
            doc = json.loads(raw_payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return self._bounded_failure_log("UNKNOWN", 0, "INVALID_JSON")

        if not isinstance(doc, dict):
            return self._bounded_failure_log("UNKNOWN", 0, "INVALID_JSON")

        device = doc.get("device")
        action = doc.get("action")
        raw_id = doc.get("id", 0)
        dev_id = raw_id if isinstance(raw_id, int) and not isinstance(raw_id, bool) else 0

        if not isinstance(device, str) or not device or not isinstance(action, str) or not action:
            return self._bounded_failure_log(
                device if isinstance(device, str) and device else "UNKNOWN",
                dev_id,
                action if isinstance(action, str) and action else "MISSING_FIELD",
            )

        data = doc.get("data", {})
        if not isinstance(data, dict):
            return self._bounded_failure_log(device, dev_id, action)

        allowed_actions = self.config["commands"].get(device)
        expected_id = self.unit_ids.get(device)
        if allowed_actions is None or dev_id != expected_id or action not in allowed_actions:
            return self._bounded_failure_log(device, dev_id, action)

        if device == "LIGHT":
            self.light_state = action
        elif device == "DOOR":
            if self.simulate_door_jam:
                # Intentional no-reply simulation so clients exercise 4s Door Jam Watchdog
                return None
            self.door_state = action

        return {
            "device": device,
            "id": dev_id,
            "action": action,
            "success": True,
            "data": {},
        }


def publish_log(sock, cfg, entry, timeout):
    encoded = encode_json(entry)
    if len(encoded) > cfg["logs_max_bytes"]:
        raise ValueError(
            f"Log payload ({len(encoded)} bytes) exceeds contract limit {cfg['logs_max_bytes']}"
        )
    publish(sock, cfg["logs_topic"], encoded, cfg["logs_retain"], timeout)
    return encoded


def _install_graceful_signal_handlers():
    def _on_signal(_signum, _frame):
        raise ShutdownRequested()

    for sig_name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            with suppress(OSError, ValueError):
                signal.signal(sig, _on_signal)


def run_device(args, contract, stack):
    cfg = build_contract_config(contract)
    validate_client_id(args.client_id, cfg["esp32_client_id"])
    state = VirtualEsp32State(cfg, simulate_door_jam=getattr(args, "simulate_door_jam", False))
    _install_graceful_signal_handlers()

    sock = connect_broker(
        stack,
        args.host,
        args.port,
        args.client_id,
        args.timeout,
        will=cfg["will"],
        keep_alive=cfg["keep_alive"],
    )
    subscribe_topic(sock, cfg["cmd_topic"], args.timeout)
    publish_log(sock, cfg, cfg["online_payload"], args.timeout)
    for initial_entry in state.initial_logs():
        publish_log(sock, cfg, initial_entry, args.timeout)

    log(
        f"online as {args.client_id!r}; subscribed {cfg['cmd_topic']}; "
        f"LWT OFFLINE registered on {cfg['logs_topic']} (retain={cfg['will']['retain']})"
    )

    last_seen = time.monotonic()
    try:
        while True:
            try:
                header, body = read_packet(sock, 0.25)
            except TimeoutError:
                if time.monotonic() - last_seen >= cfg["keep_alive"] / 2:
                    # Non-blocking PINGREQ avoids crashing if a PUBLISH arrives before PINGRESP
                    send_ping_request(sock, args.timeout)
                    last_seen = time.monotonic()
                continue
            last_seen = time.monotonic()

            if header == 0xD0:  # PINGRESP
                continue

            parsed = parse_publish(header, body)
            if parsed is None:
                continue
            topic, payload, retained = parsed
            if topic != cfg["cmd_topic"]:
                log(f"IGNORE unexpected topic {topic!r}")
                continue

            result_log = state.handle_command(payload)
            if result_log is None:
                log(f"SIMULATED DOOR JAM — silently dropped {topic} payload (no smarthome/logs ack)")
                continue
            encoded = publish_log(sock, cfg, result_log, args.timeout)
            status = "OK" if result_log["success"] else "REJECTED"
            log(
                f"{status} {topic}{' (retained)' if retained else ''} "
                f"-> {cfg['logs_topic']}={encoded.decode('utf-8', 'replace')}"
            )
    except (KeyboardInterrupt, ShutdownRequested):
        log("Graceful shutdown — publishing SYSTEM/OFFLINE before DISCONNECT")
        with suppress(OSError, MQTTError):
            publish_log(sock, cfg, cfg["offline_payload"], args.timeout)
        with suppress(OSError):
            send_packet(sock, 0xE0, b"", args.timeout)  # DISCONNECT


def run_replay(args, contract, stack):
    cfg = build_contract_config(contract)
    entries = json.loads(Path(args.replay).read_text(encoding="utf-8"))
    if not isinstance(entries, list):
        raise ValueError("Replay file must be a JSON list of {topic, payload} entries")
    client_id = f"fakereplay{uuid.uuid4().hex[:8]}"
    sock = connect_broker(stack, args.host, args.port, client_id, args.timeout)
    log(f"replaying {len(entries)} messages as {client_id!r}")
    for index, item in enumerate(entries, 1):
        topic = item.get("topic", cfg["logs_topic"])
        raw_payload = item["payload"]
        payload = (
            encode_json(raw_payload)
            if isinstance(raw_payload, (dict, list))
            else str(raw_payload).encode("utf-8")
        )
        retain = bool(item.get("retain", False))
        delay = item.get("delay_ms", args.delay_ms) / 1000.0
        if delay:
            time.sleep(delay)
        publish(sock, topic, payload, retain, args.timeout)
        log(
            f"{index}/{len(entries)} {topic} {payload.decode('utf-8', 'replace')!r}"
            f" (retain={retain})"
        )
    with suppress(OSError):
        send_packet(sock, 0xE0, b"", args.timeout)  # DISCONNECT
    log("replay finished")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="broker address (default: 127.0.0.1)")
    parser.add_argument("--port", type=port_number, default=1883)
    parser.add_argument(
        "--client-id",
        default="FakeESP32_Test",
        help="device client id (default: FakeESP32_Test, never ESP32_SmartHome_Core)",
    )
    parser.add_argument(
        "--timeout", type=timeout_seconds, default=5.0, help="seconds per packet (default: 5)"
    )
    parser.add_argument(
        "--replay", type=Path, help="JSON trace file to replay instead of running live"
    )
    parser.add_argument(
        "--delay-ms",
        type=int,
        default=250,
        help="default pacing between replayed messages in ms (default: 250)",
    )
    parser.add_argument(
        "--simulate-door-jam",
        action="store_true",
        help="silently drop DOOR commands without ack to test multi-client 4s Door Jam Watchdog",
    )
    args = parser.parse_args()

    try:
        contract = load_contract()
        with ExitStack() as stack:
            if args.replay:
                run_replay(args, contract, stack)
            else:
                run_device(args, contract, stack)
    except (KeyboardInterrupt, ShutdownRequested):
        log("interrupted")
        return 0
    except (OSError, MQTTError, ValueError, KeyError, TypeError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        if isinstance(exc, ConnectionRefusedError):
            print(
                "Check that EMQX is running and MQTT TCP port 1883 is published.",
                file=sys.stderr,
            )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
