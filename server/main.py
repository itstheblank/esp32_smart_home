#!/usr/bin/env python3
"""
Smart Home MQTT Test Server & Web Service
Entrypoint for launching the server.
"""

import argparse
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


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    """Multi-threaded HTTP Server for handling concurrent requests and SSE streams."""
    daemon_threads = True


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
) -> None:
    """Fails fast on unsafe startup combinations (Phase 5C - Tasks C1/C3,
    Phase 5D - Task D1).

    Mirrors the EMQX entrypoint pattern: under the default "hardened" profile
    the server refuses to start without a non-empty SERVER_AUTH_TOKEN, and
    refuses any wildcard "*" entry in CORS_ALLOWED_ORIGINS — whether the whole
    value or one entry of a comma-separated allowlist (wildcard CORS with
    Bearer auth lets any website read authenticated API responses; finding
    N1). It also refuses ALLOW_PRIVATE_WEBHOOK_TARGETS, whose SSRF escape
    hatch only makes sense for the legacy classroom profile. An unauthenticated,
    wildcard-CORS or private-target deployment can only ever happen through an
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


def main():
    args = parse_args()

    # Update config with CLI values
    Config.BROKER_HOST = args.broker
    Config.BROKER_PORT = args.port
    Config.WEB_PORT = args.web_port

    # Phase 5C: refuse unsafe startup combinations before anything binds.
    validate_startup_security(
        Config.SECURITY_PROFILE,
        Config.SERVER_AUTH_TOKEN,
        Config.CORS_ALLOWED_ORIGINS,
        Config.ALLOW_PRIVATE_WEBHOOK_TARGETS,
    )

    if HAS_RICH and console:
        console.print("[bold blue]============================================[/bold blue]")
        console.print("[bold blue]🏠 Starting Smart Home Web Service[/bold blue]")
        console.print(f"MQTT Broker: [cyan]{Config.BROKER_HOST}:{Config.BROKER_PORT}[/cyan]")
        console.print(f"Web Dashboard: [bold green]http://localhost:{Config.WEB_PORT}[/bold green]")
        console.print("[bold blue]============================================[/bold blue]\n")
    else:
        print("============================================")
        print("🏠 Starting Smart Home Web Service")
        print(f"MQTT Broker: {Config.BROKER_HOST}:{Config.BROKER_PORT}")
        print(f"Web Dashboard: http://localhost:{Config.WEB_PORT}")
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

    # 5. Start HTTP Server
    server_address = (Config.WEB_HOST, Config.WEB_PORT)
    httpd = ThreadedHTTPServer(server_address, ApiController)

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
