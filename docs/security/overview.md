# Security Overview

A concise map of how each component and every connection in this project is secured under the default **`hardened`** profile. For deeper details, see [checklist.md](checklist.md), [threat-model.md](threat-model.md), [runbook.md](runbook.md), [ota.md](ota.md), and [rfid-limitations.md](rfid-limitations.md).

## Architecture & Trust Boundaries

```mermaid
flowchart LR
    ESP["ESP32 Firmware\n(wt32-eth01-secure)"]
    EMQX["EMQX Broker\n(smart-home-emqx)"]
    SRV["Python Server\n(smart-home-web-server)"]
    WEB["Web Dashboard"]
    MOB["Mobile App"]
    WH["External Webhook"]

    ESP -- "MQTTS :8883\n(TLS + CA + esp32 creds)" --> EMQX
    SRV -- "MQTTS :8883\n(TLS + CA + server creds)" --> EMQX
    WEB -- "HTTPS :8443\n(TLSv1.2+ + Bearer)" --> SRV
    MOB -- "HTTPS :8443\n(TLSv1.2+ + Bearer + SSE)" --> SRV
    SRV -- "HTTP/S Egress\n(SSRF blocklist)" --> WH
```

> Neither the web dashboard, mobile app, nor server connects directly to the ESP32. All device traffic goes through EMQX.

---

## 1. Security per Component

| Component | How it is secured |
| --- | --- |
| **ESP32 Firmware** ([security_policy.h](../../src/core/security_policy.h), [mqtt_service.cpp](../../src/core/mqtt_service.cpp)) | • `wt32-eth01-secure` (`SMARTHOME_MQTT_TLS=1`) fails closed unless port, MQTT username/password, and `SMARTHOME_CA_PEM` are all set.<br>• Waits for SNTP wall-clock sync before TLS handshake so cert expiry checks work.<br>• `ArduinoOTA` is compiled out by default (`ENABLE_OTA=0`); `-ota` env fails closed without `LOCAL_OTA_PASSWORD`.<br>• RFID replay guard blocks double-tap within the replay window (see [rfid-limitations.md](rfid-limitations.md)).<br>• Secrets live only in gitignored `src/config.local.h` and are never printed to Serial. |
| **EMQX Broker** ([entrypoint.sh](../../docker/emqx/entrypoint.sh), [acl.conf](../../docker/emqx/acl.conf)) | • Anonymous access **off** (`EMQX_AUTH_ENABLED=true`).<br>• Built-in database auth with **salted SHA-256** hashed passwords (plaintext only in env, never written to disk).<br>• Neither `esp32` nor `server` is a superuser; default-deny ACL (`EMQX_AUTHORIZATION__NO_MATCH=deny`).<br>• Anti-wildcard rule blocks `$SYS/#`, `#`, and `+/#` subscriptions for non-dashboard users.<br>• Refuses the default Erlang cookie under `hardened` (`EMQX_NODE__COOKIE` required).<br>• EMQX admin dashboard (`18083`) is bound to `127.0.0.1` only. |
| **Python Server** ([config.py](../../server/config.py), [main.py](../../server/main.py)) | • Fails fast at startup if `SERVER_AUTH_TOKEN` is empty, `CORS_ALLOWED_ORIGINS` contains `*`, `ALLOW_PRIVATE_WEBHOOK_TARGETS=true`, `MQTT_TLS_INSECURE=true`, or `MQTT_TLS_CA` is missing when MQTT credentials are set.<br>• All `/api/*` endpoints require `Authorization: Bearer <token>` except `/api/health` and `/api/auth/status`.<br>• Per-IP token-bucket rate limits (`RATE_LIMIT_CMD=30/min`, `RATE_LIMIT_WRITE=60/min`, `RATE_LIMIT_READ=240/min`, `RATE_LIMIT_SSE=5`).<br>• Strict command payload validation (allowed devices/actions, ID range `0..255`, max `160` bytes).<br>• SSRF protection blocks private/internal IPs and redirects on rule webhooks.<br>• Durable SQLite **audit log** (`audit_events`) records 401s, 429s, writes, and SSE stream starts. |
| **Web Dashboard** | • Served same-origin over HTTPS; prompts for and attaches the API Bearer token to REST and SSE requests.<br>• Wildcard CORS is rejected in `hardened` mode. |
| **Mobile App** ([secureStorage.ts](../../mobile/mobile_app/src/services/secureStorage.ts), [serverApiClient.ts](../../mobile/mobile_app/src/services/serverApiClient.ts)) | • Talks **only** to the Python server over HTTPS (no direct broker/WSS connection).<br>• Stores the Bearer token in `SecureStore` (not `AsyncStorage`).<br>• Validates commands/contracts before sending. |
| **PKI & Supply Chain** ([scripts/gen-certs.sh](../../scripts/gen-certs.sh)) | • Self-signed 4096-bit Root CA issues separate certs for `broker`, `server`, and `esp32`; private keys are `chmod 0600`.<br>• `certs/`, `.env`, `*.key`, and `src/config.local.h` are gitignored.<br>• CI runs gitleaks, `pip-audit`, `pnpm audit`, Trivy (fs + container images), and CodeQL. |

---

## 2. Security per Connection

| Connection | Transport & Port | Encryption | Auth & Scope |
| --- | --- | --- | --- |
| **ESP32 ↔ EMQX** | MQTTS (`8883`) | TLS (`WiFiClientSecure` verifying `SMARTHOME_CA_PEM`) | Username/password (`esp32` role). ACL: **publish** `smarthome/logs`, **subscribe** `smarthome/cmd`, deny all else. |
| **Server ↔ EMQX** | MQTTS (`8883`, Docker internal network) | TLSv1.2+ (`paho-mqtt` `CERT_REQUIRED` against `/run/certs/ca.crt`) | Username/password (`server` role, non-superuser). ACL: full access to `smarthome/#` only. |
| **Web Dashboard ↔ Server** | HTTPS (`8443` → `5000`) + SSE | TLSv1.2+ (10s handshake timeout) | `Authorization: Bearer <SERVER_AUTH_TOKEN>`, same-origin / explicit CORS allowlist, per-IP rate limits. |
| **Mobile App ↔ Server** | HTTPS (`8443` → `5000`) + SSE | TLSv1.2+ (OS-trusted or installed CA) | `Authorization: Bearer <SERVER_AUTH_TOKEN>` from `SecureStore`, per-IP rate limits. |
| **Server → Webhook** | HTTP/HTTPS egress | TLS when target is `https://` | SSRF blocklist denies private/loopback/link-local IPs and unsafe redirects in `hardened`. |
| **EMQX Admin UI** | HTTP (`127.0.0.1:18083`) | Localhost-only (not exposed to LAN) | EMQX dashboard login. |

---

## 3. Notes & Escape Hatches

- **`legacy` profile:** Setting both `EMQX_SECURITY_PROFILE=legacy` and `SERVER_SECURITY_PROFILE=legacy` (with the full matching block in [.env.example](../../.env.example)) reverts to plaintext/anonymous classroom mode. Never leave `legacy` enabled for real or public deployments.
- **Self-signed CA warning:** Browsers warn on `https://localhost:8443` until `certs/ca.crt` is trusted locally (or TLS is terminated by a public CA like Let's Encrypt via Tailscale Funnel / reverse proxy).
- **Behind Tailscale Funnel:** Funnel terminates TLS publicly on port `443`/`8443`/`10000` using a Let's Encrypt cert and forwards plaintext TCP to localhost, so bind EMQX `1883` to `127.0.0.1` only, keep `EMQX_AUTH_ENABLED=true` + ACLs, and point the ESP32 `SMARTHOME_CA_PEM` at ISRG Root X1.
