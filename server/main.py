#!/usr/bin/env python3
"""
Smart Home MQTT Test Server & Web Service
Entrypoint for launching the server.
"""

import argparse
import os
import ssl
import sys
from http.server import HTTPServer
from socketserver import ThreadingMixIn

from config import Config
from controllers.api_controller import build_default_rate_limiter
from services.audit_log import AuditLog
from services.event_db import EventDatabase
from services.log_store import LogStore
from services.mqtt_service import MqttService
from services.rule_engine import RuleEngine
from services.rfid_store import RfidWhitelistStore
from controllers.api_controller import ApiController

try:
    from rich.console import Console
    console = Console()
    HAS_RICH = True
except ImportError:
    console = None
    HAS_RICH = False


# Phase E (review H1): how long the worker thread waits for the client to
# complete its TLS handshake after the TCP connection was accepted. Long
# enough for slow-but-honest browsers/mobiles; short enough that a stalled
# client frees its thread promptly.
TLS_HANDSHAKE_TIMEOUT_SECONDS = 10.0


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    """Multi-threaded HTTP Server for handling concurrent requests and SSE streams.

    Phase E (review H1): when TLS is enabled the accepted socket is wrapped
    here with ``do_handshake_on_connect=False`` and the handshake is completed
    inside the worker thread (``process_request_thread``). The accept loop
    therefore never performs a handshake itself: a TCP client that connects
    but never sends a ClientHello (port scanner, half-open probe) can only
    stall its own worker thread — never ``serve_forever()`` and the other
    clients behind it.
    """

    daemon_threads = True
    # Set by main() when the HTTPS listener is enabled; None keeps plain HTTP.
    tls_ssl_context: ssl.SSLContext | None = None

    def get_request(self):
        request, client_address = super().get_request()
        if self.tls_ssl_context is None:
            return request, client_address
        # Wrap WITHOUT blocking the accept loop on the handshake.
        tls_socket = self.tls_ssl_context.wrap_socket(
            request, server_side=True, do_handshake_on_connect=False
        )
        return tls_socket, client_address

    def process_request_thread(self, request, client_address):
        if isinstance(request, ssl.SSLSocket):
            try:
                # Bound the handshake: a stalled or malicious client holds
                # only its own worker thread for at most this long.
                request.settimeout(TLS_HANDSHAKE_TIMEOUT_SECONDS)
                request.do_handshake()
            except (ssl.SSLError, TimeoutError, OSError):
                # Handshake failed or stalled (HTTP client on the TLS port,
                # port scan, ClientHello never sent): drop the connection
                # quietly. Every other worker thread and the accept loop
                # keep running.
                self.shutdown_request(request)
                return
            finally:
                # Clear the handshake timeout again: long-lived handlers
                # (SSE /api/stream) must never be cut off by it.
                try:
                    request.settimeout(None)
                except OSError:
                    pass
        super().process_request_thread(request, client_address)


def parse_args():
    parser = argparse.ArgumentParser(description="Smart Home MQTT Test Web Service")
    parser.add_argument(
        "--broker", "-b",
        default=Config.BROKER_HOST,
        help=f"MQTT Broker host (default: {Config.BROKER_HOST})"
    )
    parser.add_argument(
        "--port", "-p",
        type=int,
        default=Config.BROKER_PORT,
        help=f"MQTT Broker port (default: {Config.BROKER_PORT})"
    )
    parser.add_argument(
        "--web-port", "-w",
        type=int,
        default=Config.WEB_PORT,
        help=f"Web server port (default: {Config.WEB_PORT})"
    )
    return parser.parse_args()


def validate_startup_security(
    profile: str,
    auth_token: str,
    cors_allowed_origins: str = "",
    allow_private_webhook_targets: bool = False,
    *,
    mqtt_username: str = "",
    mqtt_password: str = "",
    mqtt_tls_ca: str = "",
    mqtt_tls_insecure: bool = False,
) -> None:
    """Fails fast on unsafe startup combinations (Phase 5C - Tasks C1/C3,
    Phase 5D - Task D1, Phase E - Task E1).

    Mirrors the EMQX entrypoint pattern: under the default "hardened" profile
    the server refuses to start without a non-empty SERVER_AUTH_TOKEN, and
    refuses any wildcard "*" entry in CORS_ALLOWED_ORIGINS — whether the whole
    value or one entry of a comma-separated allowlist (wildcard CORS with
    Bearer auth lets any website read authenticated API responses; finding
    N1). It also refuses ALLOW_PRIVATE_WEBHOOK_TARGETS, whose SSRF escape
    hatch only makes sense for the legacy classroom profile. Phase E1 adds
    the broker-link guards: MQTT_TLS_INSECURE=true is legacy-only (never run
    with certificate verification disabled), MQTT credentials configured
    without MQTT_TLS_CA are refused (they would cross the wire in plaintext
    on the mqtts-less listener), and a configured MQTT_TLS_CA must point at
    an existing, readable file in every profile (review L1: a typo'd path
    must fail fast with a clear message instead of a paho traceback). An
    unauthenticated, wildcard-CORS, private-target, insecure-TLS or
    plaintext-credential deployment can only ever happen through an
    explicit, deliberate `SERVER_SECURITY_PROFILE=legacy` opt-out.
    """
    if profile == "hardened" and not (auth_token or "").strip():
        print(
            "SECURITY: SERVER_SECURITY_PROFILE=hardened requires a non-empty SERVER_AUTH_TOKEN.\n"
            "  Set SERVER_AUTH_TOKEN (generate one with: openssl rand -hex 32) or\n"
            "  explicitly opt out with SERVER_SECURITY_PROFILE=legacy.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    cors_entries = {
        entry.strip() for entry in (cors_allowed_origins or "").split(",")
    }
    if profile == "hardened" and "*" in cors_entries:
        print(
            'SECURITY: SERVER_SECURITY_PROFILE=hardened rejects a "*" entry in\n'
            "  CORS_ALLOWED_ORIGINS (wildcard CORS with Bearer auth is unsafe).\n"
            '  List allowed origins explicitly (e.g. CORS_ALLOWED_ORIGINS="http://localhost:8081")\n'
            "  or explicitly opt out with SERVER_SECURITY_PROFILE=legacy.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    if profile == "hardened" and allow_private_webhook_targets:
        print(
            "SECURITY: ALLOW_PRIVATE_WEBHOOK_TARGETS=1 is only permitted with\n"
            "  SERVER_SECURITY_PROFILE=legacy (webhook targets inside private IP\n"
            "  ranges enable SSRF against your internal network).\n"
            "  Unset ALLOW_PRIVATE_WEBHOOK_TARGETS or switch to the legacy profile.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    if profile == "hardened" and mqtt_tls_insecure:
        print(
            "SECURITY: SERVER_SECURITY_PROFILE=hardened rejects MQTT_TLS_INSECURE=true\n"
            "  (it disables broker certificate verification, enabling MITM attacks).\n"
            "  Unset MQTT_TLS_INSECURE or switch to the legacy profile.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    has_mqtt_credentials = bool((mqtt_username or "").strip()) or bool(
        (mqtt_password or "").strip()
    )
    if profile == "hardened" and has_mqtt_credentials and not (mqtt_tls_ca or "").strip():
        print(
            "SECURITY: SERVER_SECURITY_PROFILE=hardened requires MQTT_TLS_CA when\n"
            "  MQTT_USERNAME/MQTT_PASSWORD are configured (broker credentials must\n"
            "  not cross the wire over plaintext MQTT).\n"
            "  Set MQTT_TLS_CA to the broker CA certificate (e.g. /run/certs/ca.crt,\n"
            "  generated by scripts/gen-certs.sh) or switch to the legacy profile.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    # Phase E (review L1): a configured CA must exist and be readable in
    # EVERY profile — paho would otherwise raise a raw FileNotFoundError /
    # IsADirectoryError traceback at MqttService setup. Only an UNSET
    # MQTT_TLS_CA is a legitimate configuration (the legacy escape hatch).
    if (mqtt_tls_ca or "").strip():
        ca_path = mqtt_tls_ca.strip()
        if not os.path.isfile(ca_path) or not os.access(ca_path, os.R_OK):
            print(
                f"SECURITY: MQTT_TLS_CA={ca_path!r} does not exist or is not readable\n"
                "  by this process. Generate the PKI with scripts/gen-certs.sh and\n"
                "  mount the CA file (see docker-compose.yml), or unset MQTT_TLS_CA\n"
                "  to disable broker certificate verification.",
                file=sys.stderr,
            )
            raise SystemExit(1)


def validate_web_tls(cert_path: str, key_path: str) -> None:
    """Fails fast on a broken WEB_TLS_CERT/WEB_TLS_KEY pair (Phase E - Task E2).

    The two env vars are a set: one without the other would silently bind a
    half-configured listener, so the server refuses to start (SystemExit(1))
    with a clear stderr message. When both are configured, each file must
    exist and be readable — a typo'd path must not surface later as a cryptic
    SSL handshake error on first browser visit.
    """
    cert_set = bool((cert_path or "").strip())
    key_set = bool((key_path or "").strip())
    if cert_set != key_set:
        missing, configured = (
            ("WEB_TLS_KEY", "WEB_TLS_CERT") if cert_set else ("WEB_TLS_CERT", "WEB_TLS_KEY")
        )
        print(
            f"SECURITY: {configured} is set but {missing} is empty — the HTTPS\n"
            "  listener needs the certificate AND its private key together.\n"
            f"  Set {missing} as well, or unset {configured} to serve plain HTTP.",
            file=sys.stderr,
        )
        raise SystemExit(1)
    if not cert_set:
        return
    for env_name, path in (("WEB_TLS_CERT", cert_path), ("WEB_TLS_KEY", key_path)):
        if not os.path.isfile(path) or not os.access(path, os.R_OK):
            print(
                f"SECURITY: {env_name}={path!r} does not exist or is not readable\n"
                "  by this process. Generate the PKI with scripts/gen-certs.sh and\n"
                "  mount the files (see docker-compose.yml), or unset the WEB_TLS_*\n"
                "  pair to serve plain HTTP.",
                file=sys.stderr,
            )
            raise SystemExit(1)


def build_web_ssl_context(cert_path: str, key_path: str) -> ssl.SSLContext:
    """Builds the server-side TLS context for the web listener (Task E2).

    stdlib only: TLSv1.2 minimum, server certificate chain loaded from the
    configured paths. Callers wrap the listening socket with the returned
    context (server_side=True) to serve HTTPS on WEB_PORT.
    """
    ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ssl_ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ssl_ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)
    return ssl_ctx


def main():
    args = parse_args()

    # Update config with CLI values
    Config.BROKER_HOST = args.broker
    Config.BROKER_PORT = args.port
    Config.WEB_PORT = args.web_port

    # Phase 5C: refuse unsafe startup combinations before anything binds.
    # Phase E1: the MQTT broker-link posture (credentials vs CA, insecure TLS)
    # is validated alongside the HTTP guards.
    validate_startup_security(
        Config.SECURITY_PROFILE,
        Config.SERVER_AUTH_TOKEN,
        Config.CORS_ALLOWED_ORIGINS,
        Config.ALLOW_PRIVATE_WEBHOOK_TARGETS,
        mqtt_username=Config.MQTT_USERNAME,
        mqtt_password=Config.MQTT_PASSWORD,
        mqtt_tls_ca=Config.MQTT_TLS_CA,
        mqtt_tls_insecure=Config.MQTT_TLS_INSECURE,
    )
    if (
        Config.SECURITY_PROFILE == "hardened"
        and 0 < len((Config.SERVER_AUTH_TOKEN or "").strip()) < 32
    ):
        print(
            "SECURITY WARNING: SERVER_AUTH_TOKEN is shorter than 32 characters; "
            "generate a strong secret with: openssl rand -hex 32",
            file=sys.stderr,
        )

    # Phase E2: native HTTPS on WEB_PORT. The cert/key pair is validated
    # before anything binds; when both are set the listening socket is
    # wrapped in TLS further down.
    web_tls_cert = (Config.WEB_TLS_CERT or "").strip()
    web_tls_key = (Config.WEB_TLS_KEY or "").strip()
    validate_web_tls(web_tls_cert, web_tls_key)
    web_tls_enabled = bool(web_tls_cert) and bool(web_tls_key)
    dashboard_scheme = "https" if web_tls_enabled else "http"

    if HAS_RICH and console:
        console.print("[bold blue]============================================[/bold blue]")
        console.print("[bold blue]🏠 Starting Smart Home Web Service[/bold blue]")
        console.print(f"MQTT Broker: [cyan]{Config.BROKER_HOST}:{Config.BROKER_PORT}[/cyan]")
        console.print(
            f"Web Dashboard: [bold green]{dashboard_scheme}://localhost:{Config.WEB_PORT}[/bold green]"
        )
        console.print("[bold blue]============================================[/bold blue]\n")
    else:
        print("============================================")
        print("🏠 Starting Smart Home Web Service")
        print(f"MQTT Broker: {Config.BROKER_HOST}:{Config.BROKER_PORT}")
        print(f"Web Dashboard: {dashboard_scheme}://localhost:{Config.WEB_PORT}")
        print("============================================\n")

    # 1. Initialize Services
    event_db = EventDatabase(db_path=Config.DB_FILE, max_events=Config.MAX_DB_EVENTS)
    log_store = LogStore(max_history=Config.MAX_LOG_HISTORY, event_db=event_db)
    mqtt_service = MqttService(
        log_store=log_store,
        broker_host=Config.BROKER_HOST,
        broker_port=Config.BROKER_PORT,
        username=Config.MQTT_USERNAME,
        password=Config.MQTT_PASSWORD,
        tls_ca_certs=Config.MQTT_TLS_CA,
        tls_insecure=Config.MQTT_TLS_INSECURE,
    )
    rule_engine = RuleEngine(
        mqtt_service=mqtt_service,
        log_store=log_store,
        rules_file=Config.RULES_FILE,
        max_events=Config.MAX_RULE_EVENTS
    )
    rfid_store = RfidWhitelistStore(rfid_file=Config.RFID_FILE)

    # 2. Inject dependencies into Controller
    ApiController.log_store = log_store
    ApiController.mqtt_service = mqtt_service
    ApiController.rule_engine = rule_engine
    ApiController.rfid_store = rfid_store
    # Task 4: HTTP API protection (empty token = auth disabled, "*" = any origin).
    # Phase 5C: the security profile flows through DI so the controller gates
    # GET/HEAD endpoints (hardened) while legacy keeps them open.
    ApiController.auth_token = Config.SERVER_AUTH_TOKEN
    ApiController.cors_allowed_origins = Config.CORS_ALLOWED_ORIGINS
    ApiController.security_profile = Config.SECURITY_PROFILE
    # Phase 5C (Task C4): per-IP rate limiting from Config.
    ApiController.rate_limiter = build_default_rate_limiter()
    # Phase 5C (Task C5): durable audit trail (shares the events SQLite file).
    audit_log = AuditLog(db_path=Config.AUDIT_DB_FILE, max_rows=Config.AUDIT_MAX_ROWS)
    ApiController.audit_log = audit_log

    # 3. Evaluate every incoming log against the rules
    log_store.add_listener(rule_engine.handle_log)

    # 4. Start MQTT loop in background
    mqtt_service.start()

    # 5. Start HTTP(S) Server
    server_address = (Config.WEB_HOST, Config.WEB_PORT)
    httpd = ThreadedHTTPServer(server_address, ApiController)
    if web_tls_enabled:
        # Phase E2 (Task E2): serve HTTPS on WEB_PORT with the stdlib ssl
        # module — no reverse proxy, no new dependency. Review H1: the
        # context is handed to the server class, which wraps every accepted
        # socket and completes the handshake inside the worker thread, so a
        # stalled client can never block the accept loop.
        httpd.tls_ssl_context = build_web_ssl_context(web_tls_cert, web_tls_key)

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nGracefully shutting down web service...")
    finally:
        mqtt_service.stop()
        httpd.server_close()
        event_db.close()
        audit_log.close()
        print("Service stopped.")


if __name__ == "__main__":
    main()
