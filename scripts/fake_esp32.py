#!/usr/bin/env python3
"""Fake ESP32 smart-home device for integration tests without hardware.

Implements contract v2.0.0 (docs/contracts/mqtt-contract.json):
- connects with client id FakeESP32_Test (never ESP32_SmartHome_Core),
- registers the JSON Last Will {"device":"SYSTEM","id":0,"action":"OFFLINE",
  "success":true,"data":{}} on smarthome/logs with retain=False,
- publishes the ONLINE log plus the initial LIGHT/DOOR/MOTION_SENSOR logs
  after connecting (mirroring publishInitialStates() in src/main.cpp),
- subscribes smarthome/cmd and validates each JSON payload exactly like
  src/core/command_parser.h + CommandDispatcher, then publishes a matching
  success:true/false log entry on smarthome/logs (compact JSON <= 192
  UTF-8 bytes, retain=False),
- accepts interactive stdin triggers: MOTION_DETECTED, MOTION_CLEAR and
  RFID_TAG_DETECTED [HEXUID] [GRANTED|DENIED]; a closed/EOF stdin is
  ignored so the script also runs headless as a golden_runner subprocess,
- on Ctrl+C publishes the OFFLINE log before DISCONNECT; on SIGKILL the
  broker publishes the LWT instead.

--replay FILE re-sends a recorded message trace. The file is a JSON list of
entries like {"topic": "smarthome/logs", "payload": {"device": "SYSTEM"},
"retain": false, "delay_ms": 250} (retain/delay_ms optional; payload may be
a string or a JSON object, and smarthome/logs entries are always forced to
retain=False and the <= 192 byte contract limit).

Uses only Python's standard library, speaking the MQTT 3.1.1 wire format directly.
"""

import argparse
from contextlib import ExitStack, suppress
from datetime import datetime
import json
from pathlib import Path
import select
import socket
import struct
import sys
import time
import uuid


CONTRACT_PATH = Path(__file__).resolve().parents[1] / "docs" / "contracts" / "mqtt-contract.json"

# Matches COMMAND_MAX_PAYLOAD_BYTES in src/core/command_parser.h and
# maxPayloadBytes for smarthome/logs in the contract.
LOG_MAX_BYTES = 192

# Device ids used by the firmware (src/main.cpp: light/door/motion/rfid all
# init with id 1). A valid command aimed at another id is rejected exactly
# like CommandDispatcher's "Unknown device or id" branch.
DEVICE_IDS = {"LIGHT": 1, "DOOR": 1, "MOTION_SENSOR": 1, "RFID_READER": 1}

# Contract v2.0.0 command table (docs/contracts/mqtt-contract.json).
DEVICE_ACTIONS = {
    "LIGHT": ("ON", "OFF"),
    "DOOR": ("OPEN", "CLOSE"),
}


class MQTTError(Exception):
    """A broker packet did not satisfy the MQTT 3.1.1 contract."""


def utf8_field(value):
    encoded = value.encode("utf-8") if isinstance(value, str) else value
    return struct.pack("!H", len(encoded)) + encoded


def packet(header, body):
    remaining = len(body)
    length = bytearray()
    while True:
        digit = remaining % 128
        remaining //= 128
        length.append(digit | (0x80 if remaining else 0))
        if not remaining:
            return bytes([header]) + bytes(length) + body


def read_exact(sock, count, deadline):
    result = bytearray()
    while len(result) < count:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Timed out waiting for a complete MQTT packet")
        sock.settimeout(remaining)
        chunk = sock.recv(count - len(result))
        if not chunk:
            raise MQTTError("Broker closed the connection before the packet completed")
        result.extend(chunk)
    return bytes(result)


def read_packet(sock, timeout):
    deadline = time.monotonic() + timeout
    header = read_exact(sock, 1, deadline)[0]
    remaining = 0
    for index in range(4):
        digit = read_exact(sock, 1, deadline)[0]
        remaining += (digit & 0x7F) * (128 ** index)
        if not digit & 0x80:
            break
    else:
        raise MQTTError("Invalid MQTT Remaining Length: more than four bytes")
    if remaining > 1024 * 1024:
        raise MQTTError("Unexpected MQTT packet larger than 1 MiB")
    return header, read_exact(sock, remaining, deadline)


def send_packet(sock, header, body, timeout):
    sock.settimeout(timeout)
    sock.sendall(packet(header, body))


def log(message):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {message}", flush=True)


def load_contract():
    return json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))


def connect_broker(stack, host, port, client_id, timeout, will=None, keep_alive=0):
    sock = stack.enter_context(socket.create_connection((host, port), timeout))
    flags = 0x02  # clean session
    body = utf8_field("MQTT") + b"\x04"
    if will is not None:
        # will flag (0x04) + will QoS 0 (0); will retain (0x20) only when the
        # caller asks for it (contract v2.0.0: smarthome/logs retain=False).
        will_retain = bool(will.get("retain", False))
        flags |= 0x04 | (0x20 if will_retain else 0x00)
        body += bytes([flags]) + struct.pack("!H", keep_alive)
        body += utf8_field(client_id) + utf8_field(will["topic"]) + utf8_field(will["payload"])
    else:
        body += bytes([flags]) + struct.pack("!H", keep_alive) + utf8_field(client_id)
    send_packet(sock, 0x10, body, timeout)
    header, ack = read_packet(sock, timeout)
    if header != 0x20 or len(ack) != 2:
        raise MQTTError(f"Expected CONNACK, received header 0x{header:02x}, body {ack!r}")
    if ack[1]:
        raise MQTTError(f"CONNECT rejected by broker (code {ack[1]})")
    return sock


def subscribe_topic(sock, topic, timeout):
    packet_id = 1
    body = struct.pack("!H", packet_id) + utf8_field(topic) + b"\x00"
    send_packet(sock, 0x82, body, timeout)
    header, ack = read_packet(sock, timeout)
    expected = struct.pack("!H", packet_id) + b"\x00"
    if header != 0x90 or ack != expected:
        raise MQTTError(f"Expected SUBACK for {topic!r}; got 0x{header:02x}, {ack!r}")


def publish(sock, topic, payload, retain, timeout):
    header = 0x30 | (0x01 if retain else 0x00)
    send_packet(sock, header, utf8_field(topic) + payload, timeout)


def parse_publish(header, body):
    """Return (topic, payload, retain) for a QoS 0 PUBLISH, else None."""
    if (header & 0xF0) != 0x30:
        return None
    topic_length = struct.unpack("!H", body[:2])[0]
    topic = body[2:2 + topic_length].decode("utf-8", "replace")
    return topic, body[2 + topic_length:], bool(header & 0x01)


def send_ping(sock, timeout):
    send_packet(sock, 0xC0, b"", timeout)
    header, _ = read_packet(sock, timeout)
    if header != 0xD0:
        raise MQTTError(f"Expected PINGRESP, received header 0x{header:02x}")


def log_payload(device, id_, action, success, data=None):
    """Compact JSON log entry, byte-for-byte shaped like LogService::logAction."""
    return json.dumps(
        {"device": device, "id": id_, "action": action,
         "success": success, "data": data if data is not None else {}},
        separators=(",", ":"),
    )


def publish_log(sock, timeout, device, id_, action, success, data=None):
    """Publish one smarthome/logs entry (compact JSON, <= 192 bytes, retain=False)."""
    payload = log_payload(device, id_, action, success, data).encode("utf-8")
    if len(payload) > LOG_MAX_BYTES:
        log(f"DROPPED log exceeding {LOG_MAX_BYTES} bytes ({len(payload)} B): "
            f"{payload[:60]!r}...")
        return False
    publish(sock, "smarthome/logs", payload, False, timeout)
    log(f"PUB smarthome/logs {payload.decode('utf-8')} (retain=False)")
    return True


def dispatch_command(payload):
    """Validate one smarthome/cmd JSON payload like parse_command() +
    CommandDispatcher::dispatch() and return the (device, id, action,
    success) log tuple. Payload is raw bytes."""
    # ERR_PAYLOAD_BOUNDS -> logged as UNKNOWN/0/INVALID_JSON.
    if not payload or len(payload) > LOG_MAX_BYTES:
        return ("UNKNOWN", 0, "INVALID_JSON", False)

    try:
        doc = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return ("UNKNOWN", 0, "INVALID_JSON", False)  # ERR_JSON

    # ArduinoJson tolerates non-object documents; every field lookup then
    # yields null, so mirror that instead of failing as INVALID_JSON.
    if isinstance(doc, dict):
        device = doc.get("device")
        action = doc.get("action")
        id_ = doc.get("id")
        data = doc.get("data")
    else:
        device = action = id_ = data = None
    device_str = device if isinstance(device, str) else None
    action_str = action if isinstance(action, str) else None

    # ERR_INVALID_ID: strict integer in [0, 255].
    if not isinstance(id_, int) or isinstance(id_, bool) or not 0 <= id_ <= 255:
        return (device_str or "UNKNOWN", 0, action_str or "INVALID_FIELD", False)

    # ERR_INVALID_DATA: 'data' optional, must be null or an object.
    if data is not None and not isinstance(data, dict):
        return (device_str or "UNKNOWN", id_, action_str or "INVALID_FIELD", False)

    # ERR_MISSING_FIELD: required non-null string 'device' and 'action'.
    if device_str is None or action_str is None:
        return (device_str or "UNKNOWN", id_, action_str or "MISSING_FIELD", False)

    if device_str not in DEVICE_ACTIONS:
        return (device_str, id_, action_str, False)  # ERR_UNKNOWN_DEVICE

    if action_str not in DEVICE_ACTIONS[device_str]:
        return (device_str, id_, action_str, False)  # ERR_INVALID_ACTION

    # Valid parse, but the command must address the configured device id.
    if id_ != DEVICE_IDS[device_str]:
        return (device_str, id_, action_str, False)

    # DOOR CLOSE is logged as "CLOSE" (src/devices/actuators/door.cpp).
    return (device_str, id_, action_str, True)


def read_stdin_line():
    """Return one stripped stdin line, '' when nothing is ready, None on EOF."""
    if sys.stdin is None or sys.stdin.closed:
        return ""
    try:
        ready, _, _ = select.select([sys.stdin], [], [], 0)
    except (OSError, ValueError):
        return ""
    if not ready:
        return ""
    try:
        line = sys.stdin.readline()
    except (OSError, ValueError):
        return ""
    if line == "":
        return None  # EOF (pipe closed, /dev/null, detached stdin)
    return line.strip()


def handle_trigger(sock, timeout, line):
    """Run one interactive CLI trigger; return False only on quit."""
    trigger, *rest = line.split()
    trigger = trigger.upper()
    if trigger in ("QUIT", "EXIT"):
        return False
    if trigger == "MOTION_DETECTED":
        publish_log(sock, timeout, "MOTION_SENSOR", DEVICE_IDS["MOTION_SENSOR"],
                    "MOTION_DETECTED", True)
    elif trigger == "MOTION_CLEAR":
        publish_log(sock, timeout, "MOTION_SENSOR", DEVICE_IDS["MOTION_SENSOR"],
                    "MOTION_CLEAR", True)
    elif trigger == "RFID_TAG_DETECTED":
        tag = rest[0].upper() if rest else "DEADBEEF"
        result = rest[1].upper() if len(rest) > 1 else "GRANTED"
        if result not in ("GRANTED", "DENIED"):
            log(f"IGNORE RFID result {rest[1]!r} (use GRANTED or DENIED)")
            result = "GRANTED"
        data = {"tagId": tag, "tagLen": max(1, len(tag) // 2), "result": result}
        publish_log(sock, timeout, "RFID_READER", DEVICE_IDS["RFID_READER"],
                    "RFID_TAG_DETECTED", result == "GRANTED", data)
    elif trigger == "HELP":
        log("triggers: MOTION_DETECTED | MOTION_CLEAR | "
            "RFID_TAG_DETECTED [HEXUID] [GRANTED|DENIED] | QUIT")
    else:
        log(f"IGNORE unknown trigger {trigger!r} (try HELP)")
    return True


def run_device(args, contract, stack):
    connection = contract["connection"]
    will = connection["lastWill"]
    keep_alive = connection["keepAliveSec"]
    will_payload = json.dumps(will["payload"], separators=(",", ":")).encode("utf-8")
    sock = connect_broker(stack, args.host, args.port, args.client_id, args.timeout,
                          will={"topic": will["topic"], "payload": will_payload,
                                "retain": will.get("retain", False)},
                          keep_alive=keep_alive)

    # ONLINE + initial states, mirroring publishInitialStates() in src/main.cpp.
    publish_log(sock, args.timeout, "SYSTEM", 0, "ONLINE", True)
    publish_log(sock, args.timeout, "LIGHT", DEVICE_IDS["LIGHT"], "OFF", True)
    publish_log(sock, args.timeout, "DOOR", DEVICE_IDS["DOOR"], "CLOSE", True)
    publish_log(sock, args.timeout, "MOTION_SENSOR", DEVICE_IDS["MOTION_SENSOR"],
                "MOTION_CLEAR", True)
    subscribe_topic(sock, "smarthome/cmd", args.timeout)
    log(f"online as {args.client_id!r}; subscribed smarthome/cmd; "
        "LWT OFFLINE registered on smarthome/logs (retain=False)")

    last_seen = time.monotonic()
    try:
        while True:
            try:
                header, body = read_packet(sock, 0.25)
            except TimeoutError:
                header, body = None, None
            if header is not None:
                last_seen = time.monotonic()
                if (header & 0xF0) == 0x30:
                    topic, payload, _ = parse_publish(header, body)
                    log_tuple = dispatch_command(payload)
                    printable = payload.decode("utf-8", "replace")
                    device, id_, action, success = log_tuple
                    publish_log(sock, args.timeout, device, id_, action, success)
                    log(f"CMD smarthome/cmd {printable!r} -> "
                        f"{device}/{id_}/{action} success={success}")
            elif time.monotonic() - last_seen >= keep_alive / 2:
                send_ping(sock, args.timeout)
                last_seen = time.monotonic()

            line = read_stdin_line()
            if line is None:
                log("stdin closed (EOF) — continuing without interactive triggers")
                sys.stdin = None
            elif line and not handle_trigger(sock, args.timeout, line):
                raise KeyboardInterrupt  # QUIT trigger: graceful OFFLINE path
    except KeyboardInterrupt:
        log("Ctrl+C — publishing OFFLINE before DISCONNECT (contract §4.7)")
        publish_log(sock, args.timeout, "SYSTEM", 0, "OFFLINE", True)
        with suppress(OSError):
            send_packet(sock, 0xE0, b"", args.timeout)  # DISCONNECT


def replay_payload(item):
    """Normalize a replay entry payload to bytes (str or JSON object)."""
    payload = item["payload"]
    if isinstance(payload, str):
        return payload.encode("utf-8"), bool(item.get("retain", False))
    return (json.dumps(payload, separators=(",", ":")).encode("utf-8"),
            bool(item.get("retain", False)))


def run_replay(args, contract, stack):
    entries = json.loads(Path(args.replay).read_text(encoding="utf-8"))
    if not isinstance(entries, list):
        raise ValueError("Replay file must be a JSON list of {topic, payload} entries")
    client_id = f"fakereplay{uuid.uuid4().hex[:8]}"
    sock = connect_broker(stack, args.host, args.port, client_id, args.timeout)
    log(f"replaying {len(entries)} messages as {client_id!r}")
    for index, item in enumerate(entries, 1):
        topic = item["topic"]
        payload, retain = replay_payload(item)
        if topic == "smarthome/logs":
            # Contract v2.0.0: log entries are never retained and stay <= 192 B.
            if len(payload) > LOG_MAX_BYTES:
                log(f"SKIP replay[{index}] {topic}: payload exceeds {LOG_MAX_BYTES} bytes")
                continue
            retain = False
        delay = item.get("delay_ms", args.delay_ms) / 1000.0
        if delay:
            time.sleep(delay)
        publish(sock, topic, payload, retain, args.timeout)
        log(f"{index}/{len(entries)} {topic} {payload.decode('utf-8', 'replace')!r}"
            f" (retain={retain})")
    with suppress(OSError):
        send_packet(sock, 0xE0, b"", args.timeout)  # DISCONNECT
    log("replay finished")


def port_number(value):
    number = int(value)
    if not 1 <= number <= 65535:
        raise argparse.ArgumentTypeError("port must be between 1 and 65535")
    return number


def timeout_seconds(value):
    number = float(value)
    if not 0 < number < float("inf"):
        raise argparse.ArgumentTypeError("timeout must be a positive finite number")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", "--broker", dest="host", default="127.0.0.1",
                        help="broker address (default: 127.0.0.1)")
    parser.add_argument("--port", type=port_number, default=1883)
    parser.add_argument("--client-id", default="FakeESP32_Test",
                        help="device client id (default: FakeESP32_Test, never ESP32_SmartHome_Core)")
    parser.add_argument("--timeout", type=timeout_seconds, default=5.0, help="seconds per packet (default: 5)")
    parser.add_argument("--replay", type=Path, help="JSON trace file to replay instead of running live")
    parser.add_argument("--delay-ms", type=int, default=250,
                        help="default pacing between replayed messages in ms (default: 250)")
    args = parser.parse_args()

    try:
        contract = load_contract()
        with ExitStack() as stack:
            if args.replay:
                run_replay(args, contract, stack)
            else:
                run_device(args, contract, stack)
    except KeyboardInterrupt:
        log("interrupted")
        return 0
    except (OSError, MQTTError, ValueError, KeyError, TypeError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        if isinstance(exc, ConnectionRefusedError):
            print("Check that EMQX is running and MQTT TCP port 1883 is published.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
