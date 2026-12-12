#!/usr/bin/env python3
"""Periodically toggle the relay (LIGHT) and servo (DOOR) via MQTT.

Publishes compact JSON commands to `smarthome/cmd` (contract v2.0.0, §2):
- LIGHT id 1: ON <-> OFF every interval (default 1 s),
- DOOR  id 1: OPEN <-> CLOSE every interval (default 1 s).

Commands are QoS 0, retain false. Ctrl+C publishes DISCONNECT and exits.
Uses only Python's standard library via scripts/mqtt_wire.py.
"""

import argparse
from contextlib import ExitStack, suppress
from datetime import datetime
from pathlib import Path
import sys
import time

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from mqtt_wire import (  # noqa: E402
    MQTTError,
    connect_broker,
    encode_json,
    port_number,
    positive_int,
    publish,
    send_packet,
    timeout_seconds,
    validate_client_id,
)

TOPIC_CMD = "smarthome/cmd"


def command(device, device_id, action):
    return encode_json({"device": device, "id": device_id, "action": action, "data": {}})


def log(message):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {message}", flush=True)


def run(args, sock):
    log(
        f"connected to {args.host}:{args.port} as {args.client_id!r}; "
        f"toggling LIGHT and DOOR on {TOPIC_CMD} every {args.interval:g}s"
        + (f" for {args.count} ticks" if args.count else " until Ctrl+C")
    )

    light_payloads = (command("LIGHT", args.light_id, "ON"), command("LIGHT", args.light_id, "OFF"))
    door_payloads = (command("DOOR", args.door_id, "OPEN"), command("DOOR", args.door_id, "CLOSE"))

    next_tick = time.monotonic()
    tick = 0
    while True:
        if args.count and tick >= args.count:
            log(f"finished {args.count} ticks")
            break
        light_payload = light_payloads[tick % 2]
        door_payload = door_payloads[tick % 2]
        publish(sock, TOPIC_CMD, light_payload, False, args.timeout)
        publish(sock, TOPIC_CMD, door_payload, False, args.timeout)
        log(f"tick {tick}: {light_payload.decode()} | {door_payload.decode()}")
        tick += 1
        next_tick += args.interval
        delay = next_tick - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        elif delay < -args.interval:
            next_tick = time.monotonic()  # fell far behind (suspended); resync


def positive_interval(value):
    number = float(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("interval must be positive")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="broker address (default: 127.0.0.1)")
    parser.add_argument("--port", type=port_number, default=1883)
    parser.add_argument(
        "--client-id",
        default="PeriodicToggle_Test",
        help="client id; must never be ESP32_SmartHome_Core",
    )
    parser.add_argument(
        "--interval",
        type=positive_interval,
        default=1.0,
        help="seconds between toggles (default: 1)",
    )
    parser.add_argument(
        "--count",
        type=int,
        default=0,
        help="stop after this many ticks; 0 runs forever (default: 0)",
    )
    parser.add_argument("--light-id", type=positive_int, default=1, help="LIGHT device id (default: 1)")
    parser.add_argument("--door-id", type=positive_int, default=1, help="DOOR device id (default: 1)")
    parser.add_argument(
        "--timeout", type=timeout_seconds, default=5.0, help="seconds per packet (default: 5)"
    )
    args = parser.parse_args()

    try:
        validate_client_id(args.client_id)
        with ExitStack() as stack:
            sock = connect_broker(stack, args.host, args.port, args.client_id, args.timeout)
            try:
                run(args, sock)
            finally:
                with suppress(OSError):
                    send_packet(sock, 0xE0, b"", args.timeout)  # DISCONNECT
    except KeyboardInterrupt:
        log("Ctrl+C — disconnecting")
        return 0
    except (OSError, MQTTError, TimeoutError, ValueError) as exc:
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
