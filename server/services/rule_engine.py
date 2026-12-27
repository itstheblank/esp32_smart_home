import copy
import http.client
import ipaddress
import json
import math
import os
import socket
import ssl
import tempfile
import threading
import time
import urllib.parse
import uuid
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

try:
    from rich.console import Console
    console = Console()
    HAS_RICH = True
except ImportError:
    console = None
    HAS_RICH = False

from config import Config, validate_command_payload

OPERATORS = [
    "eq", "neq", "gt", "gte", "lt", "lte",
    "contains", "not_contains", "exists", "not_exists"
]
ACTION_TYPES = ["command", "notify", "webhook"]
LOGIC_MODES = ["AND", "OR"]
ENTRY_FIELDS = ["device", "id", "action", "topic", "time", "success", "data", "raw"]


# Phase 5D (Task D1): SSRF blocklist for webhook egress — loopback, RFC1918,
# CGNAT, benchmark, multicast, reserved/broadcast, 0.0.0.0/8, plus IPv6
# loopback/unspecified/ULA/link-local/multicast/deprecated site-local.
# IPv4-mapped IPv6 addresses are unwrapped before the check. TEST-NET
# documentation ranges (192.0.2/24, 198.51.100/24, 203.0.113/24) stay allowed:
# they are the non-routable stand-ins for public hosts used across the test
# suite and documentation.
_BLOCKED_IP_NETWORKS = (
    ipaddress.ip_network("0.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.0.0.0/24"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("198.18.0.0/15"),
    ipaddress.ip_network("224.0.0.0/4"),
    ipaddress.ip_network("240.0.0.0/4"),
    ipaddress.ip_network("255.255.255.255/32"),
    # IPv6 special / embedded-IPv4 SSRF ranges (including deprecated IPv4-compatible,
    # 6to4, NAT64, IPv4-translated, Teredo, discard-only, ORCHID/IETF protocol):
    ipaddress.ip_network("::/96"),
    ipaddress.ip_network("::ffff:0:0:0/96"),
    ipaddress.ip_network("64:ff9b::/96"),
    ipaddress.ip_network("64:ff9b:1::/48"),
    ipaddress.ip_network("100::/64"),
    ipaddress.ip_network("2001::/32"),
    ipaddress.ip_network("2001:10::/28"),
    ipaddress.ip_network("2001:20::/28"),
    ipaddress.ip_network("2002::/16"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
    ipaddress.ip_network("ff00::/8"),
    ipaddress.ip_network("fec0::/10"),
)


def _is_blocked_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        ip_obj = ip_obj.ipv4_mapped
    return any(ip_obj in network for network in _BLOCKED_IP_NETWORKS)


def _allow_private_webhook_targets() -> bool:
    """Lab escape hatch (Phase 5D Task D1): ALLOW_PRIVATE_WEBHOOK_TARGETS=1 is
    honoured only under SERVER_SECURITY_PROFILE=legacy; the hardened profile
    refuses the combination at startup (main.validate_startup_security)."""
    return bool(getattr(Config, "ALLOW_PRIVATE_WEBHOOK_TARGETS", False)) and \
        getattr(Config, "SECURITY_PROFILE", "hardened") == "legacy"


def _validate_webhook_url(url: str) -> Tuple[str, List[str]]:
    """Validate a webhook target and return (url, pinned_ips).

    The URL scheme/host are checked, every DNS answer (or the literal IP)
    is checked against the SSRF blocklist (unless the legacy
    ALLOW_PRIVATE_WEBHOOK_TARGETS escape hatch is active), and a DNS
    failure is rejected (fail closed). Callers must connect only to the
    returned pinned IPs — see _post_webhook_pinned — so the DNS answer used
    for validation is the same one used for the socket (DNS-rebinding
    TOCTOU fix).
    """
    parsed = urllib.parse.urlparse(url)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Webhook action requires a valid 'url' (http/https)")
    try:
        port = parsed.port
    except ValueError:
        raise ValueError("Webhook action 'url' has an invalid port")

    hostname = parsed.hostname.rstrip(".").lower()
    if hostname == "localhost" or hostname.endswith(".localhost") or hostname == "0.0.0.0":
        raise ValueError(f"Webhook target host '{hostname}' is not allowed")

    skip_ip_filter = _allow_private_webhook_targets()

    ip_literal_str = hostname.split("%", 1)[0]
    try:
        ip_obj = ipaddress.ip_address(ip_literal_str)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if not skip_ip_filter and _is_blocked_ip(ip_obj):
            raise ValueError(f"Webhook target IP '{ip_literal_str}' is in a blocked range")
        return url, [str(ip_obj)]

    target_port = port if port is not None else (443 if scheme == "https" else 80)
    try:
        addr_infos = socket.getaddrinfo(hostname, target_port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise ValueError(
            f"Webhook target host '{hostname}' could not be resolved (DNS failure)"
        )

    pinned_ips: List[str] = []
    seen = set()
    for info in addr_infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        resolved_ip_str = str(sockaddr[0]).split("%", 1)[0]
        try:
            resolved_ip = ipaddress.ip_address(resolved_ip_str)
        except ValueError:
            continue
        if not skip_ip_filter and _is_blocked_ip(resolved_ip):
            raise ValueError(
                f"Webhook target host '{hostname}' resolves to blocked IP '{resolved_ip_str}'"
            )
        if resolved_ip_str not in seen:
            seen.add(resolved_ip_str)
            pinned_ips.append(resolved_ip_str)

    if not pinned_ips:
        raise ValueError(f"Webhook target host '{hostname}' resolved to no usable addresses")
    return url, pinned_ips


_WEBHOOK_TIMEOUT = 5
# Phase D review (Medium #1): cap how much of a webhook response body is read
# so a hostile target cannot OOM the rule thread with a huge body.
_WEBHOOK_MAX_RESPONSE_BYTES = 65536


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """HTTPConnection that dials a pre-validated IP instead of re-resolving
    the hostname (Phase 5D Task D2 TOCTOU fix). The inherited request logic
    keeps 'Host: <original host>[:port]' from self.host."""

    def __init__(self, pinned_ip: str, host: str, port: Optional[int] = None,
                 timeout: Optional[float] = None):
        super().__init__(host, port=port, timeout=timeout)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        self.sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)
        try:
            self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection that dials the pre-validated IP while keeping TLS SNI
    and certificate verification bound to the original hostname."""

    def __init__(self, pinned_ip: str, host: str, port: Optional[int] = None,
                 timeout: Optional[float] = None,
                 context: Optional[ssl.SSLContext] = None):
        super().__init__(host, port=port, timeout=timeout, context=context)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def _post_webhook_pinned(url: str, body: bytes, pinned_ips: List[str],
                         ssl_context: Optional[ssl.SSLContext] = None) -> int:
    """POST JSON to `url`, connecting only to the validated `pinned_ips`.

    Redirects are never followed (http.client returns the 3xx response
    verbatim), so no hop can dodge the blocklist or downgrade the scheme.
    The response body is read with a bounded size (never buffered whole).
    For https, a verifying TLS context (CERT_REQUIRED + check_hostname)
    is mandatory: one is created when `ssl_context` is omitted, and a
    context that does not verify certificates is rejected. Returns the
    HTTP status; raises after every pinned IP failed to serve.
    """
    parsed = urllib.parse.urlparse(url)
    scheme = parsed.scheme.lower()
    # Same normalization the validator applies, so SNI and the Host header
    # match the validated hostname exactly (trailing FQDN dot stripped).
    host = (parsed.hostname or "").rstrip(".")
    port = parsed.port if parsed.port is not None else (443 if scheme == "https" else 80)
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"

    if scheme == "https":
        if ssl_context is None:
            ssl_context = ssl.create_default_context()
        if ssl_context.verify_mode != ssl.CERT_REQUIRED or not ssl_context.check_hostname:
            raise ValueError(
                "Webhook TLS context must verify server certificates "
                "(CERT_REQUIRED + check_hostname)"
            )

    last_error: Optional[Exception] = None
    for pinned_ip in pinned_ips:
        try:
            if scheme == "https":
                conn = _PinnedHTTPSConnection(pinned_ip, host, port, _WEBHOOK_TIMEOUT, ssl_context)
            else:
                conn = _PinnedHTTPConnection(pinned_ip, host, port, _WEBHOOK_TIMEOUT)
            try:
                conn.request(
                    "POST", path, body=body,
                    headers={"Content-Type": "application/json", "Connection": "close"},
                )
                resp = conn.getresponse()
                status = resp.status
                resp.read(_WEBHOOK_MAX_RESPONSE_BYTES)
                return status
            finally:
                conn.close()
        except Exception as e:
            last_error = e
    if last_error is not None:
        raise last_error
    raise OSError("no pinned address to dial")


class RuleEngine:
    """Evaluates incoming log entries against user-defined rules and executes actions.

    A rule consists of:
      - match:       coarse pre-filter (device, id) - empty values mean "any"
      - conditions:  list of {field, operator, value} combined via AND/OR logic
      - actions:     list of actions executed when the rule fires:
                       * command -> publish MQTT command via MqttService
                       * notify  -> inject a SYSTEM event into the log stream
                       * webhook -> async HTTP POST with rule context
      - cooldownSec: minimum seconds between two triggers of the same rule

    Rules are persisted as JSON in `rules_file` and survive restarts.
    """

    def __init__(self, mqtt_service, log_store, rules_file: str, max_events: int = 100):
        self.mqtt_service = mqtt_service
        self.log_store = log_store
        self.rules_file = rules_file
        self.max_events = max_events

        self._rules: List[Dict] = []
        self._events: List[Dict] = []
        self._timers: Dict[Tuple[str, int], threading.Timer] = {}
        self._lock = threading.RLock()

        self._load_rules()

    # ------------------------------------------------------------------
    # Persistence
    # ------------------------------------------------------------------
    def _load_rules(self) -> None:
        if not os.path.exists(self.rules_file):
            return
        try:
            with open(self.rules_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, list):
                with self._lock:
                    self._rules = data
                self._print(f"Loaded {len(data)} rule(s) from {os.path.basename(self.rules_file)}")
        except Exception as e:
            self._print(f"WARNING: Could not load rules file ({e}). Starting with empty rule set.")

    def _save_rules(self) -> None:
        tmp_path = None
        try:
            rules_dir = os.path.dirname(os.path.abspath(self.rules_file))
            os.makedirs(rules_dir, exist_ok=True)
            with self._lock:
                snapshot = json.dumps(self._rules, indent=2)
                fd, tmp_path = tempfile.mkstemp(
                    prefix=f".{os.path.basename(self.rules_file)}.",
                    suffix=".tmp",
                    dir=rules_dir,
                )
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(snapshot)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp_path, self.rules_file)
                tmp_path = None
        except Exception as e:
            self._print(f"WARNING: Could not save rules file ({e})")
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass

    def _cancel_rule_timers(self, rule_id: str) -> None:
        with self._lock:
            keys = [k for k in self._timers if k[0] == rule_id]
            for k in keys:
                timer = self._timers.pop(k, None)
                if timer is not None:
                    timer.cancel()

    # ------------------------------------------------------------------
    # CRUD API
    # ------------------------------------------------------------------
    def list_rules(self) -> List[Dict]:
        with self._lock:
            return [copy.deepcopy(r) for r in self._rules]

    def create_rule(self, spec: Dict) -> Dict:
        rule = self._validate(spec)
        rule["id"] = uuid.uuid4().hex[:8]
        rule["createdAt"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        rule["lastTriggered"] = None
        rule["triggerCount"] = 0
        with self._lock:
            self._rules.append(rule)
            self._save_rules()
            saved = copy.deepcopy(rule)
        self._print(f"Rule created: '{saved['name']}' ({saved['id']})")
        return saved

    def update_rule(self, rule_id: str, spec: Dict) -> Optional[Dict]:
        updates = self._validate(spec)
        with self._lock:
            for i, existing in enumerate(self._rules):
                if existing.get("id") == rule_id:
                    self._cancel_rule_timers(rule_id)
                    merged = {**existing, **updates, "id": rule_id}
                    self._rules[i] = merged
                    self._save_rules()
                    self._print(f"Rule updated: '{merged['name']}' ({rule_id})")
                    return copy.deepcopy(merged)
        return None

    def delete_rule(self, rule_id: str) -> bool:
        with self._lock:
            before = len(self._rules)
            self._rules = [r for r in self._rules if r.get("id") != rule_id]
            removed = len(self._rules) < before
            if removed:
                self._cancel_rule_timers(rule_id)
                self._save_rules()
        if removed:
            self._print(f"Rule deleted: {rule_id}")
        return removed

    def set_enabled(self, rule_id: str, enabled: bool) -> Optional[Dict]:
        with self._lock:
            for r in self._rules:
                if r.get("id") == rule_id:
                    r["enabled"] = bool(enabled)
                    if not r["enabled"]:
                        self._cancel_rule_timers(rule_id)
                    self._save_rules()
                    return copy.deepcopy(r)
        return None

    def list_events(self) -> List[Dict]:
        """Returns recent trigger events, newest first."""
        with self._lock:
            events = copy.deepcopy(self._events)
        events.reverse()
        return events

    # ------------------------------------------------------------------
    # Validation
    # ------------------------------------------------------------------
    def _validate(self, spec: Dict) -> Dict:
        if not isinstance(spec, dict):
            raise ValueError("Rule payload must be a JSON object")

        clean: Dict[str, Any] = {}

        name = str(spec.get("name") or "").strip()
        if not name:
            raise ValueError("Rule name is required")
        clean["name"] = name[:100]
        clean["enabled"] = bool(spec.get("enabled", True))

        match = spec.get("match") or {}
        if not isinstance(match, dict):
            raise ValueError("'match' must be an object")
        device = str(match.get("device") or "").strip().upper()
        rule_id_val = match.get("id")
        parsed_id = None
        if rule_id_val not in (None, ""):
            if isinstance(rule_id_val, (bool, float)):
                raise ValueError("Match 'id' must be an integer")
            try:
                parsed_id = int(rule_id_val)
            except (TypeError, ValueError):
                raise ValueError("Match 'id' must be an integer")
        clean["match"] = {"device": device, "id": parsed_id}

        logic = str(spec.get("logic") or "AND").strip().upper()
        if logic not in LOGIC_MODES:
            raise ValueError(f"'logic' must be one of {LOGIC_MODES}")
        clean["logic"] = logic

        conditions = spec.get("conditions") or []
        if not isinstance(conditions, list):
            raise ValueError("'conditions' must be a list")
        clean_conditions = []
        for cond in conditions:
            if not isinstance(cond, dict):
                raise ValueError("Each condition must be an object")
            field = str(cond.get("field") or "").strip()
            operator = str(cond.get("operator") or "").strip()
            if not field:
                raise ValueError("Condition 'field' is required")
            if operator not in OPERATORS:
                raise ValueError(f"Unknown operator '{operator}'. Allowed: {', '.join(OPERATORS)}")
            clean_conditions.append({
                "field": field,
                "operator": operator,
                "value": cond.get("value"),
            })
        clean["conditions"] = clean_conditions

        actions = spec.get("actions") or []
        if not isinstance(actions, list) or len(actions) == 0:
            raise ValueError("At least one action is required")
        clean_actions = []
        for action in actions:
            if not isinstance(action, dict):
                raise ValueError("Each action must be an object")
            a_type = str(action.get("type") or "").strip()
            if a_type not in ACTION_TYPES:
                raise ValueError(f"Unknown action type '{a_type}'. Allowed: {', '.join(ACTION_TYPES)}")
            if a_type == "command":
                data = action["data"] if "data" in action else {}
                dev_id = action.get("id", 1)
                norm_device, norm_id, norm_action, norm_data, _ = validate_command_payload(
                    action.get("device"),
                    dev_id,
                    action.get("action"),
                    data,
                )
                if norm_device == "DOOR" and norm_action == "OPEN":
                    raise ValueError(
                        "Protected policy: dynamic rules cannot issue DOOR OPEN (RFID whitelist only)"
                    )
                dur_raw = action.get("durationSec", 0)
                if isinstance(dur_raw, bool):
                    raise ValueError("Command action 'durationSec' must be a number")
                try:
                    duration = float(dur_raw or 0)
                except (TypeError, ValueError):
                    raise ValueError("Command action 'durationSec' must be a number")
                if math.isnan(duration) or math.isinf(duration) or duration < 0:
                    raise ValueError("Command action 'durationSec' must be >= 0")
                off_action = str(action.get("offAction") or "").strip().upper()
                if duration > 0:
                    if not off_action:
                        raise ValueError("Timed command (durationSec > 0) requires 'offAction' (e.g. OFF / CLOSE)")
                    validate_command_payload(norm_device, norm_id, off_action, norm_data)
                    if norm_device == "DOOR" and off_action == "OPEN":
                        raise ValueError(
                            "Protected policy: dynamic rules cannot issue DOOR OPEN (RFID whitelist only)"
                        )
                clean_actions.append({
                    "type": "command", "device": norm_device, "id": norm_id,
                    "action": norm_action, "data": norm_data,
                    "durationSec": duration, "offAction": off_action,
                })
            elif a_type == "notify":
                clean_actions.append({
                    "type": "notify",
                    "message": str(action.get("message") or "")[:300],
                })
            elif a_type == "webhook":
                url, _pinned_ips = _validate_webhook_url(str(action.get("url") or "").strip())
                payload = action["payload"] if "payload" in action else {}
                if not isinstance(payload, dict):
                    raise ValueError("Webhook action 'payload' must be an object")
                clean_actions.append({"type": "webhook", "url": url, "payload": payload})
        clean["actions"] = clean_actions

        cooldown_raw = spec.get("cooldownSec", 0)
        if isinstance(cooldown_raw, bool):
            raise ValueError("'cooldownSec' must be a number")
        try:
            cooldown = float(cooldown_raw or 0)
        except (TypeError, ValueError):
            raise ValueError("'cooldownSec' must be a number")
        if math.isnan(cooldown) or math.isinf(cooldown) or cooldown < 0:
            raise ValueError("'cooldownSec' must be >= 0")
        clean["cooldownSec"] = cooldown

        return clean

    # ------------------------------------------------------------------
    # Evaluation
    # ------------------------------------------------------------------
    def handle_log(self, entry: Dict) -> None:
        """Listener callback: evaluates every incoming log entry against all rules."""
        try:
            # Never evaluate rule-generated notifications (prevents feedback loops)
            if entry.get("topic") == Config.TOPIC_RULES:
                return

            for rule in self.list_rules():
                if not rule.get("enabled", False):
                    continue
                if not self._matches(rule, entry):
                    continue

                now = time.time()
                with self._lock:
                    stored = self._find(rule["id"])
                    if not stored:
                        continue
                    last = stored.get("lastTriggeredTs") or 0
                    if now - last < float(stored.get("cooldownSec", 0)):
                        continue
                    stored["lastTriggeredTs"] = now
                    stored["lastTriggered"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                    stored["triggerCount"] = int(stored.get("triggerCount", 0)) + 1
                    rule_snapshot = copy.deepcopy(stored)

                results = self._execute_actions(rule_snapshot, entry)
                self._record_event(rule_snapshot, entry, results)
                self._save_rules()
        except Exception as e:
            self._print(f"Rule evaluation error: {e}")

    def test_rule(self, spec: Dict, sample: Dict) -> Dict:
        """Dry-runs a rule (not necessarily persisted) against a sample log entry."""
        rule = self._validate(spec)
        detail = []
        matched_all = True
        for cond in rule["conditions"]:
            actual = self._resolve(sample, cond["field"])
            passed = self._compare(actual, cond["operator"], cond["value"])
            detail.append({
                "field": cond["field"],
                "operator": cond["operator"],
                "expected": cond["value"],
                "actual": actual,
                "passed": passed,
            })
            if not passed:
                matched_all = False

        match_ok = self._match_block_ok(rule, sample)
        conditions_ok = self._combine(rule, [d["passed"] for d in detail])
        return {
            "matched": match_ok and conditions_ok,
            "matchBlockOk": match_ok,
            "conditionResults": detail,
        }

    def _find(self, rule_id: str) -> Optional[Dict]:
        for r in self._rules:
            if r.get("id") == rule_id:
                return r
        return None

    def _match_block_ok(self, rule: Dict, entry: Dict) -> bool:
        match = rule.get("match", {})
        if match.get("device") and str(entry.get("device", "")).upper() != match["device"]:
            return False
        if match.get("id") is not None:
            try:
                if int(entry.get("id", -1)) != int(match["id"]):
                    return False
            except (TypeError, ValueError):
                return False
        return True

    def _combine(self, rule: Dict, results: List[bool]) -> bool:
        if not results:
            return True
        return all(results) if rule.get("logic", "AND") == "AND" else any(results)

    def _matches(self, rule: Dict, entry: Dict) -> bool:
        if not self._match_block_ok(rule, entry):
            return False
        conditions = rule.get("conditions", [])
        if not conditions:
            return True
        results = []
        for cond in conditions:
            actual = self._resolve(entry, cond["field"])
            results.append(self._compare(actual, cond["operator"], cond["value"]))
        return self._combine(rule, results)

    def _resolve(self, entry: Dict, path: str):
        """Resolves a dotted field path against a log entry (e.g. 'data.temperature')."""
        if path in ("device", "id", "action", "topic", "time", "success", "raw"):
            return entry.get(path)
        if path == "data":
            return entry.get("data")
        if path.startswith("data."):
            current = entry.get("data")
            for part in path.split(".")[1:]:
                if isinstance(current, dict) and part in current:
                    current = current[part]
                else:
                    return None
            return current
        return entry.get(path)

    def _compare(self, actual: Any, operator: str, expected: Any) -> bool:
        if operator == "exists":
            return actual is not None
        if operator == "not_exists":
            return actual is None
        if actual is None:
            return False

        if operator == "eq":
            return self._loose_eq(actual, expected)
        if operator == "neq":
            return not self._loose_eq(actual, expected)

        if operator in ("gt", "gte", "lt", "lte"):
            try:
                a = float(actual)
                b = float(expected)
            except (TypeError, ValueError):
                return False
            if operator == "gt":
                return a > b
            if operator == "gte":
                return a >= b
            if operator == "lt":
                return a < b
            return a <= b

        if operator == "contains":
            if isinstance(actual, (list, tuple, set)):
                return expected in actual or str(expected) in [str(x) for x in actual]
            return str(expected) in str(actual)
        if operator == "not_contains":
            if isinstance(actual, (list, tuple, set)):
                return not (expected in actual or str(expected) in [str(x) for x in actual])
            return str(expected) not in str(actual)

        return False

    @staticmethod
    def _loose_eq(actual: Any, expected: Any) -> bool:
        if isinstance(actual, bool):
            if isinstance(expected, bool):
                return actual == expected
            return str(expected).strip().lower() in ("true", "1", "yes") if actual else \
                str(expected).strip().lower() in ("false", "0", "no")
        if actual == expected:
            return True
        try:
            return float(actual) == float(expected)
        except (TypeError, ValueError):
            return str(actual) == str(expected)

    # ------------------------------------------------------------------
    # Actions
    # ------------------------------------------------------------------
    def _execute_actions(self, rule: Dict, entry: Dict) -> List[Dict]:
        results = []
        rule_id = rule["id"]
        for action_index, action in enumerate(rule.get("actions", [])):
            a_type = action.get("type")
            try:
                if a_type == "command":
                    ok = self.mqtt_service.send_command(
                        action["device"], action["id"], action["action"], action.get("data") or {}
                    )
                    detail = f"{action['device']} {action['id']} -> {action['action']}"
                    if not ok:
                        detail += " (MQTT not connected)"
                    results.append({
                        "type": "command",
                        "status": "ok" if ok else "failed",
                        "detail": detail,
                    })
                    duration = float(action.get("durationSec") or 0)
                    if ok and duration > 0:
                        timer_key = (rule_id, action_index)
                        with self._lock:
                            existing_timer = self._timers.pop(timer_key, None)
                            if existing_timer is not None:
                                existing_timer.cancel()
                            current_rule = self._find(rule_id)
                            if current_rule and current_rule.get("enabled", False):
                                timer = threading.Timer(
                                    duration,
                                    self._send_revert_command,
                                    args=(rule_id, action_index, rule["name"], copy.deepcopy(action)),
                                )
                                timer.daemon = True
                                self._timers[timer_key] = timer
                                timer.start()
                elif a_type == "notify":
                    self._add_notify_log(rule, action)
                    results.append({"type": "notify", "status": "ok"})
                elif a_type == "webhook":
                    threading.Thread(
                        target=self._send_webhook, args=(rule, action, entry), daemon=True
                    ).start()
                    results.append({"type": "webhook", "status": "sent", "detail": action["url"]})
            except Exception as e:
                results.append({"type": a_type, "status": "error", "detail": str(e)})
        return results

    def _send_revert_command(self, rule_id: str, action_index: int, rule_name: str, action: Dict) -> None:
        """Fires after durationSec: sends the follow-up command (e.g. OFF / CLOSE)."""
        timer_key = (rule_id, action_index)
        with self._lock:
            if self._timers.get(timer_key) is not threading.current_thread():
                return
            self._timers.pop(timer_key, None)
            current_rule = self._find(rule_id)
            if not current_rule or not current_rule.get("enabled", False):
                return

        ok = self.mqtt_service.send_command(
            action["device"], action["id"], action["offAction"], action.get("data") or {}
        )
        state = "sent" if ok else "FAILED (MQTT not connected)"
        self._print(
            f"Timed revert for rule '{rule_name}': "
            f"{action['device']} {action['id']} -> {action['offAction']} {state}"
        )

    def _add_notify_log(self, rule: Dict, action: Dict) -> None:
        message = action.get("message", "")
        entry = {
            "time": datetime.now().strftime("%H:%M:%S"),
            "topic": Config.TOPIC_RULES,
            "device": "SYSTEM",
            "id": "",
            "action": "RULE_FIRED",
            "success": True,
            "data": {"rule": rule["name"], "message": message},
            "raw": f"[RULE] {rule['name']}: {message}",
        }
        self.log_store.add_log(entry)

    def _send_webhook(self, rule: Dict, action: Dict, entry: Dict) -> None:
        payload = {
            "rule": rule["name"],
            "trigger": {
                "time": entry.get("time"),
                "topic": entry.get("topic"),
                "device": entry.get("device"),
                "id": entry.get("id"),
                "action": entry.get("action"),
                "data": entry.get("data"),
            },
            "payload": action.get("payload") or {},
        }
        body = json.dumps(payload).encode("utf-8")
        try:
            # Re-validate and re-pin at send time; the connection then dials
            # only these validated IPs, so DNS is never consulted again
            # between validation and connect (TOCTOU fix).
            _, pinned_ips = _validate_webhook_url(action["url"])
            status = _post_webhook_pinned(action["url"], body, pinned_ips)
            if 300 <= status < 400:
                self._print(
                    f"Webhook for rule '{rule['name']}' got {status}; redirects are disabled"
                )
            else:
                self._print(f"Webhook for rule '{rule['name']}' responded {status}")
        except Exception as e:
            self._print(f"Webhook for rule '{rule['name']}' failed: {e}")

    def _record_event(self, rule: Dict, entry: Dict, results: List[Dict]) -> None:
        event = {
            "time": datetime.now().strftime("%H:%M:%S"),
            "ruleId": rule.get("id"),
            "ruleName": rule.get("name"),
            "trigger": {
                "device": entry.get("device"),
                "id": entry.get("id"),
                "action": entry.get("action"),
                "data": entry.get("data"),
            },
            "actions": results,
        }
        with self._lock:
            self._events.append(event)
            if len(self._events) > self.max_events:
                self._events.pop(0)

        failed = [r for r in results if r.get("status") not in ("ok", "sent")]
        status = "OK" if not failed else f"{len(failed)} action(s) failed"
        self._print(f"Rule '{rule.get('name')}' triggered [{status}]")

    @staticmethod
    def _print(message: str) -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        if HAS_RICH and console:
            console.print(f"[dim]{ts}[/dim] [bold magenta][RULES][/bold magenta] {message}")
        else:
            print(f"[{ts}] [RULES] {message}")
