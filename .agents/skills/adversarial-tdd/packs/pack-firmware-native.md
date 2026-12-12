# Subsystem Pack: Firmware ESP32 Native Logic (`src/`, `test/`)

> Load when working on pure host-testable C++ logic under `src/` and Unity tests under `test/` (`env:native`).

## 1. Host-Testable Boundary Rule
- Pure logic headers (`*_actions.h`, `*_events.h`, `*_debounce.h`, `rule_engine.h`, `device_action.h`, pure JSON command/log formatters) MUST NOT `#include <Arduino.h>`.
- Time-dependent logic receives `unsigned long nowMs` as a parameter instead of calling `millis()` directly.
- Hardware I/O (`pinMode`, `digitalWrite`, `servo.write`, `MFRC522`, `PubSubClient`) stays in `.cpp` files verified via `pio run` and final board check.

## 2. Core Probes for Firmware Native Tests (Unity)
- **Actuator Command Parsing:** Exact uppercase `"ON"`/`"OFF"` and `"OPEN"`/`"CLOSE"` only; reject lowercase, whitespace, trailing `\n`, quotes, `"CLOSED"`, and `nullptr`.
- **PIR Debounce (`MotionDebounceLogic`):** Rejects glitches shorter than `PIR_STABLE_MS`; emits transition once when held `>= stableMs`; handles `unsigned long` `millis()` wrap-around (`0xFFFFFFF0UL` → `0x00000100UL`).
- **Rule Engine (`rule_engine_dispatch`):** Exact `(deviceType, deviceId, deviceEvent)` match, declaration order execution, `RULE_MAX_ACTIONS` and `outCap` bounds protection, `nullptr` fail-closed.
- **JSON Serialization & Command Dispatch Bounds:** Static `char` buffer checks (`<= 192B` logs, `<= 160B` cmd); proper JSON escaping of special characters (`"`, `\`) so malformed commands never emit broken JSON on `smarthome/logs`; RFID hex formatting produces `tagLen` bytes = `2 * tagLen` uppercase hex chars (`1..8` bytes).

## 3. Verification Commands
```bash
pio test -e native
pio run
```
