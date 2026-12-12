#!/usr/bin/env python3
"""Golden-trace runner: one command, pass/fail battery for MQTT contract v2.0.0.

Speaks exclusively Contract v2.0.0 (docs/contracts/mqtt-contract.json):
- Commands: `smarthome/cmd` (JSON, QoS 0, retain=false)
- Logs:     `smarthome/logs` (JSON, QoS 0, retain=false)

Sim mode (default): starts scripts/fake_esp32.py as a subprocess and runs the
full battery — SYSTEM/ONLINE + initial device logs, valid LIGHT/DOOR commands,
invalid command rejections (DOOR/CLOSED, LIGHT/TOGGLE, wrong id, invalid JSON),
non-retained log verification, --replay mode (RFID v2 tagId/tagLen), graceful
shutdown (SYSTEM/OFFLINE before DISCONNECT), and broker LWT on hard kill.

Board mode (--board): runs the core battery against an already-connected ESP32
or manually started fake_esp32.py, plus prints a v2 hardware checklist.

--trace FILE: run the golden JSON command -> log steps from FILE.
--record FILE: record valid command -> log steps as a reusable golden trace.

Exit codes: 0 all checks passed, 1 at least one check failed, 2 environment error.
Uses only Python's standard library; reuses the wire helpers of fake_esp32.py.
"""

import argparse
from contextlib import ExitStack, suppress
from datetime import datetime
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import uuid

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from mqtt_wire import (  # noqa: E402
    MQTTError,
    connect_broker,
    encode_json,
    parse_publish,
    port_number,
    publish,
    read_packet,
    subscribe_many,
    subscribe_topic,
    timeout_seconds,
)

FAKE_DEVICE = SCRIPTS_DIR / "fake_esp32.py"
TOPIC_CMD = "smarthome/cmd"
TOPIC_LOGS = "smarthome/logs"


def say(message):
    stamp = datetime.now().strftime("%H:%M:%S")
    print(f"[{stamp}] [runner] {message}", flush=True)


class CheckFailure(Exception):
    """One battery check did not observe what contract v2.0.0 promised."""


def log_matches(found, expect):
    """Return True if (topic, payload_bytes, retain) matches expected v2 log dict."""
    topic, payload, retain = found
    if topic != TOPIC_LOGS or retain:
        return False
    try:
        doc = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False
    if not isinstance(doc, dict):
        return False

    for key in ("device", "id", "action", "success"):
        if key in expect and doc.get(key) != expect[key]:
            return False
    if "data" in expect and doc.get("data") != expect["data"]:
        return False
    return True


class Observer:
    """Subscriber socket waiting for matching v2 JSON publishes on smarthome/logs."""

    def __init__(self, stack, args, topics=(TOPIC_LOGS,)):
        client_id = f"goldenobs{uuid.uuid4().hex[:8]}"
        self.sock = connect_broker(stack, args.host, args.port, client_id, args.timeout)
        subscribe_many(self.sock, list(topics), args.timeout)

    def wait_for(self, predicate, window):
        deadline = time.monotonic() + window
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            try:
                header, body = read_packet(self.sock, remaining)
            except TimeoutError:
                return None
            parsed = parse_publish(header, body)
            if parsed and predicate(*parsed):
                return parsed

    def expect_log(self, name, expected_log, window):
        found = self.wait_for(lambda t, p, r: log_matches((t, p, r), expected_log), window)
        if found is None:
            raise CheckFailure(
                f"no non-retained {TOPIC_LOGS} matching {expected_log} within {window:g}s"
            )
        say(f"PASS {name}: {found[1].decode('utf-8', 'replace')} (retain={found[2]})")
        return found

    def expect_no_retained(self, name, window):
        found = self.wait_for(lambda t, p, r: t == TOPIC_LOGS and r, window)
        if found is not None:
            raise CheckFailure(
                f"unexpected retained publish on {TOPIC_LOGS}: {found[1].decode('utf-8', 'replace')!r}"
            )
        say(f"PASS {name}: 0 retained messages on {TOPIC_LOGS}")


class Checkbook:
    def __init__(self):
        self.results = []

    def run(self, name, check):
        try:
            check()
        except CheckFailure as exc:
            say(f"FAIL {name}: {exc}")
            self.results.append((name, False, str(exc)))
        except (OSError, MQTTError) as exc:
            say(f"FAIL {name}: transport error {exc}")
            self.results.append((name, False, f"transport error {exc}"))
        else:
            self.results.append((name, True, ""))

    def summary(self):
        total = len(self.results)
        passed = total - sum(1 for _, ok, _ in self.results if not ok)
        say(f"=== {passed}/{total} checks passed ===")
        for name, ok, detail in self.results:
            if not ok:
                print(f"  FAILED: {name}: {detail}")
        return 0 if passed == total and total else 1


def connect_as(stack, args, prefix, topics=()):
    sock = connect_broker(
        stack, args.host, args.port, f"{prefix}{uuid.uuid4().hex[:8]}", args.timeout
    )
    for topic in topics:
        subscribe_topic(sock, topic, args.timeout)
    return sock


def send_raw_command(sock, payload_bytes, timeout):
    publish(sock, TOPIC_CMD, payload_bytes, False, timeout)


def send_json_command(sock, cmd_obj, timeout):
    send_raw_command(sock, encode_json(cmd_obj), timeout)


def spawn_device(args):
    kwargs = {}
    if os.name == "nt":
        kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    return subprocess.Popen(
        [
            sys.executable,
            str(FAKE_DEVICE),
            "--host",
            args.host,
            "--port",
            str(args.port),
            "--client-id",
            args.client_id,
        ],
        **kwargs,
    )


def send_graceful_stop(device):
    if device.poll() is not None:
        return
    if os.name == "nt":
        device.send_signal(signal.CTRL_BREAK_EVENT)
    else:
        device.send_signal(signal.SIGINT)


def stop_device(device, graceful):
    if device.poll() is None:
        if graceful:
            with suppress(OSError, ValueError):
                send_graceful_stop(device)
            with suppress(subprocess.TimeoutExpired):
                device.wait(timeout=5)
        else:
            device.kill()
            with suppress(subprocess.TimeoutExpired):
                device.wait(timeout=5)
    if device.poll() is None:
        with suppress(Exception):
            device.kill()
            device.wait(timeout=3)


def command_expect(ctl, obs, args, cmd_payload, expected_log, label):
    """Send a JSON command (or raw bytes) to smarthome/cmd and await matching log."""
    raw = encode_json(cmd_payload) if isinstance(cmd_payload, dict) else cmd_payload
    for attempt in (1, 2):
        send_raw_command(ctl, raw, args.timeout)
        try:
            obs.expect_log(label, expected_log, args.window)
            return
        except CheckFailure:
            if attempt == 2:
                raise
            say(f"retrying {label} (QoS 0 delivery race)")


def run_trace_steps(stack, args, steps):
    book = Checkbook()
    with ExitStack() as stack2:
        ctl = connect_as(stack2, args, "goldenctl")
        obs = Observer(stack2, args, [TOPIC_LOGS])
        device = None
        try:
            if not args.board:
                device = spawn_device(args)
                obs.expect_log(
                    "trace bootstrap SYSTEM/ONLINE",
                    {"device": "SYSTEM", "id": 0, "action": "ONLINE", "success": True},
                    6.0,
                )

            for index, step in enumerate(steps, 1):
                send = step["send"]
                expect = step["expect"]
                if isinstance(send, dict):
                    label = f"trace[{index}] {send.get('device', 'RAW')} {send.get('action', '')}"
                    payload = send
                else:
                    label = f"trace[{index}] RAW"
                    payload = str(send).encode("utf-8")

                def check(s=payload, e=expect, lbl=label):
                    command_expect(ctl, obs, args, s, e, lbl)

                book.run(label, check)
        finally:
            if device is not None:
                stop_device(device, graceful=True)
    return book


def sim_battery(stack, args, record):
    book = Checkbook()
    device = None
    replay_dir = None
    try:
        with ExitStack() as stack2:
            ctl = connect_as(stack2, args, "goldenctl")
            # Subscribe BEFORE spawning device so non-retained ONLINE/startup logs are never missed.
            obs = Observer(stack2, args, [TOPIC_LOGS])
            device = spawn_device(args)

            book.run(
                "device announces SYSTEM/ONLINE (non-retained)",
                lambda: obs.expect_log(
                    "SYSTEM/ONLINE",
                    {"device": "SYSTEM", "id": 0, "action": "ONLINE", "success": True, "data": {}},
                    6.0,
                ),
            )

            valid_commands = [
                ("LIGHT", 1, "ON"),
                ("LIGHT", 1, "OFF"),
                ("DOOR", 1, "OPEN"),
                ("DOOR", 1, "CLOSE"),
            ]
            for dev_name, dev_id, action in valid_commands:
                cmd_obj = {"device": dev_name, "id": dev_id, "action": action, "data": {}}
                exp_log = {
                    "device": dev_name,
                    "id": dev_id,
                    "action": action,
                    "success": True,
                    "data": {},
                }
                label = f"cmd {dev_name}#{dev_id} {action} -> log success=true"

                def run_valid(c=cmd_obj, e=exp_log, lbl=label):
                    command_expect(ctl, obs, args, c, e, lbl)

                book.run(label, run_valid)
                if book.results[-1][1]:
                    record.append({"send": cmd_obj, "expect": exp_log})

            invalid_cases = [
                (
                    "reject DOOR CLOSED (state word, not command)",
                    {"device": "DOOR", "id": 1, "action": "CLOSED", "data": {}},
                    {"device": "DOOR", "id": 1, "action": "CLOSED", "success": False, "data": {}},
                ),
                (
                    "reject LIGHT TOGGLE (unsupported action)",
                    {"device": "LIGHT", "id": 1, "action": "TOGGLE", "data": {}},
                    {"device": "LIGHT", "id": 1, "action": "TOGGLE", "success": False, "data": {}},
                ),
                (
                    "reject wrong hardware id (LIGHT#99)",
                    {"device": "LIGHT", "id": 99, "action": "ON", "data": {}},
                    {"device": "LIGHT", "id": 99, "action": "ON", "success": False, "data": {}},
                ),
                (
                    "reject invalid JSON -> UNKNOWN/INVALID_JSON",
                    b"not-json",
                    {"device": "UNKNOWN", "id": 0, "action": "INVALID_JSON", "success": False, "data": {}},
                ),
            ]
            for label, bad_cmd, exp_fail in invalid_cases:

                def run_invalid(c=bad_cmd, e=exp_fail, lbl=label):
                    command_expect(ctl, obs, args, c, e, lbl)

                book.run(label, run_invalid)

            def verify_non_retained():
                fresh = Observer(stack2, args, [TOPIC_LOGS])
                fresh.expect_no_retained("smarthome/logs non-retained", 0.35)

            book.run("smarthome/logs has zero retained messages", verify_non_retained)

            def replay_v2_rfid():
                nonlocal replay_dir
                replay_dir = tempfile.mkdtemp(prefix="golden-replay-v2-")
                trace_file = Path(replay_dir) / "trace.json"
                rfid_log = {
                    "device": "RFID_READER",
                    "id": 1,
                    "action": "RFID_TAG_DETECTED",
                    "success": True,
                    "data": {"tagId": "C44E0307", "tagLen": 4},
                }
                trace_file.write_text(
                    json.dumps([{"topic": TOPIC_LOGS, "payload": rfid_log, "retain": False, "delay_ms": 0}]),
                    encoding="utf-8",
                )
                replay_proc = subprocess.Popen(
                    [
                        sys.executable,
                        str(FAKE_DEVICE),
                        "--host",
                        args.host,
                        "--port",
                        str(args.port),
                        "--replay",
                        str(trace_file),
                    ]
                )
                try:
                    obs.expect_log("replay RFID_TAG_DETECTED", rfid_log, 6.0)
                finally:
                    replay_proc.wait(timeout=10)

            book.run("replay mode re-publishes v2 RFID log", replay_v2_rfid)

            def clean_shutdown():
                send_graceful_stop(device)
                obs.expect_log(
                    "graceful shutdown SYSTEM/OFFLINE",
                    {"device": "SYSTEM", "id": 0, "action": "OFFLINE", "success": True, "data": {}},
                    4.0,
                )
                code = device.wait(timeout=5)
                if code != 0:
                    raise CheckFailure(f"fake_esp32 exited with code {code} after graceful stop")

            book.run("clean shutdown publishes SYSTEM/OFFLINE before DISCONNECT", clean_shutdown)

        # Separate device instance to verify broker LWT fires on abrupt kill
        with ExitStack() as stack3:
            obs2 = Observer(stack3, args, [TOPIC_LOGS])
            device2 = spawn_device(args)
            try:

                def lwt_on_kill():
                    obs2.expect_log(
                        "second device SYSTEM/ONLINE",
                        {"device": "SYSTEM", "id": 0, "action": "ONLINE", "success": True},
                        6.0,
                    )
                    device2.kill()
                    obs2.expect_log(
                        "broker LWT SYSTEM/OFFLINE after hard kill",
                        {"device": "SYSTEM", "id": 0, "action": "OFFLINE", "success": True, "data": {}},
                        4.0,
                    )
                    device2.wait(timeout=5)

                book.run("broker LWT fires non-retained SYSTEM/OFFLINE when device dies", lwt_on_kill)
            finally:
                stop_device(device2, graceful=False)
    finally:
        if device is not None:
            stop_device(device, graceful=True)
        if replay_dir:
            with suppress(OSError):
                Path(replay_dir).joinpath("trace.json").unlink(missing_ok=True)
                Path(replay_dir).rmdir()
    return book


def board_battery(stack, args):
    book = Checkbook()
    with ExitStack() as stack2:
        ctl = connect_as(stack2, args, "goldenctl")
        obs = Observer(stack2, args, [TOPIC_LOGS])
        for dev_name, dev_id, action in (
            ("LIGHT", 1, "ON"),
            ("LIGHT", 1, "OFF"),
            ("DOOR", 1, "OPEN"),
            ("DOOR", 1, "CLOSE"),
        ):
            cmd_obj = {"device": dev_name, "id": dev_id, "action": action, "data": {}}
            exp_log = {"device": dev_name, "id": dev_id, "action": action, "success": True, "data": {}}
            label = f"board {dev_name}#{dev_id} {action}"
            book.run(label, lambda c=cmd_obj, e=exp_log, lbl=label: command_expect(ctl, obs, args, c, e, lbl))

        bad_cmd = {"device": "DOOR", "id": 1, "action": "CLOSED", "data": {}}
        bad_exp = {"device": "DOOR", "id": 1, "action": "CLOSED", "success": False, "data": {}}
        book.run(
            "board rejects invalid DOOR CLOSED command",
            lambda: command_expect(ctl, obs, args, bad_cmd, bad_exp, "board reject DOOR CLOSED"),
        )
    print()
    say("manual board steps (contract v2.0.0, smarthome/logs):")
    say("  1. cut board power -> broker publishes LWT SYSTEM/OFFLINE (retain=false)")
    say("  2. power board again -> SYSTEM/ONLINE + initial LIGHT/DOOR/MOTION_SENSOR logs")
    say("  3. trigger PIR -> MOTION_SENSOR MOTION_DETECTED, then MOTION_CLEAR")
    say("  4. tap RFID card -> RFID_READER RFID_TAG_DETECTED with data.tagId (hex) & data.tagLen (bytes)")
    return book


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="broker address (default: 127.0.0.1)")
    parser.add_argument("--port", type=port_number, default=1883)
    parser.add_argument(
        "--board",
        action="store_true",
        help="test an already-connected device instead of spawning fake_esp32.py",
    )
    parser.add_argument(
        "--client-id",
        default="FakeESP32_Runner",
        help="device client id in sim mode (default: FakeESP32_Runner)",
    )
    parser.add_argument(
        "--trace",
        type=Path,
        help="run golden steps from FILE instead of the built-in battery",
    )
    parser.add_argument(
        "--record",
        type=Path,
        help="write valid command -> log conversation as a golden trace FILE",
    )
    parser.add_argument(
        "--timeout", type=timeout_seconds, default=5.0, help="seconds per MQTT packet (default: 5)"
    )
    parser.add_argument(
        "--window",
        type=timeout_seconds,
        default=1.5,
        help="seconds to wait for an expected log message (default: 1.5)",
    )
    args = parser.parse_args()

    try:
        with ExitStack() as stack:
            if args.trace:
                document = json.loads(args.trace.read_text(encoding="utf-8"))
                steps = document["steps"]
                say(
                    f"golden trace {args.trace.name}: {len(steps)} steps - "
                    f"{document.get('description', '')}"
                )
                book = run_trace_steps(stack, args, steps)
                return book.summary()

            record = []
            if not args.board:
                book = sim_battery(stack, args, record)
            else:
                book = board_battery(stack, args)

            if args.record and record:
                document = {
                    "contractVersion": "2.0.0",
                    "description": (
                        f"golden trace v2 recorded {datetime.now().isoformat(timespec='seconds')}"
                    ),
                    "steps": record,
                }
                args.record.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
                say(f"wrote {len(record)} steps to {args.record}")
            return book.summary()
    except (OSError, MQTTError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        if isinstance(exc, ConnectionRefusedError):
            print(
                "Check that EMQX is running and MQTT TCP port 1883 is published.",
                file=sys.stderr,
            )
        return 2
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        print(f"FAIL: bad golden trace file: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
