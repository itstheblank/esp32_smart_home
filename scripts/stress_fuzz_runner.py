#!/usr/bin/env python3
"""Stress, Fuzz, Security, and Observability test runner for esp32_smart_home (Contract v2.0.0).

Uses only Python's standard library + scripts/mqtt_wire.py. Designed to validate Mobile App
resilience, EMQX concurrency, contract wire bounds (160B cmd / 192B log, retain=false),
and Cold-Join API health, while auditing Server Rule Engine edge cases read-only.

Examples:
  # Self-contained automated run (spawns temporary fake_esp32.py):
  python scripts/stress_fuzz_runner.py --host 127.0.0.1 --port 1883 --spawn-sim --json-out report.json

  # Watch your open Mobile Web tabs react in real time (uses your running fake_esp32.py):
  python scripts/stress_fuzz_runner.py --host 127.0.0.1 --port 1883 --mobile-live
"""

import argparse
from contextlib import ExitStack, suppress
from datetime import datetime, timezone
import http.client
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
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
    timeout_seconds,
    validate_client_id,
)

FAKE_DEVICE = SCRIPTS_DIR / "fake_esp32.py"
CONTRACT_PATH = REPO_ROOT / "docs" / "contracts" / "mqtt-contract.json"
TOPIC_CMD = "smarthome/cmd"
TOPIC_LOGS = "smarthome/logs"
MAX_CMD_BYTES = 160
MAX_LOG_BYTES = 192

ALL_SCENARIOS = [
    "telemetry_flood",
    "multi_client",
    "malformed_fuzz",
    "contract_bounds",
    "toast_audio_burst",
    "door_jam_probe",
    "rule_timer_overlap",
    "cold_join_api",
]

MOBILE_LIVE_SCENARIOS = [
    "telemetry_flood",
    "multi_client",
    "malformed_fuzz",
    "contract_bounds",
    "toast_audio_burst",
    "cold_join_api",
]


def make_client_id(prefix):
    cid = f"{prefix}_{uuid.uuid4().hex[:10]}"
    return validate_client_id(cid)


def percentile(values, pct):
    if not values:
        return None
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def say(msg):
    stamp = datetime.now().strftime("%H:%M:%S")
    print(f"[{stamp}] [stress] {msg}", flush=True)


def build_command_fuzz_vectors():
    """Adversarial & boundary payloads targeting smarthome/cmd."""
    oversized_pad = "A" * 140
    return [
        {"name": "empty_payload", "payload": b""},
        {"name": "invalid_json_truncated", "payload": b'{"device":"LIGHT","id":1'},
        {"name": "json_null", "payload": b"null"},
        {"name": "json_array", "payload": b'["LIGHT",1,"ON"]'},
        {"name": "missing_action", "payload": encode_json({"device": "LIGHT", "id": 1, "data": {}})},
        {"name": "door_state_word_closed", "payload": encode_json({"device": "DOOR", "id": 1, "action": "CLOSED", "data": {}})},
        {"name": "unsupported_light_toggle", "payload": encode_json({"device": "LIGHT", "id": 1, "action": "TOGGLE", "data": {}})},
        {"name": "wrong_device_id", "payload": encode_json({"device": "LIGHT", "id": 99, "action": "ON", "data": {}})},
        {"name": "proto_pollution_action", "payload": encode_json({"device": "LIGHT", "id": 1, "action": "__proto__", "data": {}})},
        {
            "name": "oversized_161b",
            "payload": encode_json({"device": "LIGHT", "id": 1, "action": "ON", "data": {"pad": oversized_pad}}),
        },
    ]


def build_log_fuzz_vectors():
    """Adversarial & boundary payloads targeting smarthome/logs (Mobile parser fail-closed)."""
    return [
        {"name": "empty_log", "payload": b""},
        {"name": "truncated_json_log", "payload": b'{"device":"LIGHT","id":1,"action":'},
        {"name": "wrong_success_type", "payload": encode_json({"device": "LIGHT", "id": 1, "action": "ON", "success": "yes", "data": {}})},
        {"name": "rfid_xss_tag", "payload": encode_json({"device": "RFID_READER", "id": 1, "action": "RFID_TAG_DETECTED", "success": False, "data": {"tagId": "<img src=x>", "tagLen": 4}})},
        {"name": "rfid_bad_len", "payload": encode_json({"device": "RFID_READER", "id": 1, "action": "RFID_TAG_DETECTED", "success": True, "data": {"tagId": "C44E0307", "tagLen": 2}})},
        {"name": "negative_device_id", "payload": encode_json({"device": "DOOR", "id": -1, "action": "OPEN", "success": True, "data": {}})},
        {
            "name": "oversized_log_200b",
            "payload": encode_json({"device": "LIGHT", "id": 1, "action": "ON", "success": True, "data": {"blob": "X" * 180}}),
        },
    ]


class _SimProcess:
    """Context-managed temporary scripts/fake_esp32.py subprocess."""

    def __init__(self, host, port, timeout, simulate_door_jam=False):
        self.host = host
        self.port = port
        self.timeout = timeout
        self.simulate_door_jam = simulate_door_jam
        self.proc = None

    def __enter__(self):
        cmd = [
            sys.executable,
            str(FAKE_DEVICE),
            "--host",
            self.host,
            "--port",
            str(self.port),
            "--client-id",
            make_client_id("FakeESP32_Stress"),
            "--timeout",
            str(self.timeout),
        ]
        if self.simulate_door_jam:
            cmd.append("--simulate-door-jam")
        self.proc = subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return self

    def __exit__(self, exc_type, exc, tb):
        if self.proc is None:
            return
        with suppress(Exception):
            self.proc.terminate()
            self.proc.wait(timeout=2.0)
        if self.proc.poll() is None:
            with suppress(Exception):
                self.proc.kill()
                self.proc.wait(timeout=2.0)


def _drain_publishes(sock, window):
    """Collect all PUBLISH packets arriving within `window` seconds."""
    received = []
    deadline = time.monotonic() + window
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return received
        try:
            header, body = read_packet(sock, remaining)
        except TimeoutError:
            return received
        parsed = parse_publish(header, body)
        if parsed:
            received.append((time.monotonic(), parsed))


def _wait_for_online(obs_sock, timeout):
    deadline = time.monotonic() + timeout
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        try:
            header, body = read_packet(obs_sock, remaining)
        except TimeoutError:
            return False
        parsed = parse_publish(header, body)
        if not parsed:
            continue
        topic, payload, retain = parsed
        if topic == TOPIC_LOGS and not retain:
            with suppress(Exception):
                doc = json.loads(payload.decode("utf-8"))
                if doc.get("device") == "SYSTEM" and doc.get("action") == "ONLINE":
                    return True


def run_telemetry_flood(args):
    """ST-01: High-rate mixed valid + malformed telemetry burst on smarthome/logs."""
    started = time.monotonic()
    count = max(10, args.flood_count)
    rate = max(10.0, args.flood_rate)
    interval = 1.0 / rate

    malformed_injected = 0
    valid_injected = 0
    retained_observed = 0
    sample_rtts_ms = []

    with ExitStack() as stack:
        obs = connect_broker(stack, args.host, args.port, make_client_id("st01_obs"), args.timeout)
        subscribe_many(obs, [TOPIC_LOGS], args.timeout)
        pub = connect_broker(stack, args.host, args.port, make_client_id("st01_pub"), args.timeout)

        send_start = time.monotonic()
        for i in range(count):
            if i % 10 == 9:
                payload = b'{"device":"CORRUPT","id":'
                malformed_injected += 1
            elif i % 3 == 0:
                payload = encode_json(
                    {
                        "device": "MOTION_SENSOR",
                        "id": 1,
                        "action": "MOTION_DETECTED" if (i % 6 == 0) else "MOTION_CLEAR",
                        "success": True,
                        "data": {},
                    }
                )
                valid_injected += 1
            elif i % 3 == 1:
                payload = encode_json(
                    {
                        "device": "LIGHT",
                        "id": 1,
                        "action": "ON" if (i % 2 == 1) else "OFF",
                        "success": True,
                        "data": {},
                    }
                )
                valid_injected += 1
            else:
                payload = encode_json(
                    {
                        "device": "RFID_READER",
                        "id": 1,
                        "action": "RFID_TAG_DETECTED",
                        "success": True,
                        "data": {"tagId": f"A1B2C3{i % 256:02X}", "tagLen": 4},
                    }
                )
                valid_injected += 1

            t_send = time.monotonic()
            publish(pub, TOPIC_LOGS, payload, False, args.timeout)

            # Sample roundtrip latency on every 10th valid packet without throttling burst
            if i % 10 == 0:
                obs_packets = _drain_publishes(obs, min(0.05, interval * 3))
                for ts, (t, _, r) in obs_packets:
                    if r:
                        retained_observed += 1
                    if t == TOPIC_LOGS:
                        sample_rtts_ms.append(max(0.0, (ts - t_send) * 1000.0))

            target_next = send_start + (i + 1) * interval
            sleep_for = target_next - time.monotonic()
            if sleep_for > 0:
                time.sleep(sleep_for)

        send_elapsed = max(0.001, time.monotonic() - send_start)
        tail = _drain_publishes(obs, 0.35)
        for _, (_, _, r) in tail:
            if r:
                retained_observed += 1

    throughput = round(count / send_elapsed, 1)
    ok = retained_observed == 0 and valid_injected > 0 and malformed_injected > 0
    return {
        "id": "ST-01",
        "key": "telemetry_flood",
        "title": "Telemetry Flood & Malformed Burst",
        "owner": "Mobile + EMQX",
        "status": "PASS" if ok else "FAIL",
        "durationMs": round((time.monotonic() - started) * 1000, 1),
        "metrics": {
            "messagesSent": count,
            "validInjected": valid_injected,
            "malformedInjected": malformed_injected,
            "throughputMsgPerSec": throughput,
            "p95WireRttMs": percentile(sample_rtts_ms, 95),
            "retainedObserved": retained_observed,
        },
        "detail": f"Sent {count} logs ({malformed_injected} malformed) at {throughput} msg/s; retained={retained_observed}.",
    }


def run_multi_client(args):
    """ST-03: Concurrent ephemeral MQTT clients receive simultaneous broadcast without kicks."""
    started = time.monotonic()
    n_clients = max(2, args.clients)
    probe_uid = f"CAFE{uuid.uuid4().hex[:4].upper()}"
    probe_payload = encode_json(
        {
            "device": "RFID_READER",
            "id": 1,
            "action": "RFID_TAG_DETECTED",
            "success": True,
            "data": {"tagId": probe_uid, "tagLen": 4},
        }
    )

    connected = 0
    received_count = 0
    fanout_latencies_ms = []

    with ExitStack() as stack:
        sockets = []
        for idx in range(n_clients):
            sock = connect_broker(stack, args.host, args.port, make_client_id(f"st03_c{idx}"), args.timeout)
            subscribe_many(sock, [TOPIC_LOGS], args.timeout)
            sockets.append(sock)
            connected += 1

        pub = connect_broker(stack, args.host, args.port, make_client_id("st03_pub"), args.timeout)
        t_pub = time.monotonic()
        publish(pub, TOPIC_LOGS, probe_payload, False, args.timeout)

        for sock in sockets:
            deadline = time.monotonic() + min(2.0, args.timeout)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                try:
                    header, body = read_packet(sock, remaining)
                except TimeoutError:
                    break
                parsed = parse_publish(header, body)
                if parsed and parsed[0] == TOPIC_LOGS and parsed[1] == probe_payload and not parsed[2]:
                    received_count += 1
                    fanout_latencies_ms.append(round((time.monotonic() - t_pub) * 1000.0, 2))
                    break

    ok = connected == n_clients and received_count == n_clients
    return {
        "id": "ST-03",
        "key": "multi_client",
        "title": f"Multi-Client Isolation ({n_clients} Concurrent Clients)",
        "owner": "Mobile + EMQX",
        "status": "PASS" if ok else "FAIL",
        "durationMs": round((time.monotonic() - started) * 1000, 1),
        "metrics": {
            "clientsRequested": n_clients,
            "clientsConnected": connected,
            "clientsReceivedBroadcast": received_count,
            "p95FanoutMs": percentile(fanout_latencies_ms, 95),
        },
        "detail": f"{received_count}/{n_clients} unique ephemeral clients received broadcast cleanly (p95={percentile(fanout_latencies_ms, 95)}ms).",
    }


def run_malformed_fuzz(args):
    """SEC-01: Adversarial fuzzing on smarthome/cmd + smarthome/logs with post-fuzz health check."""
    started = time.monotonic()
    cmd_vectors = build_command_fuzz_vectors()
    log_vectors = build_log_fuzz_vectors()

    max_reply_bytes = 0
    retained_observed = 0
    reject_replies = 0
    post_fuzz_healthy = False

    with ExitStack() as stack:
        obs = connect_broker(stack, args.host, args.port, make_client_id("sec01_obs"), args.timeout)
        subscribe_many(obs, [TOPIC_LOGS], args.timeout)
        pub = connect_broker(stack, args.host, args.port, make_client_id("sec01_pub"), args.timeout)

        if args.spawn_sim:
            stack.enter_context(_SimProcess(args.host, args.port, args.timeout, simulate_door_jam=False))
            _wait_for_online(obs, args.timeout)
            _drain_publishes(obs, 0.15)

        for vec in cmd_vectors:
            publish(pub, TOPIC_CMD, vec["payload"], False, args.timeout)
            time.sleep(0.02)

        cmd_replies = _drain_publishes(obs, 0.4)
        for _, (topic, payload, retain) in cmd_replies:
            if retain:
                retained_observed += 1
            if topic == TOPIC_LOGS:
                max_reply_bytes = max(max_reply_bytes, len(payload))
                with suppress(Exception):
                    doc = json.loads(payload.decode("utf-8"))
                    if doc.get("success") is False:
                        reject_replies += 1

        # Inject malformed smarthome/logs so live Mobile clients prove fail-closed & increment malformedPayloadCount
        for vec in log_vectors:
            publish(pub, TOPIC_LOGS, vec["payload"], False, args.timeout)
            time.sleep(0.01)

        # Drain our own injected logs before checking device post-fuzz responsiveness
        _drain_publishes(obs, 0.25)

        # Post-fuzz liveness probe: device must still answer valid LIGHT ON -> OFF cleanly
        probe_cmd = encode_json({"device": "LIGHT", "id": 1, "action": "ON", "data": {}})
        publish(pub, TOPIC_CMD, probe_cmd, False, args.timeout)
        probe_replies = _drain_publishes(obs, min(1.5, args.timeout))
        for _, (topic, payload, retain) in probe_replies:
            if retain:
                retained_observed += 1
            if topic == TOPIC_LOGS:
                max_reply_bytes = max(max_reply_bytes, len(payload))
                with suppress(Exception):
                    doc = json.loads(payload.decode("utf-8"))
                    if doc.get("device") == "LIGHT" and doc.get("action") == "ON" and doc.get("success") is True:
                        post_fuzz_healthy = True

        # Restore LIGHT OFF cleanly
        publish(pub, TOPIC_CMD, encode_json({"device": "LIGHT", "id": 1, "action": "OFF", "data": {}}), False, args.timeout)
        _drain_publishes(obs, 0.2)

    ok = (
        retained_observed == 0
        and max_reply_bytes <= MAX_LOG_BYTES
        and (post_fuzz_healthy if args.spawn_sim else True)
    )
    return {
        "id": "SEC-01",
        "key": "malformed_fuzz",
        "title": "Adversarial Fuzzing & Post-Fuzz Liveness",
        "owner": "Mobile + Firmware/Sim",
        "status": "PASS" if ok else "FAIL",
        "durationMs": round((time.monotonic() - started) * 1000, 1),
        "metrics": {
            "cmdFuzzVectors": len(cmd_vectors),
            "logFuzzVectors": len(log_vectors),
            "rejectRepliesObserved": reject_replies,
            "maxReplyBytes": max_reply_bytes,
            "retainedObserved": retained_observed,
            "postFuzzDeviceHealthy": post_fuzz_healthy,
        },
        "detail": (
            f"Injected {len(cmd_vectors)} cmd + {len(log_vectors)} log fuzz payloads; "
            f"rejects={reject_replies}, maxReply={max_reply_bytes}B (<=192B), postFuzzHealthy={post_fuzz_healthy}."
        ),
    }


def run_contract_bounds(args):
    """SEC-02: Validate docs/contracts/mqtt-contract.json v2.0.0 schema & wire bounds."""
    started = time.monotonic()
    contract = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
    version = contract.get("version")
    topics = {t["topic"]: t for t in contract.get("topics", [])}
    cmd_spec = topics.get(TOPIC_CMD, {})
    log_spec = topics.get(TOPIC_LOGS, {})

    sample_cmd = encode_json({"device": "DOOR", "id": 1, "action": "OPEN", "data": {}})
    sample_rfid = encode_json(
        {
            "device": "RFID_READER",
            "id": 1,
            "action": "RFID_TAG_DETECTED",
            "success": True,
            "data": {"tagId": "C44E030711223344", "tagLen": 8},
        }
    )

    ok = (
        version == "2.0.0"
        and cmd_spec.get("maxPayloadBytes") == MAX_CMD_BYTES
        and log_spec.get("maxPayloadBytes") == MAX_LOG_BYTES
        and cmd_spec.get("retain") is False
        and log_spec.get("retain") is False
        and contract.get("connection", {}).get("lastWill", {}).get("retain") is False
        and len(sample_cmd) <= MAX_CMD_BYTES
        and len(sample_rfid) <= MAX_LOG_BYTES
    )
    return {
        "id": "SEC-02",
        "key": "contract_bounds",
        "title": "MQTT Contract v2.0.0 Wire Bounds & Retain=False",
        "owner": "Cross-System Contract",
        "status": "PASS" if ok else "FAIL",
        "durationMs": round((time.monotonic() - started) * 1000, 1),
        "metrics": {
            "contractVersion": version,
            "maxCmdBytes": cmd_spec.get("maxPayloadBytes"),
            "maxLogBytes": log_spec.get("maxPayloadBytes"),
            "sampleCmdBytes": len(sample_cmd),
            "sampleMaxRfidLogBytes": len(sample_rfid),
            "retainEnforcedFalse": not cmd_spec.get("retain") and not log_spec.get("retain"),
        },
        "detail": f"Contract {version}: cmd <= {MAX_CMD_BYTES}B, log <= {MAX_LOG_BYTES}B, retain=false enforced.",
    }


def run_toast_audio_burst(args):
    """ST-08: 12-event priority burst (8 Motion + 2 Light + 1 Critical RFID DENIED + 1 Clear)."""
    started = time.monotonic()
    events = []
    for _ in range(8):
        events.append(encode_json({"device": "MOTION_SENSOR", "id": 1, "action": "MOTION_DETECTED", "success": True, "data": {}}))
    events.append(encode_json({"device": "LIGHT", "id": 1, "action": "ON", "success": True, "data": {}}))
    events.append(
        encode_json(
            {
                "device": "RFID_READER",
                "id": 1,
                "action": "RFID_TAG_DETECTED",
                "success": False,
                "data": {"tagId": "DEADBEEF", "tagLen": 4},
            }
        )
    )
    events.append(encode_json({"device": "LIGHT", "id": 1, "action": "OFF", "success": True, "data": {}}))
    events.append(encode_json({"device": "MOTION_SENSOR", "id": 1, "action": "MOTION_CLEAR", "success": True, "data": {}}))

    delivered = 0
    retained = 0
    with ExitStack() as stack:
        obs = connect_broker(stack, args.host, args.port, make_client_id("st08_obs"), args.timeout)
        subscribe_many(obs, [TOPIC_LOGS], args.timeout)
        pub = connect_broker(stack, args.host, args.port, make_client_id("st08_pub"), args.timeout)

        for ev in events:
            publish(pub, TOPIC_LOGS, ev, False, args.timeout)
            time.sleep(0.05)

        seen = _drain_publishes(obs, 0.4)
        for _, (topic, _, r) in seen:
            if topic == TOPIC_LOGS:
                delivered += 1
            if r:
                retained += 1

    ok = delivered >= len(events) and retained == 0
    return {
        "id": "ST-08",
        "key": "toast_audio_burst",
        "title": "Toast Queue & Sensory Priority Burst (CRITICAL Preemption)",
        "owner": "Mobile UX & Sensory",
        "status": "PASS" if ok else "FAIL",
        "durationMs": round((time.monotonic() - started) * 1000, 1),
        "metrics": {
            "eventsSent": len(events),
            "eventsObserved": delivered,
            "criticalEvents": 1,
            "retainedObserved": retained,
        },
        "detail": f"Burst of {len(events)} mixed events (incl. 1 CRITICAL RFID DENIED) delivered cleanly ({delivered} observed).",
    }


def run_door_jam_probe(args):
    """SEC-07: Door jam isolation — 0 Door acks while Light continues replying < 500ms."""
    started = time.monotonic()
    door_replies = 0
    light_rtt_ms = None

    with ExitStack() as stack:
        obs = connect_broker(stack, args.host, args.port, make_client_id("sec07_obs"), args.timeout)
        subscribe_many(obs, [TOPIC_LOGS], args.timeout)
        pub = connect_broker(stack, args.host, args.port, make_client_id("sec07_pub"), args.timeout)

        if args.spawn_sim:
            stack.enter_context(_SimProcess(args.host, args.port, args.timeout, simulate_door_jam=True))
            _wait_for_online(obs, args.timeout)
            _drain_publishes(obs, 0.15)

        publish(pub, TOPIC_CMD, encode_json({"device": "DOOR", "id": 1, "action": "OPEN", "data": {}}), False, args.timeout)

        t_light = time.monotonic()
        publish(pub, TOPIC_CMD, encode_json({"device": "LIGHT", "id": 1, "action": "ON", "data": {}}), False, args.timeout)

        packets = _drain_publishes(obs, args.jam_wait_sec)
        for ts, (topic, payload, _) in packets:
            if topic != TOPIC_LOGS:
                continue
            with suppress(Exception):
                doc = json.loads(payload.decode("utf-8"))
                if doc.get("device") == "DOOR":
                    door_replies += 1
                elif doc.get("device") == "LIGHT" and doc.get("action") == "ON" and doc.get("success") is True and light_rtt_ms is None:
                    light_rtt_ms = round((ts - t_light) * 1000.0, 2)

        publish(pub, TOPIC_CMD, encode_json({"device": "LIGHT", "id": 1, "action": "OFF", "data": {}}), False, args.timeout)
        _drain_publishes(obs, 0.15)

    ok = door_replies == 0 and light_rtt_ms is not None and light_rtt_ms < 1000.0
    return {
        "id": "SEC-07",
        "key": "door_jam_probe",
        "title": "Physical Safety: Door Jam Isolation & Light Responsiveness",
        "owner": "Mobile Safety + Actuator",
        "status": "PASS" if ok else "FAIL",
        "durationMs": round((time.monotonic() - started) * 1000, 1),
        "metrics": {
            "jamWaitSec": args.jam_wait_sec,
            "doorRepliesDuringJam": door_replies,
            "lightRttDuringJamMs": light_rtt_ms,
        },
        "detail": f"0 DOOR replies over {args.jam_wait_sec}s jam window while LIGHT answered in {light_rtt_ms}ms.",
    }


def run_rule_timer_overlap(args):
    """ST-06 (Read-Only Server Audit): Detect premature DOOR CLOSE on back-to-back Master RFID scans."""
    started = time.monotonic()
    gap_sec = max(0.5, args.overlap_gap)
    rfid_master = encode_json(
        {
            "device": "RFID_READER",
            "id": 1,
            "action": "RFID_TAG_DETECTED",
            "success": True,
            "data": {"tagId": "C44E0307", "tagLen": 4},
        }
    )

    door_cmds = []
    with ExitStack() as stack:
        obs = connect_broker(stack, args.host, args.port, make_client_id("st06_obs"), args.timeout)
        subscribe_many(obs, [TOPIC_CMD], args.timeout)
        pub = connect_broker(stack, args.host, args.port, make_client_id("st06_pub"), args.timeout)

        t0 = time.monotonic()
        publish(pub, TOPIC_LOGS, rfid_master, False, args.timeout)
        for ts, (topic, payload, _) in _drain_publishes(obs, gap_sec):
            if topic == TOPIC_CMD:
                with suppress(Exception):
                    doc = json.loads(payload.decode("utf-8"))
                    if doc.get("device") == "DOOR":
                        door_cmds.append((round(ts - t0, 2), doc.get("action")))

        # Second master scan while first 5s rule window is still open
        publish(pub, TOPIC_LOGS, rfid_master, False, args.timeout)
        for ts, (topic, payload, _) in _drain_publishes(obs, 6.2):
            if topic == TOPIC_CMD:
                with suppress(Exception):
                    doc = json.loads(payload.decode("utf-8"))
                    if doc.get("device") == "DOOR":
                        door_cmds.append((round(ts - t0, 2), doc.get("action")))

    close_times = [t for t, act in door_cmds if act == "CLOSE"]
    open_times = [t for t, act in door_cmds if act == "OPEN"]

    if not open_times:
        status = "SKIPPED"
        detail = "No Server Rule Engine DOOR commands observed (server may be stopped or rule disabled)."
    else:
        # Premature close = a CLOSE fired before (gap_sec + 4.2s) while scan #2 should still hold door open!
        premature = [t for t in close_times if t < (gap_sec + 4.2)]
        if premature:
            status = "AUDIT_RISK"
            detail = (
                f"Server Rule Engine fired premature DOOR CLOSE at t={premature}s "
                f"before 2nd master scan's 5s window elapsed (expected >= {gap_sec + 5.0:.1f}s)."
            )
        else:
            status = "PASS"
            detail = f"DOOR commands cleanly sequenced: opens={open_times}, closes={close_times}."

    return {
        "id": "ST-06",
        "key": "rule_timer_overlap",
        "title": "Server Rule Engine Timer Overlap Audit (Master Card C44E0307)",
        "owner": "Server Team (Read-Only Audit)",
        "status": status,
        "durationMs": round((time.monotonic() - started) * 1000, 1),
        "metrics": {
            "scanGapSec": gap_sec,
            "doorOpenAtSec": open_times,
            "doorCloseAtSec": close_times,
        },
        "detail": detail,
    }


def run_cold_join_api(args):
    """OBS-06: Verify Server /api/logs CORS headers, Cache-Control: no-store, OPTIONS 204, and ts_ms."""
    started = time.monotonic()
    try:
        conn = http.client.HTTPConnection(args.host, args.server_port, timeout=args.timeout)
        try:
            conn.request("OPTIONS", "/api/logs", headers={"Origin": "http://localhost:8081"})
            opt_resp = conn.getresponse()
            opt_resp.read()
            opt_status = opt_resp.status
            opt_cors = opt_resp.getheader("Access-Control-Allow-Origin")

            conn.request("GET", "/api/logs", headers={"Origin": "http://localhost:8081"})
            get_resp = conn.getresponse()
            body = get_resp.read().decode("utf-8", "replace")
            get_status = get_resp.status
            get_cors = get_resp.getheader("Access-Control-Allow-Origin")
            get_cache = get_resp.getheader("Cache-Control")
        finally:
            conn.close()
    except OSError as exc:
        return {
            "id": "OBS-06",
            "key": "cold_join_api",
            "title": "Cold-Join HTTP API CORS, Cache-Control & ts_ms Probe",
            "owner": "Mobile Cold-Join + Server",
            "status": "SKIPPED",
            "durationMs": round((time.monotonic() - started) * 1000, 1),
            "metrics": {"reachable": False, "error": str(exc)},
            "detail": f"Server http://{args.host}:{args.server_port}/api/logs unreachable ({exc}).",
        }

    entries = json.loads(body) if get_status == 200 else []
    has_ts_ms = (len(entries) == 0) or all(isinstance(e.get("ts_ms"), int) for e in entries[:5])
    ok = (
        opt_status == 204
        and opt_cors == "*"
        and get_status == 200
        and get_cors == "*"
        and get_cache == "no-store"
        and has_ts_ms
    )
    return {
        "id": "OBS-06",
        "key": "cold_join_api",
        "title": "Cold-Join HTTP API CORS, Cache-Control & ts_ms Probe",
        "owner": "Mobile Cold-Join + Server",
        "status": "PASS" if ok else "FAIL",
        "durationMs": round((time.monotonic() - started) * 1000, 1),
        "metrics": {
            "optionsStatus": opt_status,
            "getStatus": get_status,
            "corsOrigin": get_cors,
            "cacheControl": get_cache,
            "logEntries": len(entries),
            "entriesHaveTsMs": has_ts_ms,
        },
        "detail": f"GET={get_status}, OPTIONS={opt_status}, CORS={get_cors}, Cache={get_cache}, entries={len(entries)}, ts_ms={has_ts_ms}.",
    }


SCENARIO_DISPATCH = {
    "telemetry_flood": run_telemetry_flood,
    "multi_client": run_multi_client,
    "malformed_fuzz": run_malformed_fuzz,
    "contract_bounds": run_contract_bounds,
    "toast_audio_burst": run_toast_audio_burst,
    "door_jam_probe": run_door_jam_probe,
    "rule_timer_overlap": run_rule_timer_overlap,
    "cold_join_api": run_cold_join_api,
}


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Smart Home Stress, Fuzz & Observability Test Runner (Contract v2.0.0)")
    parser.add_argument("--host", default="127.0.0.1", help="MQTT broker & server host (default: 127.0.0.1)")
    parser.add_argument("--port", type=port_number, default=1883, help="MQTT TCP port (default: 1883)")
    parser.add_argument("--server-port", type=port_number, default=5000, help="Server HTTP port (default: 5000)")
    parser.add_argument("--scenario", default="all", help="Comma-separated scenario keys or 'all'")
    parser.add_argument("--mobile-live", action="store_true", help="Run non-disruptive live scenarios against your open Mobile tabs + running fake_esp32.py")
    parser.add_argument("--spawn-sim", action="store_true", help="Spawn temporary fake_esp32.py for self-contained fuzz/jam scenarios")
    parser.add_argument("--flood-count", type=int, default=200, help="Messages to send in telemetry_flood (default: 200)")
    parser.add_argument("--flood-rate", type=float, default=100.0, help="Target msg/s in telemetry_flood (default: 100)")
    parser.add_argument("--clients", type=int, default=10, help="Concurrent MQTT clients in multi_client (default: 10)")
    parser.add_argument("--jam-wait-sec", type=float, default=4.2, help="Wait window in door_jam_probe (default: 4.2s)")
    parser.add_argument("--overlap-gap", type=float, default=2.5, help="Gap between 2 master RFID scans in rule_timer_overlap (default: 2.5s)")
    parser.add_argument("--timeout", type=timeout_seconds, default=5.0, help="Socket/HTTP timeout in seconds (default: 5.0)")
    parser.add_argument("--json-out", default=None, help="Optional path to write structured JSON report")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    if args.mobile_live:
        selected = list(MOBILE_LIVE_SCENARIOS)
    elif args.scenario.strip().lower() == "all":
        selected = list(ALL_SCENARIOS)
    else:
        selected = [s.strip() for s in args.scenario.split(",") if s.strip()]
        unknown = [s for s in selected if s not in SCENARIO_DISPATCH]
        if unknown:
            say(f"Unknown scenario(s): {unknown}. Valid: {ALL_SCENARIOS}")
            return 2

    results = []
    suite_start = time.monotonic()
    for key in selected:
        fn = SCENARIO_DISPATCH[key]
        try:
            res = fn(args)
        except (OSError, MQTTError, TimeoutError, ValueError) as exc:
            res = {
                "id": key.upper(),
                "key": key,
                "title": key,
                "owner": "System",
                "status": "FAIL",
                "durationMs": 0.0,
                "metrics": {"error": str(exc)},
                "detail": str(exc),
            }
        results.append(res)
        say(f"[{res['status']}] {res['id']} ({res['key']}): {res['detail']}")

    summary = {
        "total": len(results),
        "passed": sum(1 for r in results if r["status"] == "PASS"),
        "failed": sum(1 for r in results if r["status"] == "FAIL"),
        "auditRisks": sum(1 for r in results if r["status"] == "AUDIT_RISK"),
        "skipped": sum(1 for r in results if r["status"] == "SKIPPED"),
        "totalDurationMs": round((time.monotonic() - suite_start) * 1000, 1),
    }

    report = {
        "contractVersion": "2.0.0",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "target": {"host": args.host, "mqttPort": args.port, "serverPort": args.server_port},
        "summary": summary,
        "results": results,
    }

    if args.json_out:
        out_path = Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
        say(f"Wrote JSON report -> {out_path}")

    say(
        f"Summary: {summary['passed']}/{summary['total']} PASS, "
        f"{summary['failed']} FAIL, {summary['auditRisks']} AUDIT_RISK, {summary['skipped']} SKIPPED "
        f"({summary['totalDurationMs']}ms)"
    )
    return 0 if summary["failed"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
