"""Minimal in-process MQTT 3.1.1 TCP test broker (Python stdlib only).

Used exclusively by scripts/tests/* to verify real TCP wire frames produced by
fake_esp32.py, golden_runner.py, and periodic_toggle.py without requiring an
external Docker EMQX instance.

Supports:
  - CONNECT (captures client_id, keep_alive, will topic/payload/retain) + CONNACK
  - SUBSCRIBE (+ wildcard & exact topics) + SUBACK + retained delivery
  - PUBLISH (QoS 0, tracks retain flag, fans out to matching subscribers)
  - PINGREQ -> PINGRESP
  - DISCONNECT (clean disconnect suppresses LWT)
  - Abrupt TCP close -> publishes registered LWT to subscribers
"""

from __future__ import annotations

import socket
import struct
import threading
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple


def _encode_remaining_length(length: int) -> bytes:
    out = bytearray()
    while True:
        digit = length % 128
        length //= 128
        out.append(digit | (0x80 if length else 0))
        if not length:
            return bytes(out)


def _read_exact(sock: socket.socket, count: int) -> bytes:
    buf = bytearray()
    while len(buf) < count:
        chunk = sock.recv(count - len(buf))
        if not chunk:
            raise EOFError("socket closed")
        buf.extend(chunk)
    return bytes(buf)


def _read_packet(sock: socket.socket) -> Tuple[int, bytes]:
    header = _read_exact(sock, 1)[0]
    remaining = 0
    for idx in range(4):
        digit = _read_exact(sock, 1)[0]
        remaining += (digit & 0x7F) * (128 ** idx)
        if not (digit & 0x80):
            break
    else:
        raise ValueError("Malformed remaining length")
    return header, _read_exact(sock, remaining)


def _read_utf8(buf: bytes, offset: int) -> Tuple[str, int]:
    length = struct.unpack("!H", buf[offset : offset + 2])[0]
    start = offset + 2
    end = start + length
    return buf[start:end].decode("utf-8", "replace"), end


def _encode_publish(topic: str, payload: bytes, retain: bool) -> bytes:
    topic_bytes = topic.encode("utf-8")
    body = struct.pack("!H", len(topic_bytes)) + topic_bytes + payload
    header = 0x30 | (0x01 if retain else 0x00)
    return bytes([header]) + _encode_remaining_length(len(body)) + body


def topic_matches(topic_filter: str, topic: str) -> bool:
    if topic_filter == topic:
        return True
    f_parts = topic_filter.split("/")
    t_parts = topic.split("/")
    if f_parts[-1] == "#":
        return t_parts[: len(f_parts) - 1] == f_parts[:-1]
    if len(f_parts) != len(t_parts):
        return False
    return all(fp == "+" or fp == tp for fp, tp in zip(f_parts, t_parts))


@dataclass
class RecordedConnect:
    client_id: str
    keep_alive: int
    has_will: bool
    will_topic: Optional[str] = None
    will_payload: Optional[bytes] = None
    will_retain: bool = False


@dataclass
class _ClientConn:
    sock: socket.socket
    client_id: str = ""
    subscriptions: List[str] = field(default_factory=list)
    will_topic: Optional[str] = None
    will_payload: Optional[bytes] = None
    will_retain: bool = False
    clean_disconnect: bool = False
    send_lock: threading.Lock = field(default_factory=threading.Lock)


class LocalMqttTestBroker:
    """Thread-safe local MQTT 3.1.1 broker bound to 127.0.0.1 ephemeral port."""

    def __init__(self) -> None:
        self._server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(32)
        self._server.settimeout(0.2)
        self.host, self.port = self._server.getsockname()

        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._clients: List[_ClientConn] = []
        self._retained: Dict[str, bytes] = {}
        self.connects: List[RecordedConnect] = []
        self.publishes: List[Tuple[str, bytes, bool]] = []
        self._accept_thread = threading.Thread(target=self._accept_loop, daemon=True)

    def start(self) -> "LocalMqttTestBroker":
        self._accept_thread.start()
        return self

    def stop(self) -> None:
        self._stop.set()
        try:
            self._server.close()
        except OSError:
            pass
        with self._lock:
            conns = list(self._clients)
        for conn in conns:
            try:
                conn.sock.close()
            except OSError:
                pass
        self._accept_thread.join(timeout=2.0)

    def __enter__(self) -> "LocalMqttTestBroker":
        return self.start()

    def __exit__(self, *_exc) -> None:
        self.stop()

    def _accept_loop(self) -> None:
        while not self._stop.is_set():
            try:
                client_sock, _ = self._server.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            conn = _ClientConn(sock=client_sock)
            with self._lock:
                self._clients.append(conn)
            threading.Thread(target=self._handle_client, args=(conn,), daemon=True).start()

    def _send_raw(self, conn: _ClientConn, data: bytes) -> None:
        with conn.send_lock:
            try:
                conn.sock.sendall(data)
            except OSError:
                pass

    def _publish_to_subscribers(self, topic: str, payload: bytes, retain: bool) -> None:
        with self._lock:
            self.publishes.append((topic, payload, retain))
            if retain:
                if payload:
                    self._retained[topic] = payload
                else:
                    self._retained.pop(topic, None)
            targets = [
                c
                for c in self._clients
                if any(topic_matches(flt, topic) for flt in c.subscriptions)
            ]
        frame = _encode_publish(topic, payload, False)
        for target in targets:
            self._send_raw(target, frame)

    def _handle_client(self, conn: _ClientConn) -> None:
        try:
            while not self._stop.is_set():
                header, body = _read_packet(conn.sock)
                packet_type = header & 0xF0

                if packet_type == 0x10:  # CONNECT
                    proto_name, idx = _read_utf8(body, 0)
                    _proto_level = body[idx]
                    flags = body[idx + 1]
                    keep_alive = struct.unpack("!H", body[idx + 2 : idx + 4])[0]
                    idx += 4
                    client_id, idx = _read_utf8(body, idx)
                    conn.client_id = client_id

                    has_will = bool(flags & 0x04)
                    will_retain = bool(flags & 0x20)
                    will_topic = None
                    will_payload = None
                    if has_will:
                        will_topic, idx = _read_utf8(body, idx)
                        will_len = struct.unpack("!H", body[idx : idx + 2])[0]
                        will_payload = body[idx + 2 : idx + 2 + will_len]
                        conn.will_topic = will_topic
                        conn.will_payload = will_payload
                        conn.will_retain = will_retain

                    with self._lock:
                        self.connects.append(
                            RecordedConnect(
                                client_id=client_id,
                                keep_alive=keep_alive,
                                has_will=has_will,
                                will_topic=will_topic,
                                will_payload=will_payload,
                                will_retain=will_retain,
                            )
                        )
                    self._send_raw(conn, b"\x20\x02\x00\x00")

                elif packet_type == 0x80:  # SUBSCRIBE
                    packet_id = struct.unpack("!H", body[:2])[0]
                    idx = 2
                    new_filters: List[str] = []
                    while idx < len(body):
                        topic_filter, idx = _read_utf8(body, idx)
                        _qos = body[idx]
                        idx += 1
                        new_filters.append(topic_filter)

                    with self._lock:
                        conn.subscriptions.extend(new_filters)
                        retained_snapshot = list(self._retained.items())

                    ack_body = struct.pack("!H", packet_id) + (b"\x00" * len(new_filters))
                    self._send_raw(conn, bytes([0x90]) + _encode_remaining_length(len(ack_body)) + ack_body)

                    # Deliver retained messages matching newly subscribed filters
                    for r_topic, r_payload in retained_snapshot:
                        if any(topic_matches(flt, r_topic) for flt in new_filters):
                            self._send_raw(conn, _encode_publish(r_topic, r_payload, True))

                elif packet_type == 0x30:  # PUBLISH
                    topic, idx = _read_utf8(body, 0)
                    payload = body[idx:]
                    retain = bool(header & 0x01)
                    self._publish_to_subscribers(topic, payload, retain)

                elif packet_type == 0xC0:  # PINGREQ
                    self._send_raw(conn, b"\xD0\x00")

                elif packet_type == 0xE0:  # DISCONNECT
                    conn.clean_disconnect = True
                    break
        except (EOFError, OSError, ValueError):
            pass
        finally:
            with self._lock:
                if conn in self._clients:
                    self._clients.remove(conn)
            try:
                conn.sock.close()
            except OSError:
                pass
            if not conn.clean_disconnect and conn.will_topic is not None and conn.will_payload is not None:
                self._publish_to_subscribers(conn.will_topic, conn.will_payload, conn.will_retain)
