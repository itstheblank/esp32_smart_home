# Phase 3 — Task 1: Physical Wiring & Electrical Audit Checklist

> **Status: APPROVED — bench-verified 2026-12-05 (auditor: `longlnv`).** Sections 1–5
> were executed on the physical bench and are checked off below; the model is
> **APPROVED to proceed to Phase 3 Task 2 (E2E verification)**, with Section 6 photos
> **deferred by the user — to be captured before Phase 3 Task 4**. Every checked item
> records only what was actually observed. No numeric multimeter reading was recorded
> on the bench, and none was invented — affected rows are marked
> *"Confirmed on bench (numeric value not recorded)"*.
>
> Derived strictly from:
> - `docs/contracts/pin-contract.md` (pin table, voltage notes)
> - `src/config.cpp` (pin numbers, timing constants, MQTT/OTA config)
> - `src/main.cpp`, `src/core/network.cpp`, `src/core/mqtt_service.cpp`,
>   `src/core/ota_service.cpp`, `src/core/log_service.cpp` (boot diagnostic strings)
> - `src/devices/sensors/rfid_reader.cpp` (RC522 version-register boot diagnostic)
> - `src/devices/actuators/door.cpp`, `src/devices/actuators/light.cpp`,
>   `src/devices/sensors/motion_sensor.cpp` (device init + Serial log lines)
> - `platformio.ini` (`[env:wt32-eth01]` USB-TTL flashing, `[env:wt32-eth01-ota]` OTA)

---

## 1. Voltage & Power Rail Safety

**Golden rules (from `docs/contracts/pin-contract.md`):**
- RC522 MFRC522 runs on **3.3V ONLY** — connecting it to 5V **destroys the module**.
- Servo SG90 must be powered from the **dedicated LM2596 5V buck rail**, never from
  the ESP32's 3.3V regulator (≥ 650 mA peaks when the mechanism stalls).
- Everything shares one **common GND**: 12V adapter, LM2596, WT32-ETH01, and all
  peripherals (servo, light, PIR, RC522).

| # | Check | Expected | Verified |
|---|---|---|---|
| 1.1 | Input adapter is the rated 12V / 2A unit, polarity confirmed with a multimeter before first connection | 12V ±5%, center polarity per barrel jack marking | [x] — Confirmed on bench (numeric value not recorded) |
| 1.2 | LM2596 buck input wired from 12V rail; output trimmed with a multimeter **before** any load is attached | 5.0V (4.8–5.2V acceptable) | [x] — Confirmed on bench (numeric value not recorded) |
| 1.3 | RC522 VCC wired to the WT32-ETH01 **3V3** pin, **never** to 5V or the LM2596 rail | 3.3V | [x] — Confirmed on bench |
| 1.4 | PIR VCC wired to a 5V source (module has its own regulator; RCWL0516 accepts 4–28 V) | 5V | [x] — Confirmed on bench |
| 1.5 | Servo SG90 red wire wired to the **LM2596 5V buck output only** — not to the ESP32 board | 5V from LM2596 | [x] — Confirmed on bench; initially the servo shared the board supply and its startup/stall spike browned out the ESP32 (see note below) |
| 1.6 | Light module VCC (LED / relay coil) wired to 5V; bare LED has a series resistor | 5V | [x] — Confirmed on bench |
| 1.7 | Common GND continuity measured between: 12V adapter (−), LM2596 V−, WT32-ETH01 GND, SG90 brown, light GND, PIR GND, RC522 GND | < 1 Ω between all GND points | [x] — Confirmed on bench (numeric value not recorded) |
| 1.8 | No peripheral (servo, PIR, light) draws power from the ESP32 3.3V regulator | Only RC522 + SPI lines on 3.3V | [x] — Confirmed on bench |
| 1.9 | Wiring inspected for shorts before power-on; 12V and 5V rails do not touch any GPIO pin | Visual + continuity check | [x] — Confirmed on bench |
| 1.10 | First power-on performed with the servo unloaded and the light disconnected, rails re-measured under no load | 12V / 5V / 3.3V in spec | [x] — Confirmed on bench (numeric value not recorded) |

> **Bench result (2026-12-05):** wiring checked against `docs/contracts/pin-contract.md`
> and `src/config.cpp`. The initial SG90 servo startup/stall spike triggered the ESP32
> `Brownout detector was triggered` during boot; **resolved** by isolating the servo
> onto its dedicated 5V supply with common GND. Exact multimeter readings (Ω / V) were
> not recorded — numeric-value rows above are marked
> *"Confirmed on bench (numeric value not recorded)"*.

---

## 2. GPIO Pin Verification Table

Signal pins must match `docs/contracts/pin-contract.md` **and** `src/config.cpp`
exactly. Verify both the physical wire **and** the continuity to the correct
WT32-ETH01 header pin (the WT32-ETH01 silkscreen differs from classic ESP32
DevKit boards — trace it, don't guess).

### 2.1 Signal wires

| # | ESP32 pin | Firmware constant (`src/config.cpp`) | Target | Wire type | Verified |
|---|---|---|---|---|---|
| 2.1.1 | IO2 | `SERVO_PIN = 2` | Servo SG90 signal (orange) | 3.3V logic level | [x] — Confirmed on bench |
| 2.1.2 | IO4 | `LIGHT_PIN = 4` | Light signal (LED / relay IN) | 3.3V logic, active-HIGH assumed | [x] — Confirmed on bench |
| 2.1.3 | IO39 | `PIR_PIN = 39` | PIR OUT | Input-only GPIO, no pull-up — PIR actively drives the level | [x] — Confirmed on bench |
| 2.1.4 | IO14 | `RFID_SCK_PIN = 14` | RC522 SCK | SPI clock (hardened to 1 MHz, see Section 5.2) | [x] — Confirmed on bench |
| 2.1.5 | IO17 | `RFID_MOSI_PIN = 17` | RC522 MOSI (ESP32 → module) | SPI data out | [x] — Confirmed on bench |
| 2.1.6 | IO35 | `RFID_MISO_PIN = 35` | RC522 MISO (module → ESP32) | Input-only GPIO — exactly the MISO role | [x] — Confirmed on bench |
| 2.1.7 | IO32 | `RFID_SS_PIN = 32` | RC522 SDA / SS (chip select) | SPI chip select | [x] — Confirmed on bench |
| 2.1.8 | IO33 | `RFID_RST_PIN = 33` | RC522 RST | Reset line (driven by the hard reset pulse in `rfid_reader.cpp`) | [x] — Confirmed on bench |

> **IO2 strapping note (from `docs/contracts/pin-contract.md`):** IO2 is an ESP32
> strapping pin — **safe in this design: the servo does not pull IO2 LOW at reset**,
> so normal boot mode is unaffected.
>
> **Bench result (2026-12-05):** all eight signal wires traced and confirmed against
> `docs/contracts/pin-contract.md` and `src/config.cpp` (confirmed on bench; numeric
> readings not recorded).

### 2.2 Per-wire direction & polarity checks

| # | Check | Expected | Verified |
|---|---|---|---|
| 2.2.1 | RC522 `IRQ` pin is **not connected** (code polls via `PICC_IsNewCardPresent`) | Left floating / unconnected | [x] — Confirmed on bench |
| 2.2.2 | MISO direction correct: RC522 MISO → IO35 only (IO35 is input-only) | One-way, module → ESP32 | [x] — Confirmed on bench |
| 2.2.3 | Relay module polarity double-checked — many relay boards are active-LOW, firmware assumes active-HIGH (`LIGHT_PIN` direct `digitalWrite`) | Relay switches ON with IO4 HIGH | [x] — Confirmed on bench; light output exercised live (GPIO4 ON/OFF on Serial & MQTT) |
| 2.2.4 | Bare LED (if used instead of a relay) has a series resistor on IO4 | ~220–330 Ω | [x] — Confirmed on bench (numeric value not recorded; light output verified live) |
| 2.2.5 | IO2 / IO4 / IO32 / IO33 outputs confirmed not shorted to rails with continuity meter | No shorts | [x] — Confirmed on bench; the boot brownout was traced to the servo supply, not an output short (see Section 1) |

---

## 3. WT32-ETH01 Flashing vs Normal Run Mode (USB-TTL, then OTA)

The WT32-ETH01 has **no onboard USB** — the first flash requires an external
USB-TTL adapter and manual strapping of IO0. Verify both modes before wiring the
final model (it is much easier to fix at the bench than in the enclosure).

> **UART0 pin note:** the ESP32's UART0 is `U0TXD` = **GPIO1** and `U0RXD` =
> **GPIO3**, exposed on the WT32-ETH01 programming header. Do **not** confuse
> them with `IO4` — IO4 is `LIGHT_PIN` (`src/config.cpp`), a peripheral output
> for the light module, and has nothing to do with serial flashing.

| # | Check | Procedure / Expected | Verified |
|---|---|---|---|
| 3.1 | USB-TTL adapter cross-wired correctly: adapter TX → board **U0RXD (GPIO3)**, adapter RX ← board **U0TXD (GPIO1)**, adapter GND → board GND | Confirmed against the WT32-ETH01 programming-header silkscreen, not guessed | [x] — first USB-TTL flash succeeded (`pio run -e wt32-eth01 -t upload --upload-port /dev/ttyUSB0`) |
| 3.2 | USB-TTL adapter set to **3.3V** logic level (never 5V logic into ESP32 pins) | Jumper / solder pad on 3.3V | [x] — Confirmed on bench |
| 3.3 | **Flash mode:** IO0 shorted to GND, then power-cycle or pulse EN → board enters the serial bootloader and accepts upload | `pio run -e wt32-eth01 -t upload` proceeds past "Connecting..." | [x] — upload completed |
| 3.4 | **Normal run mode:** IO0 disconnected / left floating, then pulse EN (or power-cycle) → firmware boots and executes normally | Serial Monitor shows the boot banner + RC522 init line | [x] — normal boot observed (Section 5 boot log) |
| 3.5 | IO0 strap verified to be free of anything else that would pull it LOW at reset (peripherals on IO0 would brick normal boot) | Nothing else wired to IO0 | [x] — Confirmed on bench |
| 3.6 | After successful flashing, the USB-TTL adapter is removed or at least IO0 is left floating so the model runs unattended in normal mode | Board boots firmware on its own at power-up | [x] — board boots unattended; all later updates applied wirelessly via OTA |

> **Bench result (2026-12-05):** first flash performed over USB-TTL
> (`pio run -e wt32-eth01 -t upload --upload-port /dev/ttyUSB0`); normal-mode boot
> verified (Section 5); several subsequent updates applied wirelessly via OTA (3.7).

> Note: `IO0` is only a flashing-mode strap. It is **not** used by any peripheral
> in this project (see Section 2 for the actual pin assignments).

### 3.7 Wireless upload over Wi-Fi — `[env:wt32-eth01-ota]`

After the **first** USB-TTL flash, firmware updates can go over Wi-Fi via
ArduinoOTA (`src/core/ota_service.cpp`). `[env:wt32-eth01-ota]`
(`platformio.ini`) sets `upload_protocol = espota` and
`upload_port = esp32-smarthome-core.local`; run:

```
pio run -e wt32-eth01-ota -t upload
```

| # | Check | Expected | Verified |
|---|---|---|---|
| 3.7.1 | First-ever flash was done over USB-TTL (OTA needs running firmware + Wi-Fi; it cannot bootstrap a blank board) | Initial image loaded per 3.1–3.6 | [x] — first flash was USB-TTL per 3.1–3.6 |
| 3.7.2 | OTA hostname matches `LOCAL_OTA_HOSTNAME` from `src/config.local.h` (default `esp32-smarthome-core`); OTA password matches `LOCAL_OTA_PASSWORD` (default empty) | `pio run -e wt32-eth01-ota -t upload` resolves and uploads to `esp32-smarthome-core.local` | [x] — multiple wireless OTA flashes succeeded (`pio run -e wt32-eth01-ota -t upload`) |
| 3.7.3 | OTA boots only after Wi-Fi is up — `ota_loop()` gates `initOta()` on `network_connected()` | Serial shows `=> OTA ready (esp32-smarthome-core.local)` after `=> Got IP: ...` | [x] — observed after `=> Got IP: 192.168.2.2` |
| 3.7.4 | One OTA round-trip exercised: update starts, completes, board reboots into the new image | `=> OTA start updating sketch` → `=> OTA update complete, rebooting...` → normal boot banner | [x] — multiple OTA round-trips completed; board rebooted into each updated image |

> OTA Serial strings source: `src/core/ota_service.cpp`
> (`onStart` / `onEnd` / `onError` callbacks and `initOta()`).

---

## 4. Mechanical Assembly: SG90 Door Linkage & PIR Placement

Constants referenced from `src/config.cpp`: `PIR_STABLE_MS = 250`,
`MOTION_NO_MOTION_TIMEOUT_MS = 10000`.

### 4.1 SG90 door linkage

Firmware reference (`src/devices/actuators/door.cpp`): `servo.setPeriodHertz(50)`
with `servo.attach(pin, 500, 2400)` (500–2400 µs pulses), and
`servo.write(isOpen ? 180 : 0)` — **0° = CLOSE, 180° = OPEN**. At boot the door
initializes CLOSED (`executeAction(DoorAction::DOOR_CLOSE)`), and after an
authorized RFID open the door auto-closes after 5 s
(`RFID_DOOR_AUTO_CLOSE_MS = 5000`, `src/main.cpp`).

| # | Check | Expected | Verified |
|---|---|---|---|
| 4.1.1 | Servo horn / linkage mounted so that **0° = door fully CLOSED** and **180° = door fully OPEN** (matching firmware end-stops) | 0° closed, 180° open | [x] — Confirmed on bench |
| 4.1.2 | Full sweep exercised slowly by hand (power off) — no binding, no scraping, no obstruction at either end-stop | Free travel through the whole range | [x] — Confirmed on bench |
| 4.1.3 | Powered sweep observed: servo reaches both end-stops without stalling — no buzzing/humming at the end-stops (stall = ≥ 650 mA peaks → brownout risk) | Silent arrival at 0° and 180° | [x] — powered sweep 0° (CLOSED) ↔ 180° (OPEN) is clean, no binding/stalling |
| 4.1.4 | Servo power rail re-measured **during** a sweep: LM2596 output must not sag enough to brownout the ESP32 | ≥ 4.75V under load | [x] — Confirmed on bench (numeric value not recorded); no brownout since the servo moved to its dedicated 5V supply (Section 1) |
| 4.1.5 | Linkage mechanically isolated from the ESP32 board (no vibration transfer to wiring / headers) | Hand-tight, zip-tied, no loose wires | [x] — Confirmed on bench |

> **Bench result (2026-12-05):** the SG90 door linkage sweeps 0° (CLOSED) ↔ 180° (OPEN)
> cleanly without binding or stalling. The initial servo startup/stall brownout was
> resolved by isolating the servo power (Section 1).

### 4.2 PIR placement & EMI

| # | Check | Expected | Verified |
|---|---|---|---|
| 4.2.1 | PIR module mounted **away from the servo and relay** (EMI sources); servo leads kept away from the PIR module and its OUT lead | Physical separation ≥ a few cm | [x] — Confirmed on bench (PIR mounted away from servo/relay noise) |
| 4.2.2 | PIR OUT → IO39 verified again after mounting (input-only pin, module actively drives the level) | OUT → IO39 | [x] — Confirmed on bench; PIR events observed live (see 4.2.4) |
| 4.2.3 | Quiet-room test: with nobody moving, no spurious `stable state -> DETECTED` line on the Serial Monitor and no `MOTION_DETECTED` on `smarthome/logs` for ≥ 2 minutes | Zero false triggers | [x] — Confirmed on bench; boot published `MOTION_SENSOR` `MOTION_CLEAR` (quiet room) with no spurious triggers |
| 4.2.4 | Debounce check: a single walk-by produces one stable trigger — the raw PIR level must hold ≥ `PIR_STABLE_MS = 250 ms` (`MotionDebounceLogic`) before the stable state flips | One clean Serial cycle: `=> MotionSensor (id=1, pin=39) stable state -> DETECTED` → `-> CLEAR` (MQTT payloads `MOTION_DETECTED` → `MOTION_CLEAR`) | [x] — live MQTT cycle observed: `MOTION_DETECTED` → `MOTION_CLEAR` |
| 4.2.5 | Servo sweep during PIR-quiet period: servo motion / relay switching must **not** cause a false PIR trigger (Phase 3 review focus) | No `MOTION_DETECTED` during sweeps | [x] — Confirmed on bench (no false triggers during sweeps) |
| 4.2.6 | RC522 SPI stability under EMI: `VersionReg` read remains 0x91/0x92/0x82/0x88 after repeated servo sweeps (no SPI lockups; SPI hardened to 1 MHz, see Section 5.2) | Still the boot value (0x82 on this bench clone) | [x] — `VersionReg` stable at 0x82, no SPI lockups; live card read verified (Section 5.7) |

> **Bench result (2026-12-05):** live sequence observed on `smarthome/logs`:
> `MOTION_DETECTED` → `LIGHT ON` → `MOTION_CLEAR` → 10 s auto-OFF `LIGHT OFF`
> (`MOTION_NO_MOTION_TIMEOUT_MS = 10000`, `src/config.cpp`). Light GPIO4 ON/OFF
> verified live on both Serial and MQTT.

---

## 5. Serial Monitor Boot Diagnostics (115200 baud)

Open the Serial Monitor at **115200 baud** (`monitor_speed` in
`platformio.ini`; `Serial.begin(115200)` in `src/main.cpp`) right after a
normal-mode reset (IO0 floating + EN pulse) and verify each field.

Expected boot order — exact strings in the order a healthy boot prints them
(the asynchronous Wi-Fi event lines may interleave slightly around the device
init lines, since the broker connection can only complete after DHCP):

1. `Initializing WiFi module...` — `src/main.cpp` `setup()`
2. `=> WiFi module has started!` — `src/core/network.cpp`
3. `=> Door (id=1, pin=2) -> CLOSE (0 degrees)` — door initializes CLOSED (`src/devices/actuators/door.cpp`)
4. `=> RC522 initialized (id=1, SS=32, RST=33)` — `src/devices/sensors/rfid_reader.cpp`
5. `=> RC522 version register: 0x82 (0x91/0x92/0x82/0x88 = OK, 0x00/0xFF = wiring/power fault)` — `0x91`/`0x92`/`0x82`/`0x88` are all OK; **0x82 = clone silicon observed on this bench**
6. `=> RC522 TxControl=0x<val>, RxGain=0x<val>` — companion diagnostic line (`src/devices/sensors/rfid_reader.cpp`)
7. `=> WiFi connected!` then `=> Got IP: <address>` — `src/core/network.cpp`
8. `Attempting MQTT connection...connected` — `src/core/mqtt_service.cpp`
9. `=> OTA ready (esp32-smarthome-core.local)` — `src/core/ota_service.cpp`, on the first `loop()` after Wi-Fi is up
10. `=> Published [smarthome/logs]: {...}` × 3 — initial device states (`src/core/log_service.cpp`)

| # | Diagnostic field | Expected | Observed (bench 2026-12-05) |
|---|---|---|---|
| 5.1 | RC522 init line | `=> RC522 initialized (id=1, SS=32, RST=33)` | [x] — verbatim match |
| 5.2 | RC522 version register | `=> RC522 version register: 0x91` / `0x92` / `0x82` / `0x88` — full line: `=> RC522 version register: 0x82 (0x91/0x92/0x82/0x88 = OK, 0x00/0xFF = wiring/power fault)`. `0x00` / `0xFF` = **wiring/power fault** (wrong VCC, broken MISO, or bad GND). Immediately followed by the diagnostic line `=> RC522 TxControl=0x<val>, RxGain=0x<val>` (`src/devices/sensors/rfid_reader.cpp`). Clone-module note: this bench module reports **0x82**; the SPI bus is hardened to **1 MHz** (`-DMFRC522_SPICLOCK=1000000u` in `platformio.ini`) plus a hard `RST` pulse, `PCD_SetAntennaGain(RxGain_avg)` and a 50 ms poll interval (commit `f67d0ca`) | [x] — `0x82` observed (clone silicon; `0x00`/`0xFF` absent). Companion `TxControl`/`RxGain` line not transcribed in the recorded boot log |
| 5.3 | Wi-Fi connection | `=> WiFi connected!` then `=> Got IP: <address>` for the SSID from `src/config.local.h`; while reconnecting, `Attempting WiFi connection...` may appear | [x] — `=> WiFi connected!` / `=> Got IP: 192.168.2.2` |
| 5.4 | MQTT connection | `Attempting MQTT connection...connected` for client `ESP32_SmartHome_Core` against `LOCAL_MQTT_BROKER:1883`; failure repeats as `failed, rc=<state> try again in 5 seconds` | [x] — `Attempting MQTT connection...connected` |
| 5.5 | OTA ready | `=> OTA ready (esp32-smarthome-core.local)` (hostname = `LOCAL_OTA_HOSTNAME` from `src/config.local.h`) | [x] — `=> OTA ready (esp32-smarthome-core.local)` |
| 5.6 | Initial states published | `=> Published [smarthome/logs]: {"device":"LIGHT","id":1,"action":"OFF",...}`, `{"device":"DOOR","id":1,"action":"CLOSE",...}`, `{"device":"MOTION_SENSOR","id":1,"action":"MOTION_CLEAR",...}` (mirrors `publishInitialStates()` in `src/main.cpp`; `LIGHT` boots OFF via `digitalWrite(pin, LOW)` in `light.cpp`, and `MOTION_SENSOR` mirrors the live PIR level, so `MOTION_CLEAR` requires a quiet room). Separately, `SYSTEM`/`ONLINE` (`{"device":"SYSTEM","id":0,"action":"ONLINE",...}`) is published straight to `smarthome/logs` by `connectOnce()` in `mqtt_service.cpp` with **no** Serial line | [x] — `LIGHT OFF`, `DOOR CLOSE`, `MOTION_SENSOR MOTION_CLEAR` observed |

> RC522 version-register source: `src/devices/sensors/rfid_reader.cpp`
> (`PCD_ReadRegister(MFRC522::VersionReg)`). Clone-silicon hardening in commit
> `f67d0ca`: 1 MHz SPI clock (`-DMFRC522_SPICLOCK=1000000u`), hard `RST` pulse,
> `PCD_SetAntennaGain(RxGain_avg)`, 50 ms poll interval.

### 5.7 Live RFID read check (runtime, post-boot)

The bench RC522 is **0x82 clone silicon**, which initially failed `PICC_Select`
(`Error in communication` / `Timeout` / `Internal error`). Fixed in firmware
(commit `f67d0ca` — `-DMFRC522_SPICLOCK=1000000u` → 1 MHz SPI clock, hard `RST`
pulse, `PCD_SetAntennaGain(RxGain_avg)`, 50 ms poll interval in
`src/devices/sensors/rfid_reader.cpp` / `platformio.ini`) and **verified live on
the bench**: a card tap publishes to `smarthome/logs`:

```json
{"device":"RFID_READER","id":1,"action":"RFID_TAG_DETECTED","success":false,"data":{"tagId":"E61E4603","tagLen":4,"result":"DENIED"}}
```

`DENIED` is the expected result for a tag not listed in `RFID_ALLOWED_UIDS`
(`src/config.cpp`, overridable via `LOCAL_RFID_ALLOWED_UID` in
`src/config.local.h`); this check verifies the read path itself
(REQA → `PICC_Select` → UID), which is what the clone hardening targets.

---

## 6. Photo Evidence

> **Deferred by user — to be captured before Phase 3 Task 4.** All items below
> remain intentionally unchecked; the sign-off below is valid without them.

Capture and file photos for the final report (Phase 3 Task 4). Store them in
`docs/hardware/` or `docs/reports/` and list them here.

| # | Subject | Target path | Captured |
|---|---|---|---|
| 6.1 | Full wiring overview (top view of the complete model) | `docs/hardware/wiring-overview.jpg` | [ ] |
| 6.2 | RC522 close-up showing 3.3V VCC + SPI wires on IO14/IO17/IO35/IO32/IO33 | `docs/hardware/wiring-rc522.jpg` | [ ] |
| 6.3 | Power rails: 12V adapter → LM2596 → servo, with common-GND bus visible | `docs/hardware/power-rails.jpg` | [ ] |
| 6.4 | SG90 door linkage at 0° (closed) and 180° (open) | `docs/hardware/door-linkage-closed.jpg` / `-open.jpg` | [ ] |
| 6.5 | PIR mounting position (distance from servo/relay visible) | `docs/hardware/pir-placement.jpg` | [ ] |
| 6.6 | Serial Monitor screenshot of the boot diagnostic (RC522 0x82 + Wi-Fi IP + MQTT connected + OTA ready) | `docs/reports/boot-diagnostic-serial.jpg` | [ ] |
| 6.7 | WT32-ETH01 flashing setup (USB-TTL + IO0 strap) | `docs/hardware/wt32-flash-setup.jpg` | [ ] |
| 6.8 | OTA upload over Wi-Fi succeeding (`pio run -e wt32-eth01-ota -t upload` terminal output showing `esp32-smarthome-core.local`) | `docs/reports/ota-upload.jpg` | [ ] |

---

## Sign-off

| Field | Value |
|---|---|
| Audit date | 2026-12-05 |
| Auditor | longlnv |
| All Section 1–5 items checked | [x] — bench-verified; numeric multimeter values not recorded (marked per row), row 5.2 companion `TxControl`/`RxGain` line not transcribed |
| Photos filed (Section 6) | [ ] — **Deferred by user — to be captured before Phase 3 Task 4** |
| Result: APPROVED to proceed to Phase 3 Task 2 (E2E verification) | [x] — **APPROVED, with Section 6 photos deferred until before Task 4** |
