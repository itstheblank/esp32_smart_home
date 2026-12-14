import base64
import binascii
import hmac
import json
import math
import os
import queue
import re
import urllib.parse
from http.server import BaseHTTPRequestHandler
from typing import TYPE_CHECKING, Any, Dict, Optional

from config import validate_command_payload
from services.event_db import parse_since
from services.rfid_store import DuplicateCardError

if TYPE_CHECKING:
    from services.log_store import LogStore
    from services.mqtt_service import MqttService
    from services.rfid_store import RfidWhitelistStore
    from services.rule_engine import RuleEngine

MAX_REQUEST_BODY_BYTES = 65536
# Upper bound for /api/logs pagination parameters: SQLite INTEGER bindings
# only support [-2**63, 2**63 - 1]; wider ints raise OverflowError.
MAX_INT64 = 2**63 - 1


def _parse_query_int(raw: str) -> int:
    """Strictly parses a non-negative integer from a query parameter.

    Python's int() is lenient: it accepts non-ASCII digits ('١٢٣'), digit
    group separators ('1_000') and explicit signs ('+1', '-1'). Restrict to
    plain ASCII digits so only the caller's explicit range checks decide
    what is valid, keeping bad input on HTTP 400 instead of HTTP 500.
    """
    if not (raw.isascii() and raw.isdigit()):
        raise ValueError(f"not a plain non-negative integer: {raw!r}")
    return int(raw)


def _parse_query_float(raw: str, minimum: float, maximum: float) -> float:
    """Parses a finite float query parameter and validates `minimum < v <= maximum`.

    float() accepts 'nan'/'inf' and digit separators ('1_0'), so the result
    is checked with math.isfinite() before the range check; any malformed,
    non-finite or out-of-range value (including the minimum itself) raises
    ValueError for the caller to map to HTTP 400.
    """
    value = float(raw)
    if not math.isfinite(value) or value <= minimum or value > maximum:
        raise ValueError(f"out of range: {raw!r}")
    return value


class ApiController(BaseHTTPRequestHandler):
    """HTTP Request Handler routing requests to templates, static files, and APIs."""

    # Injected dependencies
    log_store = None
    mqtt_service = None
    rule_engine = None
    rfid_store: Optional["RfidWhitelistStore"] = None
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

    # Task 4: HTTP write-endpoint protection. An empty `auth_token` disables
    # authentication entirely (backwards-compatible default); a non-empty
    # token requires `Authorization: Bearer <token>` (or Basic auth whose
    # password matches) on POST/PUT/DELETE. `cors_allowed_origins` is either
    # "*" (any origin, default) or a comma-separated origin allowlist. Both
    # attributes are class-level so isolated tests can override them on
    # Handler subclasses.
    auth_token: str = ""
    cors_allowed_origins: str = "*"

    def log_message(self, format, *args):
        # Silence default HTTP access logs in console to keep terminal output clean
        return

    # ------------------------------------------------------------------
    # Security helpers (Task 4)
    # ------------------------------------------------------------------
    def _resolve_cors_origin(self) -> Optional[str]:
        """Returns the Access-Control-Allow-Origin value for this request.

        With the default "*" every origin is allowed. Otherwise the request
        `Origin` header must exactly match one entry of the comma-separated
        allowlist; requests without an Origin header (or from origins that
        are not allowed) get no CORS header at all.
        """
        allowed = (self.cors_allowed_origins or "").strip()
        if allowed == "*":
            return "*"
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return None
        for entry in allowed.split(","):
            candidate = entry.strip()
            if candidate and hmac.compare_digest(
                candidate.encode("utf-8"), origin.encode("utf-8")
            ):
                return origin
        return None

    def _send_cors_headers(self) -> None:
        """Applies the resolved CORS origin header (if any) to the response."""
        origin = self._resolve_cors_origin()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            if origin != "*":
                # Tell caches the header varies per request Origin.
                self.send_header("Vary", "Origin")

    def _require_auth(self) -> bool:
        """Validates the Authorization header for write endpoints (Task 4).

        Returns True when the request may proceed: either authentication is
        disabled (empty auth_token) or the presented `Authorization: Bearer
        <token>` / `Authorization: Basic <b64("user:token")>` credentials
        match the configured token (constant-time comparison). On failure a
        401 with a WWW-Authenticate challenge is sent and False is returned.
        """
        expected = (self.auth_token or "").strip()
        if not expected:
            return True

        provided = self._extract_auth_token()
        if provided is not None and hmac.compare_digest(
            provided.encode("utf-8"), expected.encode("utf-8")
        ):
            return True

        self._send_json(
            401,
            {"status": "error", "message": "Unauthorized"},
            extra_headers={"WWW-Authenticate": 'Bearer realm="SmartHome"'},
        )
        return False

    def _extract_auth_token(self) -> Optional[str]:
        """Extracts the candidate token from the Authorization header.

        Supports `Bearer <token>` and `Basic <base64>`; for Basic the
        decoded `user:password` password (or the whole decoded string when
        no colon is present) is compared against the configured token.
        Malformed headers yield None instead of raising.
        """
        header = (self.headers.get("Authorization") or "").strip()
        if not header:
            return None
        parts = header.split(None, 1)
        if len(parts) != 2 or not parts[1].strip():
            return None
        scheme = parts[0].lower()
        value = parts[1].strip()
        if scheme == "bearer":
            return value
        if scheme == "basic":
            try:
                decoded = base64.b64decode(value, validate=True).decode("utf-8")
            except (binascii.Error, UnicodeDecodeError, ValueError):
                return None
            if ":" in decoded:
                return decoded.split(":", 1)[1]
            return decoded
        return None

    def do_OPTIONS(self):
        """CORS preflight: allows the Mobile app (different origin) to call the REST API."""
        self.send_response(204)
        self._send_cors_headers()
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self):
        self._handle_get(send_body=False)

    def do_GET(self):
        self._handle_get(send_body=True)

    def _handle_get(self, send_body: bool = True):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        # 1. Main Dashboard
        if path in ("/", "/index.html"):
            template_path = os.path.join(self.base_dir, "templates", "index.html")
            self._serve_file(template_path, "text/html; charset=utf-8", send_body=send_body)

        # 2. Rules Engine Page
        elif path in ("/rules", "/rules.html"):
            template_path = os.path.join(self.base_dir, "templates", "rules.html")
            self._serve_file(template_path, "text/html; charset=utf-8", send_body=send_body)

        # 3. Static Assets (CSS, JS)
        elif path.startswith("/static/"):
            static_dir = os.path.realpath(os.path.join(self.base_dir, "static"))
            rel_path = urllib.parse.unquote(path.removeprefix("/static/"))
            if "\x00" in rel_path or rel_path.startswith(("/", "\\")):
                self._send_json(403, {"error": "Forbidden"}, send_body=send_body)
                return

            file_path = os.path.realpath(os.path.join(static_dir, rel_path))
            try:
                inside = os.path.commonpath([static_dir, file_path]) == static_dir
            except ValueError:
                inside = False

            if not inside or file_path == static_dir:
                self._send_json(403, {"error": "Forbidden"}, send_body=send_body)
                return
            if not os.path.isfile(file_path):
                self._send_json(404, {"error": "File not found"}, send_body=send_body)
                return

            content_type = "text/plain"
            if file_path.endswith(".css"):
                content_type = "text/css"
            elif file_path.endswith(".js"):
                content_type = "application/javascript"
            self._serve_file(file_path, content_type, send_body=send_body)

        # 4. API: Broker Info
        elif path == "/api/info":
            info = {
                "broker": self.mqtt_service.broker_host,
                "port": self.mqtt_service.broker_port,
                "connected": self.mqtt_service.connected
            }
            self._send_json(200, info, send_body=send_body)

        # 4b. API: Authentication status (Task 4). Kept separate from
        # /api/info so its exact {"broker", "port", "connected"} contract
        # for existing clients stays untouched.
        elif path == "/api/auth/status":
            self._send_json(
                200,
                {"authRequired": bool((self.auth_token or "").strip())},
                send_body=send_body,
            )

        # 5. API: Logs History
        elif path == "/api/logs":
            device_raw = query.get("device", [None])[0]
            device = device_raw.strip() if device_raw is not None else None
            if device == "":
                device = None

            limit = None
            limit_raw = query.get("limit", [None])[0]
            if limit_raw is not None and limit_raw != "":
                try:
                    limit = _parse_query_int(limit_raw)
                except ValueError:
                    self._send_json(
                        400,
                        {"status": "error", "message": "Invalid 'limit' parameter: must be a positive integer"},
                        send_body=send_body,
                    )
                    return
                if limit <= 0:
                    self._send_json(
                        400,
                        {"status": "error", "message": "Invalid 'limit' parameter: must be a positive integer"},
                        send_body=send_body,
                    )
                    return
                if limit > MAX_INT64:
                    self._send_json(
                        400,
                        {"status": "error", "message": f"Invalid 'limit' parameter: must not exceed {MAX_INT64}"},
                        send_body=send_body,
                    )
                    return

            offset = 0
            offset_raw = query.get("offset", [None])[0]
            if offset_raw is not None and offset_raw != "":
                try:
                    offset = _parse_query_int(offset_raw)
                except ValueError:
                    self._send_json(
                        400,
                        {"status": "error", "message": "Invalid 'offset' parameter: must be a non-negative integer"},
                        send_body=send_body,
                    )
                    return
                if offset > MAX_INT64:
                    self._send_json(
                        400,
                        {"status": "error", "message": f"Invalid 'offset' parameter: must not exceed {MAX_INT64}"},
                        send_body=send_body,
                    )
                    return

            since = None
            since_raw = query.get("since", [None])[0]
            if since_raw is not None and since_raw != "":
                try:
                    since = parse_since(since_raw)
                except ValueError:
                    self._send_json(
                        400,
                        {"status": "error", "message": "Invalid 'since' parameter: expected ISO-8601 timestamp or Unix epoch seconds"},
                        send_body=send_body,
                    )
                    return

            logs = self.log_store.get_logs(device=device, limit=limit, offset=offset, since=since)
            self._send_json(200, logs, send_body=send_body)

        # 6. API: Rules (list)
        elif path == "/api/rules":
            self._send_json(200, self.rule_engine.list_rules(), send_body=send_body)

        # 7. API: Rule Trigger Events
        elif path == "/api/rules/events":
            self._send_json(200, self.rule_engine.list_events(), send_body=send_body)

        # 7b. API: RFID Whitelist (list)
        elif path == "/api/rfid":
            if self.rfid_store is None:
                self._send_json(
                    503,
                    {"status": "error", "message": "RFID whitelist store unavailable"},
                    send_body=send_body,
                )
                return
            self._send_json(200, self.rfid_store.list_cards(), send_body=send_body)

        # 7c. API: Light energy telemetry (Phase 4 - Task 5)
        elif path == "/api/stats/energy":
            hours = 24.0
            hours_raw = query.get("hours", [None])[0]
            if hours_raw is not None and hours_raw != "":
                try:
                    hours = _parse_query_float(hours_raw, minimum=0.0, maximum=168.0)
                except (TypeError, ValueError):
                    self._send_json(
                        400,
                        {
                            "status": "error",
                            "message": "Invalid 'hours' parameter: must be between 0 and 168",
                        },
                        send_body=send_body,
                    )
                    return

            watts = 10.0
            watts_raw = query.get("watts", [None])[0]
            if watts_raw is not None and watts_raw != "":
                try:
                    watts = _parse_query_float(watts_raw, minimum=0.0, maximum=10000.0)
                except (TypeError, ValueError):
                    self._send_json(
                        400,
                        {
                            "status": "error",
                            "message": "Invalid 'watts' parameter: must be between 0 and 10000",
                        },
                        send_body=send_body,
                    )
                    return

            stats = self.log_store.get_light_energy_stats(
                window_hours=hours, power_watts=watts
            )
            self._send_json(200, stats, send_body=send_body)

        # 8. API: Server-Sent Events (SSE) Stream
        elif path == "/api/stream":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self._send_cors_headers()
            self.end_headers()
            if not send_body:
                return

            q = self.log_store.subscribe()
            try:
                while True:
                    try:
                        msg = q.get(timeout=15.0)
                        data_str = f"data: {json.dumps(msg)}\n\n"
                        self.wfile.write(data_str.encode("utf-8"))
                        self.wfile.flush()
                    except queue.Empty:
                        # Keep-alive heartbeat comment
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                self.log_store.unsubscribe(q)

        else:
            self._send_json(404, {"error": "Not Found"}, send_body=send_body)

    def do_POST(self):
        # Task 4: write endpoints require the configured Bearer/Basic token
        # when SERVER_AUTH_TOKEN is set (no-op while auth is disabled).
        if not self._require_auth():
            return
        path = urllib.parse.urlparse(self.path).path

        # 1. API: Command Dispatch
        if path == "/api/cmd":
            try:
                req = self._read_json()
                data = req["data"] if "data" in req else {}
                device, device_id, action, data, _ = validate_command_payload(
                    req.get("device"),
                    req.get("id"),
                    req.get("action"),
                    data,
                )

                ok = self.mqtt_service.send_command(device, device_id, action, data)
                if ok:
                    self._send_json(200, {"status": "ok"})
                else:
                    self._send_json(503, {"status": "failed", "message": "MQTT broker not connected"})
            except ValueError as e:
                self._send_json(400, {"status": "error", "message": str(e)})
            except Exception:
                # Never leak internal exception details to clients (Task 4).
                self._send_json(500, {"status": "error", "message": "Internal server error"})

        # 2. API: Clear Logs
        elif path == "/api/clear":
            self.log_store.clear()
            self._send_json(200, {"status": "ok"})

        # 2b. API: Register RFID Card
        elif path == "/api/rfid":
            if self.rfid_store is None:
                self._send_json(503, {"status": "error", "message": "RFID whitelist store unavailable"})
                return
            try:
                card = self.rfid_store.create_card(self._read_json())
                self._send_json(201, {"status": "ok", "card": card})
            except DuplicateCardError as e:
                self._send_json(409, {"status": "error", "message": str(e)})
            except ValueError as e:
                self._send_json(400, {"status": "error", "message": str(e)})
            except Exception:
                self._send_json(500, {"status": "error", "message": "Internal server error"})

        # 3. API: Create Rule
        elif path == "/api/rules":
            try:
                rule = self.rule_engine.create_rule(self._read_json())
                self._send_json(201, {"status": "ok", "rule": rule})
            except ValueError as e:
                self._send_json(400, {"status": "error", "message": str(e)})
            except Exception:
                self._send_json(500, {"status": "error", "message": "Internal server error"})

        # 4. API: Toggle Rule Enabled
        elif re.match(r"^/api/rules/[A-Za-z0-9_-]+/toggle$", path):
            rule_id = path.split("/")[3]
            current = next((r for r in self.rule_engine.list_rules() if r["id"] == rule_id), None)
            if not current:
                self._send_json(404, {"status": "error", "message": "Rule not found"})
                return
            rule = self.rule_engine.set_enabled(rule_id, not current.get("enabled", False))
            if not rule:
                self._send_json(404, {"status": "error", "message": "Rule not found"})
                return
            self._send_json(200, {"status": "ok", "rule": rule})

        # 5. API: Dry-Run Rule Against Sample Log
        elif path == "/api/rules/test":
            try:
                req = self._read_json()
                rule_spec = req.get("rule") if "rule" in req else {}
                sample = req.get("sample") if "sample" in req else {}
                if not isinstance(rule_spec, dict) or not isinstance(sample, dict):
                    raise ValueError("'rule' and 'sample' must be JSON objects")
                result = self.rule_engine.test_rule(rule_spec, sample)
                self._send_json(200, {"status": "ok", "result": result})
            except ValueError as e:
                self._send_json(400, {"status": "error", "message": str(e)})
            except Exception:
                self._send_json(500, {"status": "error", "message": "Internal server error"})

        else:
            self._send_json(404, {"error": "Not Found"})

    def do_PUT(self):
        # Task 4: write endpoints require the configured Bearer/Basic token
        # when SERVER_AUTH_TOKEN is set (no-op while auth is disabled).
        if not self._require_auth():
            return
        path = urllib.parse.urlparse(self.path).path

        # API: Update Rule
        rule_match = re.match(r"^/api/rules/([A-Za-z0-9_-]+)$", path)
        if rule_match:
            rule_id = rule_match.group(1)
            try:
                rule = self.rule_engine.update_rule(rule_id, self._read_json())
                if rule:
                    self._send_json(200, {"status": "ok", "rule": rule})
                else:
                    self._send_json(404, {"status": "error", "message": "Rule not found"})
            except ValueError as e:
                self._send_json(400, {"status": "error", "message": str(e)})
            except Exception:
                self._send_json(500, {"status": "error", "message": "Internal server error"})
            return

        # API: Update RFID Card
        rfid_match = re.match(r"^/api/rfid/([A-Za-z0-9%:-]+)$", path)
        if rfid_match:
            if self.rfid_store is None:
                self._send_json(503, {"status": "error", "message": "RFID whitelist store unavailable"})
                return
            uid = urllib.parse.unquote(rfid_match.group(1))
            try:
                card = self.rfid_store.update_card(uid, self._read_json())
                if card:
                    self._send_json(200, {"status": "ok", "card": card})
                else:
                    self._send_json(404, {"status": "error", "message": "RFID card not found"})
            except ValueError as e:
                self._send_json(400, {"status": "error", "message": str(e)})
            except Exception:
                self._send_json(500, {"status": "error", "message": "Internal server error"})
            return

        self._send_json(404, {"error": "Not Found"})

    def do_DELETE(self):
        # Task 4: write endpoints require the configured Bearer/Basic token
        # when SERVER_AUTH_TOKEN is set (no-op while auth is disabled).
        if not self._require_auth():
            return
        path = urllib.parse.urlparse(self.path).path

        # API: Delete Rule
        rule_match = re.match(r"^/api/rules/([A-Za-z0-9_-]+)$", path)
        if rule_match:
            rule_id = rule_match.group(1)
            if self.rule_engine.delete_rule(rule_id):
                self._send_json(200, {"status": "ok"})
            else:
                self._send_json(404, {"status": "error", "message": "Rule not found"})
            return

        # API: Delete RFID Card
        rfid_match = re.match(r"^/api/rfid/([A-Za-z0-9%:-]+)$", path)
        if rfid_match:
            if self.rfid_store is None:
                self._send_json(503, {"status": "error", "message": "RFID whitelist store unavailable"})
                return
            uid = urllib.parse.unquote(rfid_match.group(1))
            if self.rfid_store.delete_card(uid):
                self._send_json(200, {"status": "ok"})
            else:
                self._send_json(404, {"status": "error", "message": "RFID card not found"})
            return

        self._send_json(404, {"error": "Not Found"})

    def _read_json(self, expect_dict: bool = True) -> dict:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            raise ValueError("Missing Content-Length header")
        try:
            content_len = int(raw_len)
        except (TypeError, ValueError):
            raise ValueError("Invalid Content-Length header")
        if content_len < 0 or content_len > MAX_REQUEST_BODY_BYTES:
            raise ValueError(f"Content-Length must be between 0 and {MAX_REQUEST_BODY_BYTES} bytes")
        if content_len == 0:
            raise ValueError("Empty request body")

        raw_body = self.rfile.read(content_len)
        try:
            data = json.loads(raw_body.decode("utf-8"))
        except UnicodeDecodeError:
            raise ValueError("Request body must be valid UTF-8")
        except json.JSONDecodeError as e:
            raise ValueError(f"Invalid JSON body: {e.msg}")

        if expect_dict and not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def _serve_file(self, file_path: str, content_type: str, send_body: bool = True):
        if not os.path.isfile(file_path):
            self._send_json(404, {"error": "File not found"}, send_body=send_body)
            return
        try:
            with open(file_path, "rb") as f:
                content = f.read()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            if send_body:
                self.wfile.write(content)
        except Exception:
            # Never leak filesystem/exception details to clients (Task 4).
            self._send_json(500, {"error": "Internal server error"}, send_body=send_body)

    def _send_json(
        self,
        status_code: int,
        data: Any,
        send_body: bool = True,
        extra_headers: Optional[Dict[str, str]] = None,
    ):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        # CORS: lets the Mobile app (different origin) consume the REST API.
        # With the default "*" every origin is allowed; with an allowlist only
        # matching request Origins get the header (Task 4).
        self._send_cors_headers()
        for key, value in (extra_headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if send_body:
            self.wfile.write(body)
