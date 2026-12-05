# Phase 3 — Tasks 2 & 3: Checkpoint 2 E2E Acceptance Checklist

> **Status: PENDING HARDWARE.** This is the evidence log for the FR1–FR6 and
> NFR1–NFR5 acceptance runs. Every timestamp, measurement and pass/fail cell is
> intentionally left blank — fill it in **only** during a real bench run with
> the physical model. Never fabricate a value.
>
> **NFR5 rule:** every must-have scenario (FR1–FR6) must pass **twice in a row**
> (Pass 1 and Pass 2 columns). A single pass is not acceptance.

---

## 0. Environment Setup (pre-run)

Complete every item before starting Pass 1. Record the values you used — they
must be reproducible for Pass 2.

| # | Item | Value used | Done |
|---|---|---|---|
| 0.1 | `src/config.local.h` created from `src/config.local.h.example` with the **test LAN SSID + password** | SSID: __________ | [ ] |
| 0.2 | `LOCAL_MQTT_BROKER` in `src/config.local.h` set to the host's LAN IP | Broker IP: __________ | [ ] |
| 0.3 | RFID allowlist contains the authorized UID `C44E0307` (default in `src/config.cpp`, or via `LOCAL_RFID_ALLOWED_UID`) | UID: `C44E0307` | [ ] |
| 0.4 | Firmware flashed in normal run mode (IO0 floating) with the USB-TTL adapter: `pio run -e wt32-eth01 -t upload` | Timestamp: __________ | [ ] |
| 0.5 | Serial Monitor at **115200 baud** confirms: RC522 version register `0x91`/`0x92`, Wi-Fi IP obtained, MQTT connected | IP seen: __________ | [ ] |
| 0.6 | Broker + server started: `docker compose up -d` (`smart-home-emqx` + `smart-home-web-server`) | Timestamp: __________ | [ ] |
| 0.7 | Web dashboard reachable at `http://<broker-ip>:5000` | URL used: __________ | [ ] |
| 0.8 | Mobile app launched on the Android phone (Expo Go via `pnpm dev:mobile`, or an EAS `preview` APK) | Build type: __________ | [ ] |
| 0.9 | Broker IP entered in the mobile app `SettingsScreen` (WebSocket `ws://<broker-ip>:8083/mqtt`) | App broker IP: __________ | [ ] |
| 0.10 | Phone, host and ESP32 are on the same LAN segment; phone Wi-Fi noted for NFR3 toggling | Phone Wi-Fi: __________ | [ ] |
| 0.11 | Physical wiring audit complete (`docs/hardware/wiring-checklist.md` all signed off) | Date: __________ | [ ] |

---

## 1. FR1 & FR2 — Two-way Light & Door Control (Mobile + Web + Physical)

For each surface, command the device and verify **all** of:
the physical hardware changes state, `smarthome/logs` reflects the real state,
both UIs stay synchronized, and **no false watchdog rollbacks** occur (a
`success:false` must never roll back a state that actually succeeded).

| # | Scenario | Surface | Pass 1 | Pass 2 | Timestamps / Notes |
|---|---|---|---|---|---|
| 1.1 | LIGHT ON | Mobile Dashboard | [ ] | [ ] | __________ |
| 1.2 | LIGHT OFF | Mobile Dashboard | [ ] | [ ] | __________ |
| 1.3 | DOOR OPEN | Mobile Dashboard | [ ] | [ ] | __________ |
| 1.4 | DOOR CLOSE | Mobile Dashboard | [ ] | [ ] | __________ |
| 1.5 | LIGHT ON / OFF | Mobile Quick Actions modal | [ ] | [ ] | __________ |
| 1.6 | DOOR OPEN / CLOSE | Mobile Quick Actions modal | [ ] | [ ] | __________ |
| 1.7 | LIGHT ON / OFF | Web Dashboard `:5000` | [ ] | [ ] | __________ |
| 1.8 | DOOR OPEN / CLOSE | Web Dashboard `:5000` | [ ] | [ ] | __________ |
| 1.9 | Physical hardware matches log state after every command above | Physical | [ ] | [ ] | __________ |
| 1.10 | No false watchdog rollbacks (pending state never rolls back after a confirmed success) | Mobile + Web | [ ] | [ ] | __________ |
| 1.11 | Mobile UI and Web UI both show the same final state after each command | Mobile + Web | [ ] | [ ] | __________ |

**Result FR1/FR2:** Pass 1 __________ Pass 2 __________

---

## 2. FR3 — PIR Motion → Light ON + Auto-OFF + Manual Override

Constants: `MOTION_NO_MOTION_TIMEOUT_MS = 10000` (10 s auto-OFF),
`PIR_STABLE_MS = 250` (debounce).

| # | Scenario | Expected | Pass 1 | Pass 2 | Timestamps / Notes |
|---|---|---|---|---|---|
| 2.1 | Trigger PIR (walk-by / wave) | Light turns ON physically | [ ] | [ ] | __________ |
| 2.2 | Same trigger | `MOTION_DETECTED` log appears on Mobile + Web | [ ] | [ ] | __________ |
| 2.3 | Leave the room quiet for 10 s | Light turns OFF automatically after `MOTION_NO_MOTION_TIMEOUT_MS` (10 s) | [ ] | [ ] | __________ |
| 2.4 | Auto-OFF | `MOTION_CLEAR` / `LIGHT OFF` logged, UIs updated | [ ] | [ ] | __________ |
| 2.5 | Trigger PIR, then send `LIGHT OFF` manually (Mobile) | Manual override behaves per the documented Phase 1 spec | [ ] | [ ] | __________ |
| 2.6 | Same as 2.5 via Web `:5000` | Manual override behaves per spec | [ ] | [ ] | __________ |
| 2.7 | No false triggers during servo sweeps / relay switching (EMI check) | No `MOTION_DETECTED` without motion | [ ] | [ ] | __________ |

**Result FR3:** Pass 1 __________ Pass 2 __________

---

## 3. FR4 — RFID Allowlist & Intruder Alert

Allowlisted UID: `C44E0307` (from `src/config.cpp` / `config.local.h`).

| # | Scenario | Expected | Pass 1 | Pass 2 | Timestamps / Notes |
|---|---|---|---|---|---|
| 3.1 | Tap allowlisted card `C44E0307` | Door opens (+ Light turns ON per rule) | [ ] | [ ] | __________ |
| 3.2 | Same tap | Mobile shows `GRANTED` **without** a red security alert | [ ] | [ ] | __________ |
| 3.3 | Same tap | `RFID_READER` `RFID_TAG_DETECTED` log with `data.tagId="C44E0307"`, `data.result="GRANTED"` on Mobile + Web | [ ] | [ ] | __________ |
| 3.4 | Auto-close ~5 s after GRANTED open | Door closes automatically | [ ] | [ ] | __________ |
| 3.5 | Tap unknown card | Door stays closed | [ ] | [ ] | __________ |
| 3.6 | Unknown card | Mobile displays `DENIED` security toast/banner | [ ] | [ ] | __________ |
| 3.7 | Unknown card | `ActivityLogScreen` shows the DENIED entry | [ ] | [ ] | __________ |
| 3.8 | Unknown card | Audit score reflects the alert until acknowledged | [ ] | [ ] | __________ |
| 3.9 | Unknown card | `data.result="DENIED"`, `success:false` in the log stream | [ ] | [ ] | __________ |

**Result FR4:** Pass 1 __________ Pass 2 __________

---

## 4. FR5 & FR6 — Single-Screen Live Status & Activity Log

| # | Scenario | Expected | Pass 1 | Pass 2 | Timestamps / Notes |
|---|---|---|---|---|---|
| 4.1 | Mobile Dashboard layout | Single screen with all 4 device/sensor cards (Light, Door, Motion, RFID) | [ ] | [ ] | __________ |
| 4.2 | Mobile Dashboard header | Broker online status indicator live-updates | [ ] | [ ] | __________ |
| 4.3 | Mobile Dashboard header | ESP32 online status live-updates (SYSTEM `ONLINE`/`OFFLINE` logs) | [ ] | [ ] | __________ |
| 4.4 | Every FR1–FR4 transition | Appends cleanly to `ActivityLogScreen` in order | [ ] | [ ] | __________ |
| 4.5 | Every FR1–FR4 transition | Appears in the Web dashboard SSE event stream at `:5000` | [ ] | [ ] | __________ |
| 4.6 | No duplicate or missing log entries during rapid toggling | Log stream stays consistent | [ ] | [ ] | __________ |

**Result FR5/FR6:** Pass 1 __________ Pass 2 __________

---

## 5. NFR1 — 30-Minute Stability Soak

| # | Check | Expected | Result | Notes |
|---|---|---|---|---|
| 5.1 | Run periodic sensor + toggle traffic continuously for 30 minutes (`periodic_toggle.py` and/or PIR/RFID events) | Start time: __________ | [ ] | __________ |
| 5.2 | 0 brownout / WDT / ESP32 resets during the soak (watch Serial Monitor) | 0 resets | [ ] | __________ |
| 5.3 | 0 heap-leak crashes (no gradual unresponsiveness, no OOM-style disconnects) | 0 crashes | [ ] | __________ |
| 5.4 | 0 unhandled broker disconnects (ESP32, Server, Mobile all stay connected) | 0 disconnects | [ ] | __________ |
| 5.5 | Soak end time | End time: __________ | [ ] | __________ |

---

## 6. NFR2 — 20 Door Open/Close Cycles

Trigger 20 consecutive `DOOR OPEN`/`DOOR CLOSE` cycles via
`scripts/periodic_toggle.py` or the mobile app. (Doors toggle every interval;
count 40 commands = 20 full cycles, or use the script's device/interval flags.)

| # | Check | Expected | Result | Notes |
|---|---|---|---|---|
| 6.1 | 20 OPEN/CLOSE cycles executed | Start time: __________ | [ ] | __________ |
| 6.2 | 0 jams / mechanical stalls during the run | 0 jams | [ ] | __________ |
| 6.3 | 0 ESP32 resets / brownouts under servo load (review focus) | 0 resets | [ ] | __________ |
| 6.4 | Consistent servo travel on every cycle (each cycle reaches 0° closed / 180° open, no partial sweeps) | 20/20 consistent | [ ] | __________ |
| 6.5 | `smarthome/logs` shows a success:true OPEN/CLOSE pair per cycle | 20/20 logged | [ ] | __________ |
| 6.6 | End time | __________ | [ ] | __________ |

---

## 7. NFR3 — Broker & Wi-Fi Outage Recovery (LWT / Resync)

| # | Scenario | Expected | Pass 1 | Pass 2 | Timestamps / Notes |
|---|---|---|---|---|---|
| 7.1 | `docker compose stop broker` (stops `smart-home-emqx`) | Mobile & Web show ESP32 `OFFLINE` via the LWT log and **lock controls cleanly** (no ghost toggles) | [ ] | [ ] | __________ |
| 7.2 | While broker is down | No unhandled crashes on Mobile or Web | [ ] | [ ] | __________ |
| 7.3 | `docker compose start broker` | ESP32 reconnects automatically (no manual reboot) | [ ] | [ ] | __________ |
| 7.4 | After reconnect | Current states are re-synced: `ONLINE` + LIGHT/DOOR/MOTION initial logs published and both UIs show the true hardware state | [ ] | [ ] | __________ |
| 7.5 | Toggle the phone Wi-Fi off → on | Mobile app reconnects and re-syncs automatically | [ ] | [ ] | __________ |
| 7.6 | Toggle the ESP32's Wi-Fi (hotspot/router) off → on | ESP32 reconnects (5 s retry) and re-publishes initial states | [ ] | [ ] | __________ |

**Result NFR3:** Pass 1 __________ Pass 2 __________

---

## 8. NFR4 — Malformed Command Robustness

Publish each payload to `smarthome/cmd` (MQTTX / `scripts/`, QoS 0,
retain=False). The ESP32 must log a `success:false` entry and **remain fully
responsive** to a subsequent valid command.

| # | Payload (topic `smarthome/cmd`) | Expected log | success:false | Still responsive | Pass 1 | Pass 2 | Notes |
|---|---|---|---|---|---|---|---|
| 8.1 | Malformed JSON: `{not valid json` | `UNKNOWN/0/INVALID_JSON`, success:false | [ ] | [ ] | [ ] | [ ] | __________ |
| 8.2 | Unknown device: `{"device":"TV","id":1,"action":"ON","data":{}}` | `TV/1/ON`, success:false | [ ] | [ ] | [ ] | [ ] | __________ |
| 8.3 | Invalid action: `{"device":"LIGHT","id":1,"action":"BLINK","data":{}}` | `LIGHT/1/BLINK`, success:false | [ ] | [ ] | [ ] | [ ] | __________ |
| 8.4 | >192-byte payload (e.g. `"action"` padded with >192 chars of padding) | rejected, success:false, no crash | [ ] | [ ] | [ ] | [ ] | __________ |
| 8.5 | Follow each rejection with a valid `LIGHT ON` | Executes normally (device responsive after abuse) | — | [ ] | [ ] | [ ] | __________ |

**Result NFR4:** Pass 1 __________ Pass 2 __________

---

## 9. Latency Benchmark (`< 500 ms` target, NFR-linked)

Run `scripts/measure_latency.py` over the LAN — 20 `LIGHT ON`/`OFF` commands,
round-trip = `smarthome/cmd` publish → matching `smarthome/logs` reply.

```bash
python3 scripts/measure_latency.py --broker <broker-ip> --count 20 --target-ms 500
```

Fill the table from the script's summary output (copy the real numbers; do not
estimate).

| Run | Device | Count | Received / Sent | Min (ms) | Median (ms) | p95 (ms) | Max (ms) | Target (< 500 ms) | Timestamp |
|---|---|---|---|---|---|---|---|---|---|
| 1 | LIGHT | 20 | __/20 | ____ | ____ | ____ | ____ | PASS / FAIL | __________ |
| 2 | LIGHT | 20 | __/20 | ____ | ____ | ____ | ____ | PASS / FAIL | __________ |

- [ ] p95 < 500 ms achieved in both runs
- Notes / outliers: __________

---

## 10. NFR5 — 2× Repeatability Summary

All FR1–FR6 must-have scenarios were executed twice consecutively (Pass 1,
Pass 2 columns above).

| Scenario group | Pass 1 | Pass 2 | Consecutive? |
|---|---|---|---|
| FR1 & FR2 (Light/Door control) | __________ | __________ | [ ] |
| FR3 (PIR motion) | __________ | __________ | [ ] |
| FR4 (RFID access) | __________ | __________ | [ ] |
| FR5 & FR6 (Live status + log) | __________ | __________ | [ ] |
| NFR3 (outage recovery) | __________ | __________ | [ ] |
| NFR4 (robustness) | __________ | __________ | [ ] |

---

## Sign-off

| Field | Value |
|---|---|
| Test dates (Pass 1 / Pass 2) | __________ / __________ |
| Tester | __________ |
| All FR1–FR6 passed 2× consecutively (NFR5) | [ ] |
| NFR1 / NFR2 / NFR3 / NFR4 passed | [ ] / [ ] / [ ] / [ ] |
| Latency p95 < 500 ms | [ ] |
| Result: Checkpoint 2 E2E ACCEPTED | [ ] |
