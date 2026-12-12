#!/usr/bin/env python3
"""Shared Python-stdlib MQTT 3.1.1 wire framing and CLI validation helpers.

Used by scripts/fake_esp32.py, scripts/golden_runner.py, and scripts/periodic_toggle.py
so wire packet parsing, payload bounds, and client-id guards stay in one SSOT.
"""

import argparse
import json
import socket
import struct
import time

RESERVED_ESP32_CLIENT_ID = "ESP32_SmartHome_Core"
MAX_MQTT_PACKET_BYTES = 1024 * 1024


class MQTTError(Exception):
    """A broker packet did not satisfy the MQTT 3.1.1 wire contract."""


def encode_json(obj):
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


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
    if remaining > MAX_MQTT_PACKET_BYTES:
        raise MQTTError("Unexpected MQTT packet larger than 1 MiB")
    return header, read_exact(sock, remaining, deadline)


def send_packet(sock, header, body, timeout):
    sock.settimeout(timeout)
    sock.sendall(packet(header, body))


def connect_broker(stack, host, port, client_id, timeout, will=None, keep_alive=0):
    sock = stack.enter_context(socket.create_connection((host, port), timeout))
    flags = 0x02  # clean session
    body = utf8_field("MQTT") + b"\x04"
    if will is not None:
        # will flag (0x04) + will QoS 0 (0) + optional will retain (0x20)
        flags |= 0x04
        if will.get("retain", False):
            flags |= 0x20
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


def subscribe_many(sock, topics, timeout):
    packet_id = 1
    body = struct.pack("!H", packet_id)
    for topic in topics:
        body += utf8_field(topic) + b"\x00"
    send_packet(sock, 0x82, body, timeout)
    header, ack = read_packet(sock, timeout)
    expected = struct.pack("!H", packet_id) + b"\x00" * len(topics)
    if header != 0x90 or ack != expected:
        raise MQTTError(f"Expected SUBACK for {len(topics)} filters; got 0x{header:02x}, {ack!r}")


def subscribe_topic(sock, topic, timeout):
    subscribe_many(sock, [topic], timeout)


def publish(sock, topic, payload, retain, timeout):
    header = 0x30 | (0x01 if retain else 0x00)
    send_packet(sock, header, utf8_field(topic) + payload, timeout)


def parse_publish(header, body):
    """Return (topic, payload, retain) for a QoS 0 PUBLISH, else None."""
    if (header & 0xF0) != 0x30:
        return None
    topic_length = struct.unpack("!H", body[:2])[0]
    topic = body[2 : 2 + topic_length].decode("utf-8", "replace")
    return topic, body[2 + topic_length :], bool(header & 0x01)


def send_ping_request(sock, timeout):
    """Send MQTT PINGREQ (0xC0) without blocking for PINGRESP so incoming PUBLISH packets
    arriving around the keep-alive boundary are processed cleanly in the main receive loop."""
    send_packet(sock, 0xC0, b"", timeout)


def send_ping(sock, timeout):
    send_ping_request(sock, timeout)
    header, _ = read_packet(sock, timeout)
    if header != 0xD0:
        raise MQTTError(f"Expected PINGRESP, received header 0x{header:02x}")


def validate_client_id(client_id, reserved_id=RESERVED_ESP32_CLIENT_ID):
    if not isinstance(client_id, str) or not client_id.strip():
        raise ValueError("client_id must be a non-empty string")
    if client_id == reserved_id:
        raise ValueError(f"client_id must never reuse reserved ESP32 client id {reserved_id!r}")
    return client_id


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


def positive_int(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("device id must be a positive integer")
    return number
