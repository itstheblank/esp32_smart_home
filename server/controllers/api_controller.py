import base64
import binascii
import hmac
import ipaddress
import json
import math
import os
import queue
import re
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler
from typing import TYPE_CHECKING, Any, Callable, Dict, List, Optional, Tuple

from config import Config, validate_command_payload
from services.event_db import parse_since
from services.rfid_store import DuplicateCardError

if TYPE_CHECKING:
    from services.audit_log import AuditLog
    from services.log_store import LogStore
    from services.mqtt_service import MqttService
    from services.rfid_store import RfidWhitelistStore
    from services.rule_engine import RuleEngine

MAX_REQUEST_BODY_BYTES = 65536
# Upper bound for /api/logs pagination parameters: SQLite INTEGER bindings
# only support [-2**63, 2**63 - 1]; wider ints raise OverflowError.
MAX_INT64 = 2**63 - 1

# Phase 5C (Task C2): read-only API endpoints gated behind Bearer auth while
# the hardened profile is active. Static dashboard assets, /api/health and
# /api/auth/status always stay reachable: the dashboard is inert without API
# access, and the Docker HEALTHCHECK probes loopback without a token.
GATED_GET_PATHS = frozenset(
    {
        "/api/info",  # discloses broker topology (host/port)
        "/api/logs",
        "/api/rules",
        "/api/rules/events",
        "/api/rfid",
        "/api/stats/energy",
        "/api/stream",  # SSE: token validated before the stream loop starts
        "/api/audit",  # security audit trail (Task C5)
    }
)

# Phase 5C (Task C4): token-bucket "read" applies to the cheap JSON APIs and
# to the /api/stream handshake (one token per connection attempt, consumed
# BEFORE auth so anonymous 401 floods cannot spam audit rows — review M1;
# long-lived streams are additionally capped by the concurrent-SSE limit).
# /api/health stays unthrottled so the Docker HEALTHCHECK can never be
# starved by traffic shaping.
RATE_LIMITED_READ_PATHS = GATED_GET_PATHS | {"/api/auth/status"}


def resolve_client_ip(peer: str, xff_header: Optional[str]) -> str:
    """Returns the bucket key for rate limiting (Phase 5C - Task C4).

    `X-Forwarded-For` is honoured ONLY from loopback peers (the whole
    127.0.0.0/8 range and ::1, via ipaddress.is_loopback), i.e. when the
    server sits behind a local TLS proxy that appends to the header. The
    RIGHTMOST hop is used (review N3): append-style proxies
    (`proxy_add_x_forwarded_for`) append the address they saw, so a
    client-injected leftmost entry can never choose the bucket. Direct
    clients can never spoof their way into someone else's bucket (or into a
    fresh one per request).
    """
    try:
        trusted_proxy = ipaddress.ip_address(peer).is_loopback
    except ValueError:
        # Unparseable peer address: never treat it as a trusted proxy.
        trusted_proxy = False
    if trusted_proxy:
        last_hop = (xff_header or "").split(",")[-1].strip()
        if last_hop:
            try:
                ipaddress.ip_address(last_hop)
                return last_hop
            except ValueError:
                return peer
    return peer


class RateLimiter:
    """In-memory token-bucket rate limiter keyed by (client_ip, bucket).

    Phase 5C (Task C4). stdlib-only: one dict + one threading.Lock shared by
    every request thread of the ThreadingHTTPServer. Each bucket holds up to
    `capacity` tokens and refills continuously at `refill_per_second`, so a
    client may burst to capacity and then sustain the refill rate. Memory
    stays bounded: buckets idle longer than `idle_ttl` are dropped and the
    map is capped at `max_ips` entries by evicting least-recently-active
    buckets first (spoofed source addresses cannot grow it without bound).

    The concurrent-SSE cap is separate (see sse_acquire/sse_release): it is
    a per-IP counter, not a token bucket.
    """

    def __init__(
        self,
        buckets: Dict[str, Tuple[int, float]],
        sse_concurrent: int = 5,
        max_ips: int = 10000,
        idle_ttl: float = 3600.0,
        clock: Optional[Callable[[], float]] = None,
    ):
        self._rules: Dict[str, Tuple[int, float]] = {}
        for name, (capacity, refill) in buckets.items():
            self._rules[name] = (max(1, int(capacity)), max(1e-6, float(refill)))
        self._sse_cap = int(sse_concurrent)
        self._max_ips = max(1, int(max_ips))
        self._idle_ttl = max(1.0, float(idle_ttl))
        self._clock = clock or time.monotonic
        self._lock = threading.Lock()
        # (client_ip, bucket) -> [tokens, last_touch_ts]
        self._buckets: Dict[Tuple[str, str], List[float]] = {}
        # client_ip -> active SSE stream count
        self._sse_active: Dict[str, int] = {}

    @property
    def limits(self) -> Dict[str, Tuple[int, float]]:
        """Read-only view of the configured (capacity, refill) rules."""
        return dict(self._rules)

    @property
    def sse_concurrent(self) -> int:
        return self._sse_cap

    @property
    def max_ips(self) -> int:
        return self._max_ips

    def check(self, client_ip: str, bucket: str) -> Tuple[bool, int]:
        """Consumes one token from (client_ip, bucket).

        Returns (allowed, retry_after_seconds); retry_after is the ceil-time
        until one token exists and is only meaningful when allowed is False.
        Unknown bucket names are allowed through (fail-open for config gaps).
        """
        if bucket not in self._rules:
            return True, 0
        capacity, refill = self._rules[bucket]
        now = self._clock()
        with self._lock:
            self._prune_locked(now)
            key = (client_ip, bucket)
            state = self._buckets.get(key)
            if state is None:
                state = [float(capacity), now]
                self._buckets[key] = state
            elapsed = max(0.0, now - state[1])
            state[0] = min(float(capacity), state[0] + elapsed * refill)
            state[1] = now
            if state[0] >= 1.0:
                state[0] -= 1.0
                return True, 0
            return False, math.ceil((1.0 - state[0]) / refill)

    def sse_acquire(self, client_ip: str) -> bool:
        """Registers a new SSE stream for client_ip under the cap.

        A cap <= 0 disables limiting (every acquire succeeds).
        """
        if self._sse_cap <= 0:
            return True
        with self._lock:
            current = self._sse_active.get(client_ip, 0)
            if current >= self._sse_cap:
                return False
            self._sse_active[client_ip] = current + 1
            return True

    def sse_release(self, client_ip: str) -> None:
        """Releases one SSE stream slot (never drops below zero)."""
        with self._lock:
            current = self._sse_active.get(client_ip, 0)
            if current <= 1:
                self._sse_active.pop(client_ip, None)
            else:
                self._sse_active[client_ip] = current - 1

    def _prune_locked(self, now: float) -> None:
        """Caller must hold self._lock. Bounds the bucket map: entries idle
        longer than idle_ttl go first, then least-recently-active entries are
        evicted while the map holds more than max_ips entries."""
        if len(self._buckets) <= self._max_ips:
            return
        stale = [
            key
            for key, state in self._buckets.items()
            if now - state[1] > self._idle_ttl
        ]
        for key in stale:
            del self._buckets[key]
        overflow = len(self._buckets) - self._max_ips
        if overflow > 0:
            oldest = sorted(self._buckets.items(), key=lambda item: item[1][1])
            for key, _state in oldest[:overflow]:
                del self._buckets[key]


def build_default_rate_limiter() -> RateLimiter:
    """Builds the production limiter from Config (main.py injects it via DI)."""
    return RateLimiter(
        buckets={
            "cmd": Config.RATE_LIMIT_CMD,
            "write": Config.RATE_LIMIT_WRITE,
            "read": Config.RATE_LIMIT_READ,
        },
        sse_concurrent=Config.RATE_LIMIT_SSE,
        max_ips=Config.RATE_LIMIT_MAX_IPS,
    )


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
    # "*" (any origin, legacy opt-in only), "" (no cross-origin allowed —
    # Phase 5C default) or a comma-separated origin allowlist. All three
    # attributes are class-level so isolated tests can override them on
    # Handler subclasses.
    auth_token: str = ""
    cors_allowed_origins: str = ""
    # Phase 5C (Task C1): security profile injected by main.py from
    # SERVER_SECURITY_PROFILE. The construction-time default stays "legacy"
    # so handlers built directly (unit tests without main.py) keep the
    # explicit pre-hardening behaviour instead of silently locking down.
    security_profile: str = "legacy"
    # Phase 5C (Task C4): per-IP rate limiter injected by main.py. None (the
    # construction-time default) disables limiting so unit tests and legacy
    # DI consumers stay unlimited unless they wire their own limiter.
    rate_limiter: Optional["RateLimiter"] = None
    # Phase 5C (Task C5): audit sink injected by main.py. None disables
    # recording (unit tests / legacy DI consumers) without breaking requests.
    audit_log: Optional["AuditLog"] = None

    # Avoid leaking Python/BaseHTTP version strings in responses.
    server_version = "SmartHome"
    sys_version = ""

    def version_string(self) -> str:
        return self.server_version

    def setup(self):
        super().setup()
        # Bound socket read/write waits against Slowloris / stalled readers.
        try:
            self.connection.settimeout(15.0)
        except Exception:
            pass

    def _send_security_headers(self, is_html: bool = False) -> None:
        """Applies baseline HTTP security headers across API, SSE, and HTML responses."""
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        if is_html:
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; script-src 'self' 'unsafe-inline'; "
                "style-src 'self' 'unsafe-inline'; connect-src 'self'; "
                "object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
            )
            self.send_header("Cache-Control", "no-cache")
        else:
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; frame-ancestors 'none'",
            )
        if getattr(self.server, "tls_ssl_context", None) is not None:
            self.send_header(
                "Strict-Transport-Security", "max-age=31536000; includeSubDomains"
            )

    def log_message(self, format, *args):
        # Silence default HTTP access logs in console to keep terminal output clean
        return

    # ------------------------------------------------------------------
    # Security helpers (Task 4)
    # ------------------------------------------------------------------
    def _resolve_cors_origin(self) -> Optional[str]:
        """Returns the Access-Control-Allow-Origin value for this request.

        With the legacy opt-in "*" every origin is allowed. Otherwise the
        request `Origin` header must exactly match one entry of the
        comma-separated allowlist; with the Phase 5C default "" (no
        cross-origin allowed) or origins that are not allowed, no CORS
        header is sent at all.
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

        # Phase 5C (Task C5): audit every auth failure (no token details).
        self._audit(401, "auth_failed")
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

    def _hardened_gate_active(self) -> bool:
        """True when read APIs must present the Bearer token (Phase 5C, Task C2).

        Active only for the hardened profile with a configured token; under
        legacy the GETs stay open (today's behaviour). main.py guarantees a
        non-empty token in hardened deployments via validate_startup_security.
        """
        return (
            (self.security_profile or "").strip().lower() == "hardened"
            and bool((self.auth_token or "").strip())
        )

    # ------------------------------------------------------------------
    # Audit helpers (Phase 5C - Task C5)
    # ------------------------------------------------------------------
    def _audit(self, status: int, detail: str = "") -> None:
        """Records one audit event; auditing must never break the request."""
        audit = self.audit_log
        if audit is None:
            return
        try:
            raw_path = urllib.parse.urlparse(self.path).path or ""
            clean_path = "".join(
                ch if 0x20 <= ord(ch) < 0x7F else " " for ch in raw_path
            )[:256]
            clean_detail = "".join(
                ch if 0x20 <= ord(ch) < 0x7F else " " for ch in (detail or "")
            )[:256]
            audit.record(
                ip=self._client_ip(),
                method=self.command,
                path=clean_path,
                status=status,
                auth_used=bool((self.headers.get("Authorization") or "").strip()),
                detail=clean_detail,
            )
        except Exception:
            return

    def _record_rate_limit_hit(self, bucket: str = "") -> None:
        """Audit hook for 429 responses (Phase 5C - Task C4/C5)."""
        self._audit(429, f"rate_limit:{bucket}" if bucket else "rate_limit")

    # ------------------------------------------------------------------
    # Rate limiting helpers (Phase 5C - Task C4)
    # ------------------------------------------------------------------
    def _client_ip(self) -> str:
        """Bucket key for rate limiting; honours XFF only from loopback peers."""
        return resolve_client_ip(
            self.client_address[0], self.headers.get("X-Forwarded-For")
        )

    def _enforce_rate_limit(self, bucket: str) -> bool:
        """Consumes one token for (client_ip, bucket); sends 429 on denial.

        Returns True when the request may proceed. Runs BEFORE auth so
        token brute-force attempts are throttled by the same budget as
        legitimate traffic.
        """
        limiter = self.rate_limiter
        if limiter is None:
            return True
        allowed, retry_after = limiter.check(self._client_ip(), bucket)
        if allowed:
            return True
        self._record_rate_limit_hit(bucket)
        self._send_json(
            429,
            {"status": "error", "message": "Too Many Requests"},
            extra_headers={"Retry-After": str(max(1, int(retry_after)))},
        )
        return False

    def do_OPTIONS(self):
        """CORS preflight: allows the Mobile app (different origin) to call the REST API."""
        # Keep-alive connections reuse this handler instance; never let a
        # previous request's pending audit detail leak into this one.
        self._pending_audit_detail = None
        self.send_response(204)
        self._send_security_headers(is_html=False)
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
        # Keep-alive connections reuse this handler instance; never let a
        # previous request's pending audit detail leak into this one.
        self._pending_audit_detail = None
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        # Phase 5C (Task C4): token-bucket the cheap JSON read APIs plus the
        # /api/stream handshake, BEFORE auth (review M1) so anonymous 401
        # floods stay throttled (/api/health stays unthrottled so the Docker
        # probe cannot be starved).
        if path in RATE_LIMITED_READ_PATHS and not self._enforce_rate_limit("read"):
            return

        # Phase 5C (Task C2): hardened profile gates read-only API endpoints.
        # Checked before any handler runs so /api/stream can never enter its
        # stream loop (or even send SSE headers) without a valid token.
        if path in GATED_GET_PATHS and self._hardened_gate_active():
            if not self._require_auth():
                return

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

        # 4a. API: Liveness probe (Phase 5C - Task C2). Always open, even in
        # the hardened profile: the Docker HEALTHCHECK probes it over loopback
        # without a token, and it discloses none of the broker topology that
        # keeps /api/info auth-gated.
        elif path == "/api/health":
            self._send_json(
                200,
                {"status": "ok", "connected": bool(self.mqtt_service.connected)},
                send_body=send_body,
            )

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
                limit = min(limit, 1000)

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
            # Phase 5C (Task C4): concurrent-stream cap per IP. Acquired only
            # for real streams (HEAD just gets headers), released when the
            # handler exits; the token was already validated above.
            limiter = self.rate_limiter
            sse_ip = self._client_ip()
            sse_acquired = False
            if limiter is not None and send_body:
                if not limiter.sse_acquire(sse_ip):
                    self._record_rate_limit_hit("sse")
                    self._send_json(
                        429,
                        {"status": "error", "message": "Too Many Requests"},
                        extra_headers={"Retry-After": "1"},
                    )
                    return
                sse_acquired = True
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "keep-alive")
                self._send_security_headers(is_html=False)
                self._send_cors_headers()
                self.end_headers()
                if not send_body:
                    return

                # Phase 5C (Task C5): audit the start of every SSE stream.
                self._audit(200, "sse_start")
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
                except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
                    pass
                finally:
                    self.log_store.unsubscribe(q)
            except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
                pass
            finally:
                if sse_acquired:
                    limiter.sse_release(sse_ip)

        # 9. API: Audit trail (Phase 5C - Task C5). Bearer-gated in hardened
        # (member of GATED_GET_PATHS); paginated for the dashboard.
        elif path == "/api/audit":
            limit = 200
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
                if limit > 1000:
                    self._send_json(
                        400,
                        {"status": "error", "message": "Invalid 'limit' parameter: must not exceed 1000"},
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

            rows = self.audit_log.query(limit=limit, offset=offset) if self.audit_log else []
            self._send_json(200, rows, send_body=send_body)

        else:
            self._send_json(404, {"error": "Not Found"}, send_body=send_body)

    def do_POST(self):
        # Keep-alive connections reuse this handler instance; never let a
        # previous request's pending audit detail leak into this one.
        self._pending_audit_detail = None
        path = urllib.parse.urlparse(self.path).path
        # Phase 5C (Task C4): rate-limit before auth so token brute force is
        # throttled by the same budget as legitimate traffic. Unknown paths
        # are throttled by the write bucket too (review M1): their only
        # outcomes are 401/404 and each 401 writes an audit row, so an
        # anonymous flood must never be unthrottled.
        if path in ("/api/cmd", "/api/clear"):
            if not self._enforce_rate_limit("cmd"):
                return
        else:
            if not self._enforce_rate_limit("write"):
                return
        # Task 4: write endpoints require the configured Bearer/Basic token
        # when SERVER_AUTH_TOKEN is set (no-op while auth is disabled).
        if not self._require_auth():
            return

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
                # Audit the write op with its resource ids (never the payload
                # data, which is untrusted client input — Task C5).
                self._pending_audit_detail = f"command:{device}:{device_id}:{action}"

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
            self._pending_audit_detail = "clear_logs"
            self.log_store.clear()
            self._send_json(200, {"status": "ok"})

        # 2b. API: Register RFID Card
        elif path == "/api/rfid":
            if self.rfid_store is None:
                self._send_json(503, {"status": "error", "message": "RFID whitelist store unavailable"})
                return
            self._pending_audit_detail = "rfid_create"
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
            self._pending_audit_detail = "rule_create"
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
            self._pending_audit_detail = f"rule_toggle:{rule_id}"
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
            self._pending_audit_detail = "rule_test"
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
        self._pending_audit_detail = None
        path = urllib.parse.urlparse(self.path).path
        # Phase 5C (Task C4): rate-limit before auth (see do_POST). Every PUT
        # shares the write budget pre-auth, including unknown paths whose
        # only outcome is a 401/404 (review M1).
        if not self._enforce_rate_limit("write"):
            return
        # Task 4: write endpoints require the configured Bearer/Basic token
        # when SERVER_AUTH_TOKEN is set (no-op while auth is disabled).
        if not self._require_auth():
            return

        # API: Update Rule
        rule_match = re.match(r"^/api/rules/([A-Za-z0-9_-]+)$", path)
        if rule_match:
            rule_id = rule_match.group(1)
            self._pending_audit_detail = f"rule_update:{rule_id}"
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
            self._pending_audit_detail = f"rfid_update:{uid}"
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
        self._pending_audit_detail = None
        path = urllib.parse.urlparse(self.path).path
        # Phase 5C (Task C4): rate-limit before auth (see do_POST). Every
        # DELETE shares the write budget pre-auth, including unknown paths
        # whose only outcome is a 401/404 (review M1).
        if not self._enforce_rate_limit("write"):
            return
        # Task 4: write endpoints require the configured Bearer/Basic token
        # when SERVER_AUTH_TOKEN is set (no-op while auth is disabled).
        if not self._require_auth():
            return

        # API: Delete Rule
        rule_match = re.match(r"^/api/rules/([A-Za-z0-9_-]+)$", path)
        if rule_match:
            rule_id = rule_match.group(1)
            self._pending_audit_detail = f"rule_delete:{rule_id}"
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
            self._pending_audit_detail = f"rfid_delete:{uid}"
            if self.rfid_store.delete_card(uid):
                self._send_json(200, {"status": "ok"})
            else:
                self._send_json(404, {"status": "error", "message": "RFID card not found"})
            return

        self._send_json(404, {"error": "Not Found"})

    def _read_json(self, expect_dict: bool = True) -> dict:
        if self.headers.get("Transfer-Encoding"):
            raise ValueError("Transfer-Encoding is not supported")
        content_length_headers = self.headers.get_all("Content-Length") or []
        if len(content_length_headers) > 1:
            raise ValueError("Duplicate Content-Length headers are not allowed")
        raw_len = content_length_headers[0].strip() if content_length_headers else None
        if raw_len is None:
            raise ValueError("Missing Content-Length header")
        if not (raw_len.isascii() and raw_len.isdigit()):
            raise ValueError("Invalid Content-Length header")
        content_len = int(raw_len)
        if content_len < 0 or content_len > MAX_REQUEST_BODY_BYTES:
            raise ValueError(f"Content-Length must be between 0 and {MAX_REQUEST_BODY_BYTES} bytes")
        if content_len == 0:
            raise ValueError("Empty request body")

        raw_body = self.rfile.read(content_len)
        def _reject_non_finite(token: str):
            raise ValueError(f"Non-finite JSON constant not allowed: {token}")
        try:
            data = json.loads(raw_body.decode("utf-8"), parse_constant=_reject_non_finite)
        except UnicodeDecodeError:
            raise ValueError("Request body must be valid UTF-8")
        except json.JSONDecodeError as e:
            raise ValueError(f"Invalid JSON body: {e.msg}")
        except RecursionError:
            raise ValueError("JSON body nesting depth exceeded")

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
            self._send_security_headers(is_html=content_type.startswith("text/html"))
            self.end_headers()
            if send_body:
                self.wfile.write(content)
        except Exception:
            # Never leak filesystem/exception details to clients (Task 4).
            self._send_json(500, {"error": "Internal server error"}, send_body=send_body)

    # Phase 5C (Task C5): write ops set this before dispatching; the final
    # _send_json of the request records the audit entry with the real status.
    # Per-request instance state (one handler instance per request).
    _pending_audit_detail: Optional[str] = None

    def _send_json(
        self,
        status_code: int,
        data: Any,
        send_body: bool = True,
        extra_headers: Optional[Dict[str, str]] = None,
    ):
        # Phase 5C (review M2): consume the pending write-op detail and commit
        # the audit row BEFORE any response bytes go out, so a client can
        # never observe the 200 before the audit entry exists in SQLite.
        detail = self._pending_audit_detail
        if detail is not None:
            self._pending_audit_detail = None
            self._audit(status_code, detail)
        body = json.dumps(data).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self._send_security_headers(is_html=False)
        # CORS: lets the Mobile app (different origin) consume the REST API.
        # With the default "*" every origin is allowed; with an allowlist only
        # matching request Origins get the header (Task 4).
        self._send_cors_headers()
        for key, value in (extra_headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if send_body:
            self.wfile.write(body)
