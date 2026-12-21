# ESP32 Smart Home — Final Report

> HUST SIPT — Final Project Report & Defense · December 2026
> Repo: <https://github.com/itstheblank/esp32_smart_home>

**Team**

| Member | ID | Module |
|---|---|---|
| Trần Sỹ Nguyên | 20235985 | M1 Wi-Fi/MQTT core |
| Lăng Hồng Nguyệt Anh | 20235885 | M2 PIR/RFID/automation |
| Lương Ngọc Vũ Long | 20235967 | M3 power/wiring/model |
| Hà Đức Dương | 20235923 | M4 mobile app |
| Nguyễn Vũ Anh Khoa | 20235957 | M5 broker/integration/QA |

**Abstract.** We delivered a three-tier ESP32 smart-home system — firmware on an ESP32 DevKit, a Python `http.server`-based backend with an EMQX broker, and a React Native (Expo) mobile client — built to a written contract (MQTT v2.0.0, rule schema, pin map) and hardened end to end. Verification is evidence-first: **1,210 automated tests** pass across server, mobile, firmware (native), and scripts, CI enforces five security gates, and the physical model house is bench-verified. End-to-end device bring-up on the full stack remains honestly marked *PENDING HARDWARE*.

---

## 1. Problem, Objectives, and Scope

Retrofit scenarios in student housing need automation that is cheap, local, and auditable. We scoped six functional requirements (FR1 local control of light/servo door/PIR motion/RFID access; FR2 remote control over MQTT; FR3 event logging with history; FR4 rule-based automation; FR5 mobile dashboard; FR6 secure transport/auth) and five non-functional requirements (NFR1 latency p95 < 500 ms on LAN; NFR2 zero cloud dependency for core control; NFR3 secrets never in the repo; NFR4 OTA disabled by default with fail-closed password; NFR5 recoverable provisioning after power loss).

## 2. System Architecture

Four layers, each independently testable:

1. **Firmware (ESP32, C/C++)** — MQTT client (QoS 0, retain false), pin contract, non-blocking `millis()` loop, RFID replay guard, boot brownout-safe power.
2. **Broker & Backend (Python stdlib)** — EMQX (8883 TLS, non-superuser roles, ACL `smarthome/#`); `http.server` + `ssl` API (8443 HTTPS, Bearer auth, SSE live telemetry, SQLite WAL events + audit); rules engine (`command|notify|webhook`, SSRF DNS-pinned webhook).
3. **Mobile (Expo SDK 58, React Native)** — SSE `GET /api/stream` + REST `POST /api/cmd` over HTTPS :8443, bilingual vi/en, SecureStore tokens, PIN/biometric unlock, cold-join hydrator, watchdog rollback.
4. **Ops & CI** — five security gates (gitleaks, pip-audit, pnpm audit, trivy, CodeQL); scripted monitors; contract drift tests.

Hops: firmware ⇄ broker over **MQTT over TLS**; mobile ⇄ backend over **SSE / REST**. All state transitions and payloads are pinned by written contracts under `docs/contracts/` (MQTT, rule schema, pin map), and contract-drift tests fail the build if code and docs diverge.

## 3. Hardware and Model House

![PLACEHOLDER — replace with the physical model house & wiring photo](images/model-house-circuit.png)

Bench highlights (wiring checklist audited and approved against the pin contract, bench-verified 2026-12-05): the boot brownout was traced to the servo supply and fixed with a dedicated LM2596 5 V rail, eliminating 0°/90° servo sweep brownouts; firmware uses non-blocking `millis()` loops with no `delay()` anywhere; the RFID replay window is 10 s (`RFID_RETRY_DENY_MS`); the door auto-closes after 5 s. The BOM stays under budget — e.g. SG90 servo 46,116 VND, HC-SR501 34,560 VND, LM2596 45,144 VND, 12 V/2 A adapter 46,116 VND, DC jack 11,124 VND — leaving roughly 183,060 VND of headroom.

## 4. Firmware and Contracts

MQTT contract v2.0.0: commands on `smarthome/cmd` bounded at ≤160 B, structured logs on `smarthome/logs` bounded at ≤192 B, QoS 0, `retain false`, and last-will `SYSTEM/OFFLINE`. The rules engine contract is `match`/`conditions`/`actions` with `command`, `notify`, and `webhook` action types plus `cooldownSec`/`durationSec`; rules persist in `server/data/rules.json` and webhooks are SSRF-guarded with DNS pinning. The pin contract (PIR on IO39, servo on IO2, light on IO4, RC522 SPI on SCK 14/MOSI 17/MISO 35/SS 32/RST 33) is enforced by audit and tests.

## 5. Backend and Web Dashboard

![PLACEHOLDER — replace with a screenshot of the HTTPS web dashboard](images/web-dashboard.png)

The backend is deliberately **Python standard library only** (`http.server` + `ssl`) — no Flask/Waitress — with `paho-mqtt` upstream and SQLite (WAL) for events and audit. Features: Bearer auth with rate limiting, SSE live telemetry, energy statistics via `GET /api/stats/energy`, a rules editor, and a single-page dashboard with on/off controls. EMQX runs non-superuser roles with an ACL locked to `smarthome/#`.

## 6. Mobile Application

![PLACEHOLDER — replace with a screenshot of the mobile app](images/mobile-app.png)

Built on Expo SDK 58 (React Native): bilingual vi/en UI, SSE telemetry and REST commands over HTTPS on port 8443 (`GET /api/stream` + `POST /api/cmd` via the Python server — no direct broker connection), tokens in `SecureStore`, PIN/biometric unlock (`expo-local-authentication`), a cold-join hydrator that restores state after connectivity gaps, and a watchdog that rolls back bad releases.

## 7. Security Hardening

Layered controls, each mapped to a threat-model row: TLS everywhere (8883, 8443); Bearer auth plus rate limiting; secret hygiene via gitleaks; dependency and image scanning via pip-audit, pnpm audit, and trivy; CodeQL static analysis; EMQX ACL lockdown. OTA is **off by default**: a build flag (`ENABLE_OTA`) plus a fail-closed password gate. Signed OTA images are a documented future enhancement, not a current claim.

## 8. Verification and Honest Status

| Suite | Command (verified) | Tests passing |
|---|---|---:|
| Server (Python pytest) | `PYTHONPATH=server python3 -m pytest server/tests -q` | 671 |
| Mobile workspace | `pnpm test` (41 files: app, validators, contracts, design tokens) | 436 |
| Firmware (native) | `pio test -e native` (3 suites) | 80 |
| Scripts (unittest) | `python3 -m unittest discover -s scripts/tests` | 23 |
| **Total** | | **1,210** |

CI gates all five security checks on every push. The `scripts/measure_latency.py` benchmark harness (20-sample p95 < 500 ms target) and the End-to-End Hardware Verification Checklist (`docs/test-results/checkpoint2-e2e-checklist.md`) are implemented and ready; end-to-end bench capture remains **PENDING HARDWARE** until the final physical assembly demo recording. Wiring has been bench-verified; full-stack E2E is the single remaining gap.

## 9. Team Contributions

- **Trần Sỹ Nguyên** — MQTT core, contract discipline, server transport.
- **Lăng Hồng Nguyệt Anh** — sensors, RFID replay guard, automation rules.
- **Lương Ngọc Vũ Long** — power design, wiring audit, model house build.
- **Hà Đức Dương** — mobile app, secure storage, hydrator/watchdog.
- **Nguyễn Vũ Anh Khoa** — EMQX roles/ACL, integration testing, QA gates.

## 10. Lessons Learned and Future Work

Lessons: contracts written before code kept firmware, server, and mobile aligned; bench-testing power rails early would have surfaced the brownout sooner; honest pending-hardware tracking beat optimistic claims. Future work: signed OTA, full-stack E2E on hardware, latency certification, and energy-analytics dashboards on the existing stats endpoint.
