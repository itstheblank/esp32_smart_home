# Threat Model — ESP32 Smart Home (Phase 5)

Status: shipped in Phase 5 (tasks A–I) · Plan: [plans/phase-5-security-hardening.md](../../plans/phase-5-security-hardening.md)
Related: [runbook.md](runbook.md) · [checklist.md](checklist.md) · [ota.md](ota.md) · [rfid-limitations.md](rfid-limitations.md)

## 1. Assets worth protecting

| Asset | Impact if compromised |
| --- | --- |
| Door actuator (servo) | Physical entry to the modelled space |
| MQTT broker (EMQX) | Full command/log channel control → spoofed device state, forged commands |
| `SERVER_AUTH_TOKEN` / broker role passwords | API access, broker impersonation |
| PKI (`certs/ca.key`) | Ability to mint trusted certs for every TLS endpoint (MITM) |
| Firmware image on ESP32 | Persistent device control via OTA |
| Audit/event history (`server/data/*.db`) | Tamper evidence for access events |

## 2. Components & trust boundaries

```text
                       TRUST BOUNDARY B1 (browser)
 ┌──────────────────┐  HTTPS 8443 (TLS, private CA)   ┌─────────────────────┐
 │ Browser dashboard│────────────────────────────────►│ Python web server    │
 └──────────────────┘  + Bearer (write endpoints)     │ (hardened profile)   │
                                                      │  · rate limiting     │
                       TRUST BOUNDARY B2 (mobile)     │  · audit (SQLite)    │
 ┌──────────────────┐  HTTPS 8443 + Bearer            │  · SSRF-pinned egress│
 │ Mobile app (Expo)│────────────────────────────────►└─────────┬───────────┘
 │ (SecureStore)    │   SSE GET /api/stream                      │ MQTTS 8883
 └──────────────────┘   + REST POST /api/cmd                     │ (CA-verified)
                                                                 ▼
                                                      ┌─────────────────────┐
                                                      │ EMQX broker          │
                                                      │ (auth on, ACL, TLS) │
 TRUST BOUNDARY B3 (device LAN)                       └─────────▲───────────┘
 ┌──────────────────┐                                          │ MQTTS 8883
 │ ESP32 WT32-ETH01 │──────────────────────────────────────────┘
 │ (secure env)     │  (esp32 role creds + CA, TLS; legacy env = plaintext)
 └──────────────────┘
            │
            ▼  Rule engine webhook egress (pinned DNS, private-range deny)
       External HTTP(S) targets
```

| Boundary | Threats addressed |
| --- | --- |
| **B1 — Browser ↔ Server** | Passive LAN eavesdropping, cross-origin abuse (CORS), unauthenticated reads/writes, credential-free tampering |
| **B2 — Mobile ↔ backend** | Plaintext HTTP on shared Wi-Fi, token theft from plaintext storage |
| **B3 — Device LAN (ESP32, OTA, RFID)** | Firmware replacement (OTA), replayed/cloned RFID tags, anonymous broker access from any LAN host |
| **Egress** | SSRF into internal network via rule-engine webhooks (DNS rebinding / redirect TOCTOU) |

## 3. Transmission controls (T1–T7)

| # | Link | Control shipped in Phase 5 |
| --- | --- | --- |
| **T1** | Browser ↔ Server | Native TLS on the web listener (`WEB_TLS_CERT`/`WEB_TLS_KEY`, stdlib `ssl`), published on **8443**; `curl --cacert certs/ca.crt https://localhost:8443/api/health` verifies; hardened profile refuses plaintext-mode drift (atomic compose contract, `test_compose_enforces_phase_e_atomic_mqtts_contract`) |
| **T2** | Mobile ↔ Server | Every server call carries `Authorization: Bearer` via `ServerApiClient`; token resolved from SecureStore; https default scheme; cold-join hydration goes through the client (no raw authless `fetch`) |
| **T3** | Mobile ↔ Server (transport) | SSE `GET /api/stream` + REST `POST /api/cmd` over **HTTPS `:8443`** (post WSS→SSE migration — no direct mobile→EMQX connection and no broker role credentials on the device); TLS validation delegated to the platform trust store (see residual risk R4 for Expo Go + private CA) |
| **T4** | Server ↔ EMQX | `mqtts://:8883` with CA verification (`MQTT_TLS_CA`), scoped non-superuser `server` role, ACL-limited to `smarthome/#`; `MQTT_TLS_INSECURE` is legacy-only and fail-fast refused in hardened |
| **T5** | ESP32 ↔ EMQX | `wt32-eth01-secure` env: `WiFiClientSecure` + `setCACert`, port 8883, `esp32` role credentials required (fail-closed when empty); legacy plaintext env kept only as the documented classroom escape hatch |
| **T6** | OTA | OTA **disabled by default** (`#ifndef ENABLE_OTA`); the `-ota` env opts in and refuses to start ArduinoOTA without a password (fail-closed); plaintext-protocol residual risk documented in [ota.md](ota.md); signed OTA recorded as Phase 6 candidate |
| **T7** | Server → webhook egress | RFC1918/ULA/CGNAT/link-local/loopback deny-list, DNS-failure rejects (fail-closed, fixes the `gaierror` pass-through), pinned-IP connect between validation and `socket.create_connection`, redirects disabled in hardened profile |

## 4. Endpoint controls (E1–E14)

| # | Gap (audit) | Control shipped |
| --- | --- | --- |
| **E1** | Server auth off by default | `SERVER_SECURITY_PROFILE=hardened` (default): non-empty `SERVER_AUTH_TOKEN` required at startup, fail-fast in `main.py` |
| **E2** | All GETs open | Hardened gates every `/api/*` GET/HEAD behind Bearer except `/api/health` and `/api/auth/status` (deliberately public: liveness probe + login-state check) |
| **E3** | CORS `*` default | Default empty allowlist; hardened refuses `*` at startup |
| **E4** | No rate limiting | Token buckets per `(client_ip, bucket)`: cmd 30/min, write 60/min, read 240/min, SSE 5/IP → `429` + `Retry-After` + audit row |
| **E5** | No audit trail | SQLite `audit_events` (401s, 429s, writes, SSE starts), bounded retention, `GET /api/audit` (Bearer-gated) |
| **E6** | Webhook SSRF | Covered by T7 above |
| **E7** | EMQX anonymous default | `EMQX_SECURITY_PROFILE=hardened`, `EMQX_AUTH_ENABLED=true` by default; entrypoint fails fast when auth is on without the role passwords (`esp32`, `server`) |
| **E8** | Server role is superuser | Bootstrap marks `server` non-superuser; ACL grant `smarthome/#` only |
| **E9** | OTA enabled, no password | Covered by T6 above |
| **E10** | RFID UID-only auth | Device-side 10 s replay window (`DENIED`/`REPLAY_WINDOW` log, no door action), server-side whitelist (`/api/rfid`), GRANTED/DENIED logging surfaced in the app; residual risks in [rfid-limitations.md](rfid-limitations.md) |
| **E11** | Door unlock unauthenticated | Mobile DOOR OPEN requires biometric/PIN gate (`AuthContext.requireUnlock()`); exponential lockout after repeated failures; CLOSE stays ungated (safety) |
| **E12** | `ServerApiClient` unwired | Production-wired: cold join + all server calls go through the client with auth, timeout and 401 surfacing |
| **E13** | Plaintext local storage | The server API token and the PIN credential (`{salt, hash}`) live in `expo-secure-store` (Keychain/Keystore), not AsyncStorage; retired WSS broker credentials are stripped by the one-time cleanup migration |
| **E14** | No CI security scanning | [security.yml](../../.github/workflows/security.yml): gitleaks + pip-audit + pnpm audit + trivy (fs & images) + CodeQL; [.github/dependabot.yml](../../.github/dependabot.yml): pip/npm/docker/github-actions weekly updates |

## 5. Documented residual risks (accepted for Phase 5)

| # | Risk | Why it is accepted | Where it lives |
| --- | --- | --- | --- |
| **R1** | **PIN KDF offline brute-force.** The mobile PIN credential is an iterated SHA-256 chain (`sm-auth-v2` prefix, fixed round count). If an attacker extracts `{salt, hash}` from a rooted device's SecureStore, a 4–8 digit PIN space can be searched offline quickly — the iteration count raises the cost but does not make it expensive against GPUs. | Mitigated by the device lockout (online path) and SecureStore hardware backing; a memory-hard KDF (PBKDF2/scrypt/Argon2 via a native module) is out of scope for the JS/Expo runtime without adding native deps. | `mobile/mobile_app/src/services/unlockGate.ts` |
| **R2** | **MIFARE UID cloning + alternating-tap bypass.** The reader authorises by UID only, and the replay window stores only the *last accepted* UID — alternating two cards (legit + clone) re-arms the slot, so A → B → A taps are each accepted even inside the 10 s window. Cloning a UID costs cents with magic/gen1a cards. | Requires repeated physical presence at the reader, leaves a GRANTED/DENIED trail in `smarthome/logs` and the audit surface; the proper fix (DESFire challenge-response) needs new card stock. | [rfid-limitations.md](rfid-limitations.md) |
| **R3** | **Local OTA is plaintext.** Even password-protected, the ArduinoOTA protocol transmits the challenge and image in cleartext and never verifies image provenance — a LAN attacker can sniff credentials or replay an image; a stolen password equals firmware control. | OTA is opt-in only (`-ota` env, bench-only), disabled in the shipped default env; signed OTA (`esp_https_ota` + manifest) is the Phase 6 fix. | [ota.md](ota.md) |
| **R4** | **Expo Go cannot trust a private CA for HTTPS/SSE.** The mobile SSE/REST clients (XHR/fetch-based `ServerStreamClient`/`ServerApiClient`) delegate TLS to the platform network stack; inside Expo Go there is no way to install our `certs/ca.crt` as a trust anchor for the JS network layer, so `https://` to the private-CA server fails validation in Expo Go. HTTPS/SSE with a **publicly trusted** cert (e.g. Let's Encrypt + LAN DNS on `:8443`) works in Expo Go; private-CA HTTPS requires a dev/production build or OS-trust-store CA installation. | Classroom/lab devices can install the CA into the OS trust store or use a public cert; custom in-JS pinning would need a native networking layer (Phase 6 candidate). | `mobile/mobile_app/src/services/serverStreamClient.ts` + `serverApiClient.ts`; plan §Task F2 note |
| **R5** | **Legacy escape hatch is a real downgrade.** The classroom `legacy` profile removes broker auth, TLS and API gating in one explicit `.env` set. Anyone who can edit `.env` can silently downgrade a deployment. | The hatch is env-only, never a default, and the compose/tests pin the hardened defaults; runbook documents verifying the active profile after any change. | [runbook.md](runbook.md) §4, `.env.example` |
| **R6** | **Broker-controlled log suppression.** An attacker controlling the broker can drop `DENIED`/`REPLAY_WINDOW` logs or forge `GRANTED` logs, hiding abuse. Phase 5 TLS+auth shrinks but does not eliminate this (broker compromise is game over for the data plane). | Broker dashboard is loopback-published (`127.0.0.1:18083`); role ACLs limit blast radius; server-side audit rows persist independently of device logs. | Plan §5B/5C |

## 6. Out of scope / Phase 6 candidates

- Signed OTA with `esp_https_ota` + manifest verification (hardware notes in [ota.md](ota.md)).
- DESFire EV2/EV3 or MIFARE sector challenge-response for RFID.
- Memory-hard PIN KDF via a native module; server-side challenge flow for door unlock.
- Mutual TLS for ESP32 (`esp32.crt`/`esp32.key` are already generated by `scripts/gen-certs.sh` for this purpose).
- Reverse proxy (Caddy/nginx) sidecar with HSTS and auto-renewing public certs for internet-facing deployments.
