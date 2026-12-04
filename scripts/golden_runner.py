#!/usr/bin/env python3
"""Golden-trace runner: one command, pass/fail battery for the MQTT smart-home pipeline.

Contract v2.0.0 (docs/contracts/mqtt-contract.json): commands are JSON
documents on smarthome/cmd and every device observation is a compact JSON
log entry on smarthome/logs (<= 192 UTF-8 bytes, retain=False, shaped like
LogService::logAction in src/core/log_service.cpp).

Sim mode (default): starts scripts/fake_esp32.py as a subprocess and runs
the full battery - ONLINE announcement (the runner subscribes to
smarthome/logs before spawning the device, so the live SYSTEM ONLINE log
must be observed; the command-roundtrip fallback is board-mode only),
Light ON/OFF, Door OPEN/CLOSE, malformed / invalid-field / unknown-device
command rejection (success:false), PIR motion toggle via the fake device's
stdin triggers, an RFID tag event, the <= 192 B + retain=False invariants,
non-retained log readback, --replay support, clean Ctrl+C shutdown
(OFFLINE log before DISCONNECT) and the broker LWT OFFLINE log on SIGKILL.

Board mode (--board): runs the core battery against an already-connected
device (the real ESP32 or a manually started fake_esp32.py). Hardware-only
steps are printed as a manual checklist instead of being executed.

Exit codes: 0 all checks passed, 1 at least one check failed, 2 environment
error (broker unreachable, device never came online).

Uses only Python's standard library; reuses the wire helpers of fake_esp32.py.
"""

import argparse
import json
from contextlib import ExitStack, suppress
from datetime import datetime
from pathlib import Path
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import uuid

SCRIPTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS_DIR))

from fake_esp32 import (  # noqa: E402
    LOG_MAX_BYTES,
    MQTTError,
    connect_broker,
    log_payload,
    parse_publish,
    port_number,
    publish,
    read_packet,
    send_packet,
    timeout_seconds,
    utf8_field,
)

FAKE_DEVICE = SCRIPTS_DIR / "fake_esp32.py"
CMD_TOPIC = "smarthome/cmd"
LOG_TOPIC = "smarthome/logs"
LIGHT_ID = 1
DOOR_ID = 1

CMD_ALIAS = "--host"  # both --host and --broker are accepted on the CLI


def say(message):
    stamp = datetime.now().strftime("%H:%M:%S")
    print(f"[{stamp}] [runner] {message}", flush=True)


def subscribe_many(sock, topics, timeout):
    """Subscribe every filter in one SUBSCRIBE packet so the SUBACK cannot
    interleave with retained deliveries (which would desync the stream)."""
    packet_id = 1
    body = struct.pack("!H", packet_id)
    for topic in topics:
        body += utf8_field(topic) + b"\x00"
    send_packet(sock, 0x82, body, timeout)
    header, ack = read_packet(sock, timeout)
    expected = struct.pack("!H", packet_id) + b"\x00" * len(topics)
    if header != 0x90 or ack != expected:
        raise MQTTError(f"Expected SUBACK for {len(topics)} filters; got 0x{header:02x}, {ack!r}")


class CheckFailure(Exception):
    """One battery check did not observe what the contract promised."""


def parse_log(payload):
    """Decode one smarthome/logs payload into its JSON object, or None."""
    try:
        document = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return document if isinstance(document, dict) else None


def log_matches(payload, criteria):
    """True when the payload is a JSON object satisfying every criterion.

    Criteria keys: device, id, action, success, data (exact match on the
    given fields; data compares deep-equal when provided)."""
    document = parse_log(payload)
    if document is None:
        return False
    if "device" in criteria and document.get("device") != criteria["device"]:
        return False
    if "id" in criteria and document.get("id") != criteria["id"]:
        return False
    if "action" in criteria and document.get("action") != criteria["action"]:
        return False
    if "success" in criteria and document.get("success") is not criteria["success"]:
        return False
    if "data" in criteria and document.get("data") != criteria["data"]:
        return False
    return True


def describe_log(criteria):
    return log_payload(criteria.get("device", "?"), criteria.get("id", "?"),
                       criteria.get("action", "?"), criteria.get("success", "?"),
                       criteria.get("data", {}))


class Observer:
    """A subscriber socket that waits for a matching smarthome/logs publish."""

    def __init__(self, stack, args, topics):
        client_id = f"goldenobs{uuid.uuid4().hex[:8]}"
        self.sock = connect_broker(stack, args.host, args.port, client_id, args.timeout)
        subscribe_many(self.sock, topics, args.timeout)
        self.seen = []  # every (topic, payload, retain) received, for invariant checks

    def wait_for(self, predicate, window):
        """Return the first (topic, payload, retain) matching predicate, else None."""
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
            if parsed:
                self.seen.append(parsed)
                if predicate(*parsed):
                    return parsed

    def expect_log(self, name, criteria, window):
        """Wait for a matching log entry and enforce the <= 192 B / retain=False
        contract invariants on the matched message."""
        found = self.wait_for(
            lambda t, p, r: t == LOG_TOPIC and log_matches(p, criteria), window
        )
        if found is None:
            raise CheckFailure(
                f"no PUBLISH {LOG_TOPIC} {describe_log(criteria)} within {window:g}s"
            )
        topic, payload, retain = found
        assert_log_invariants(name, topic, payload, retain)
        say(f"PASS {name}: observed {LOG_TOPIC} {payload.decode('utf-8')} (retain={retain})")
        return parse_log(payload)

    def expect_silence(self, name, topic, window):
        found = self.wait_for(lambda t, p, r: t == topic, window)
        if found is not None:
            raise CheckFailure(
                f"unexpected PUBLISH {topic}={found[1].decode('utf-8', 'replace')!r}"
            )
        say(f"PASS {name}: {topic} stayed silent for {window:g}s")


def assert_log_invariants(name, topic, payload, retain):
    if topic != LOG_TOPIC:
        raise CheckFailure(f"{name}: expected topic {LOG_TOPIC}, got {topic!r}")
    if retain:
        raise CheckFailure(f"{name}: log entry was published with retain=True")
    size = len(payload)
    if size > LOG_MAX_BYTES:
        raise CheckFailure(f"{name}: log payload is {size} bytes (contract limit {LOG_MAX_BYTES})")
    if parse_log(payload) is None:
        raise CheckFailure(f"{name}: log payload is not valid JSON")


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
        subscribe_many(sock, [topic], args.timeout)
    return sock


def clear_retained(stack, args):
    """Contract v2.0.0 keeps smarthome/logs non-retained; clear any stale
    retained payload (e.g. left by an older v1 device) so subscribers only
    see live messages."""
    janitor = connect_as(stack, args, "goldenjan")
    publish(janitor, LOG_TOPIC, b"", True, args.timeout)
    with suppress(OSError):
        send_packet(janitor, 0xE0, b"", args.timeout)


def send_command(sock, command, timeout):
    """Publish one JSON command on smarthome/cmd (compact, retain=False)."""
    payload = json.dumps(command, separators=(",", ":")).encode("utf-8")
    publish(sock, CMD_TOPIC, payload, False, timeout)


def spawn_device(args):
    return subprocess.Popen(
        [
            sys.executable,
            str(FAKE_DEVICE),
            CMD_ALIAS,
            args.host,
            "--port",
            str(args.port),
            "--client-id",
            args.client_id,
        ],
        stdin=subprocess.PIPE,
    )


def trigger_device(device, line):
    """Feed one interactive stdin trigger to the fake device (sim mode)."""
    if device.stdin is None or device.stdin.closed:
        raise CheckFailure("fake device stdin is not available for triggers")
    device.stdin.write((line + "\n").encode("utf-8"))
    device.stdin.flush()


def stop_device(device, graceful):
    for stream in (device.stdin,):
        if stream is not None and not stream.closed:
            with suppress(Exception):
                stream.close()
    if device.poll() is None:
        device.send_signal(signal.SIGINT if graceful else signal.SIGKILL)
        with suppress(subprocess.TimeoutExpired):
            device.wait(timeout=5)
    if device.poll() is None:
        with suppress(Exception):
            device.kill()


def command_expect(ctl, obs, args, command, criteria):
    """Send a command and wait for its success log, retrying once.

    QoS 0 has no delivery guarantee: if the command outruns the device's
    SUBSCRIBE (fresh device, startup race) the broker drops it silently.
    One resend keeps the check about mapping, not about timing."""
    label = describe_log(criteria)
    for attempt in (1, 2):
        send_command(ctl, command, args.timeout)
        try:
            obs.expect_log(f"{CMD_TOPIC} {json.dumps(command, separators=(',', ':'))} -> {label}",
                           criteria, args.window)
            return
        except CheckFailure:
            if attempt == 2:
                raise
            say(f"retrying {json.dumps(command, separators=(',', ':'))} (QoS 0 delivery race)")


def run_battery_core(stack, args, book, device=None, observer=None, strict_online=False):
    """Checks shared by sim and board mode (everything reachable by command).

    observer: an already-created Observer (sim mode passes one that was
    subscribed to smarthome/logs BEFORE the device was spawned, so the live
    ONLINE announcement cannot be missed).
    strict_online: when the ONLINE announcement is missed, fail the check
    instead of falling back to a command round-trip (sim mode). Board mode
    keeps the fallback because its device connected before the runner."""
    with ExitStack() as stack2:
        ctl = connect_as(stack2, args, "goldenctl")
        if observer is None:
            obs = Observer(stack2, args, [LOG_TOPIC])
        else:
            obs = observer
            stack2.callback(obs.sock.close)

        def online():
            criteria = {"device": "SYSTEM", "id": 0, "action": "ONLINE", "success": True}
            found = obs.wait_for(
                lambda t, p, r: t == LOG_TOPIC and log_matches(p, criteria), 6.0
            )
            if found is not None:
                assert_log_invariants("device announces ONLINE", *found)
                document = parse_log(found[1])
                if document.get("data") != {}:
                    raise CheckFailure("ONLINE log data must be {}")
                say(f"PASS device announces ONLINE: observed smarthome/logs "
                    f"{found[1].decode('utf-8')} (retain={found[2]})")
                return
            if strict_online:
                raise CheckFailure(
                    "no live SYSTEM ONLINE announcement on smarthome/logs within 6.0s "
                    "(sim mode subscribes before spawning the device, so the "
                    "announcement must be observed, not inferred)"
                )
            # The announcement is non-retained (contract v2.0.0), so a runner
            # subscribing after an already-connected board cannot read it back.
            # Prove device connectivity with a command round-trip instead.
            say("ONLINE announcement not observed (device connected before the runner "
                "subscribed; v2 logs are non-retained) - proving liveness via command round-trip")
            command_expect(ctl, obs, args,
                           {"device": "LIGHT", "id": LIGHT_ID, "action": "ON", "data": {}},
                           {"device": "LIGHT", "id": LIGHT_ID, "action": "ON", "success": True})
        book.run(
            "device announces ONLINE" if strict_online
            else "device is reachable (ONLINE announcement or command round-trip)",
            online,
        )

        for command, criteria in (
            ({"device": "LIGHT", "id": LIGHT_ID, "action": "ON", "data": {}},
             {"device": "LIGHT", "id": LIGHT_ID, "action": "ON", "success": True}),
            ({"device": "LIGHT", "id": LIGHT_ID, "action": "OFF", "data": {}},
             {"device": "LIGHT", "id": LIGHT_ID, "action": "OFF", "success": True}),
            ({"device": "DOOR", "id": DOOR_ID, "action": "OPEN", "data": {}},
             {"device": "DOOR", "id": DOOR_ID, "action": "OPEN", "success": True}),
            ({"device": "DOOR", "id": DOOR_ID, "action": "CLOSE", "data": {}},
             {"device": "DOOR", "id": DOOR_ID, "action": "CLOSE", "success": True}),
        ):
            book.run(
                f"{CMD_TOPIC} {command['device']} {command['action']} -> "
                f"{criteria['device']}/{criteria['id']}/{criteria['action']} success:true",
                lambda c=command, cr=criteria: command_expect(ctl, obs, args, c, cr),
            )

        def malformed():
            publish(ctl, CMD_TOPIC, b"{not valid json", False, args.timeout)
            obs.expect_log(
                "malformed command -> UNKNOWN/0/INVALID_JSON success:false",
                {"device": "UNKNOWN", "id": 0, "action": "INVALID_JSON", "success": False},
                args.window,
            )
        book.run("malformed JSON command logs UNKNOWN/0/INVALID_JSON success:false", malformed)

        def invalid_field():
            # 'id' out of range [0, 255] -> id 0 + success:false (INVALID_FIELD).
            send_command(ctl, {"device": "LIGHT", "id": 300, "action": "ON", "data": {}},
                         args.timeout)
            document = obs.expect_log(
                "out-of-range id -> success:false",
                {"device": "LIGHT", "id": 0, "success": False}, args.window,
            )
            if document.get("action") != "INVALID_FIELD" and document.get("action") != "ON":
                raise CheckFailure(f"unexpected action {document.get('action')!r}")
        book.run("invalid id command logs success:false", invalid_field)

        def unknown_device():
            send_command(ctl, {"device": "TV", "id": 1, "action": "ON", "data": {}},
                         args.timeout)
            obs.expect_log(
                "unknown device -> success:false",
                {"device": "TV", "id": 1, "action": "ON", "success": False}, args.window,
            )
        book.run("unknown device command logs success:false", unknown_device)

        if device is not None:
            run_sensor_checks(device, obs, args, book)
        else:
            print()
            say("manual board steps (not automated):")
            say("  1. trigger the PIR -> smarthome/logs MOTION_SENSOR MOTION_DETECTED, then MOTION_CLEAR")
            say("  2. tap a known card -> RFID_READER RFID_TAG_DETECTED with data.tagId/tagLen/result")
            say("  3. cut board power or unplug Ethernet -> broker LWT OFFLINE log on smarthome/logs")
    return book, obs


def run_sensor_checks(device, obs, args, book):
    """PIR motion toggle + RFID tag event via the fake device's stdin triggers."""

    def motion_toggle():
        for trigger, action in (("MOTION_DETECTED", "MOTION_DETECTED"),
                                ("MOTION_CLEAR", "MOTION_CLEAR")):
            trigger_device(device, trigger)
            obs.expect_log(
                f"stdin trigger {trigger}",
                {"device": "MOTION_SENSOR", "id": 1, "action": action, "success": True},
                args.window,
            )
    book.run("PIR motion toggle via stdin triggers (MOTION_DETECTED/MOTION_CLEAR)", motion_toggle)

    def rfid_event():
        trigger_device(device, "RFID_TAG_DETECTED DEADBEEF")
        document = obs.expect_log(
            "stdin trigger RFID_TAG_DETECTED DEADBEEF",
            {"device": "RFID_READER", "id": 1, "action": "RFID_TAG_DETECTED", "success": True},
            args.window,
        )
        data = document.get("data")
        if not isinstance(data, dict) or data.get("tagId") != "DEADBEEF" \
                or data.get("tagLen") != 4 or data.get("result") != "GRANTED":
            raise CheckFailure(f"unexpected RFID data: {data!r}")
    book.run("RFID tag event via stdin trigger (data.tagId/tagLen/result)", rfid_event)


def run_invariant_check(obs, args, book):
    """Contract invariants over every smarthome/logs message the run observed."""

    def invariants():
        if not obs.seen:
            raise CheckFailure("no smarthome/logs traffic was observed at all")
        for topic, payload, retain in obs.seen:
            assert_log_invariants("observed traffic", topic, payload, retain)
        say(f"PASS all {len(obs.seen)} observed log entries are valid JSON, "
            f"<= {LOG_MAX_BYTES} bytes, retain=False")
    book.run("every smarthome/logs entry is compact JSON <= 192 bytes, retain=False", invariants)


def sim_battery(stack, args):
    book = Checkbook()
    # Subscribe to smarthome/logs BEFORE spawning the device: the ONLINE
    # announcement is non-retained (contract v2.0.0), so a subscriber that
    # joins after the device published it would miss the log and silently
    # degrade this assertion to a command round-trip. The runner owns the
    # device in sim mode, so it can strictly require the live announcement.
    obs = Observer(stack, args, [LOG_TOPIC])
    device = spawn_device(args)
    replay_dir = None
    try:
        book, core_obs = run_battery_core(stack, args, book, device=device,
                                          observer=obs, strict_online=True)
        run_invariant_check(core_obs, args, book)

        with ExitStack() as stack2:
            obs = Observer(stack2, args, [LOG_TOPIC])

            def not_retained():
                # A fresh subscriber must receive nothing: logs are retain=False.
                obs.expect_silence("non-retained log readback", LOG_TOPIC, args.window)
            book.run("smarthome/logs is not retained (fresh subscriber sees silence)", not_retained)

            def replay():
                nonlocal replay_dir
                replay_dir = tempfile.mkdtemp(prefix="golden-replay-")
                trace_file = Path(replay_dir) / "trace.json"
                trace_entry = {"device": "SYSTEM", "id": 0, "action": "ONLINE",
                               "success": True, "data": {}}
                trace_file.write_text(
                    json.dumps([{"topic": LOG_TOPIC, "payload": trace_entry}]),
                    encoding="utf-8",
                )
                replay_proc = subprocess.Popen(
                    [
                        sys.executable,
                        str(FAKE_DEVICE),
                        CMD_ALIAS,
                        args.host,
                        "--port",
                        str(args.port),
                        "--replay",
                        str(trace_file),
                    ]
                )
                try:
                    found = obs.wait_for(
                        lambda t, p, r: t == LOG_TOPIC and log_matches(
                            p, {"device": "SYSTEM", "action": "ONLINE"}), 6.0
                    )
                finally:
                    replay_proc.wait(timeout=10)
                if found is None:
                    raise CheckFailure("--replay did not publish the recorded message")
                assert_log_invariants("replay", *found)
                say("PASS replay mode: recorded message re-published (retain=False)")
            book.run("replay mode re-publishes a recorded trace", replay)

            def clean_shutdown():
                device.send_signal(signal.SIGINT)
                obs.expect_log(
                    "Ctrl+C publishes OFFLINE",
                    {"device": "SYSTEM", "id": 0, "action": "OFFLINE", "success": True}, 4.0,
                )
                code = device.wait(timeout=5)
                if code != 0:
                    raise CheckFailure(f"fake_esp32 exited with code {code} after Ctrl+C")
            book.run("clean shutdown publishes OFFLINE before DISCONNECT", clean_shutdown)

        with ExitStack() as stack3:
            obs2 = Observer(stack3, args, [LOG_TOPIC])
            device2 = spawn_device(args)
            try:
                def lwt():
                    found = obs2.wait_for(
                        lambda t, p, r: t == LOG_TOPIC and log_matches(
                            p, {"device": "SYSTEM", "action": "ONLINE"}), 6.0
                    )
                    if found is None:
                        raise CheckFailure("second device never came online")
                    device2.send_signal(signal.SIGKILL)
                    obs2.expect_log(
                        "broker LWT after SIGKILL",
                        {"device": "SYSTEM", "id": 0, "action": "OFFLINE", "success": True}, 4.0,
                    )
                    device2.wait(timeout=5)
                book.run("broker LWT fires OFFLINE when device dies (retain=False)", lwt)
            finally:
                stop_device(device2, graceful=False)
    finally:
        stop_device(device, graceful=True)
        if replay_dir:
            with suppress(OSError):
                Path(replay_dir).joinpath("trace.json").unlink(missing_ok=True)
                Path(replay_dir).rmdir()
    return book


def board_battery(stack, args):
    book = Checkbook()
    _, core_obs = run_battery_core(stack, args, book)
    run_invariant_check(core_obs, args, book)
    return book


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", "--broker", dest="host", default="127.0.0.1",
                        help="broker address (default: 127.0.0.1)")
    parser.add_argument("--port", type=port_number, default=1883)
    parser.add_argument("--board", action="store_true",
                        help="test an already-connected device instead of spawning fake_esp32.py")
    parser.add_argument("--client-id", default="FakeESP32_Runner",
                        help="device client id in sim mode (default: FakeESP32_Runner)")
    parser.add_argument("--keep-state", action="store_true",
                        help="do not clear stale retained smarthome/logs state before/after a sim run")
    parser.add_argument("--timeout", type=timeout_seconds, default=5.0,
                        help="seconds per MQTT packet (default: 5)")
    parser.add_argument("--window", type=timeout_seconds, default=1.5,
                        help="seconds to wait for an expected message (default: 1.5)")
    args = parser.parse_args()

    try:
        with ExitStack() as stack:
            if args.board:
                say("board mode: testing an already-connected device")
                book = board_battery(stack, args)
            else:
                if not args.keep_state:
                    say("clearing stale retained smarthome/logs state")
                    clear_retained(stack, args)
                book = sim_battery(stack, args)
                if not args.keep_state:
                    say("clearing retained smarthome/logs state left by the run")
                    clear_retained(stack, args)
            return book.summary()
    except (OSError, MQTTError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        if isinstance(exc, ConnectionRefusedError):
            print("Check that EMQX is running and MQTT TCP port 1883 is published.", file=sys.stderr)
        return 2
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
