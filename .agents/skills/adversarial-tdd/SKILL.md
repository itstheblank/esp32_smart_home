---
name: adversarial-tdd
description: >
  Design and write incremental failing (RED), human-readable, anti-illusion tests
  for esp32_smart_home across Mobile (Vitest), Firmware (PlatformIO Unity native),
  and Server (Python unittest). Use during Phase 1 (Incremental RED) to expand
  domain-invariant coverage slice by slice.
---

# Skill: Incremental Adversarial RED (`esp32_smart_home`)

> **Canonical SSOT:** `docs/testing/TDD-WORKFLOW.md`

## 1. Load Matching Subsystem Pack(s)
Read ONLY the pack(s) matching the subsystem in your current slice:
- `mobile/` (packages & `mobile_app`) → read `packs/pack-mobile-vitest.md`
- `src/` / `test/` (ESP32 C++ native logic) → read `packs/pack-firmware-native.md`
- `server/` (Python web service & rules engine) → read `packs/pack-server-python.md`

## 2. Incremental RED Expansion Principle
Never try to cover 100% of the domain in the first RED pass. Expand tests iteratively per use case / domain invariant:
1. **Pass 1 — Contract Core:** Exact topic (`smarthome/cmd`, `smarthome/logs`), JSON schema, action vocabulary (`CLOSE` vs `CLOSED`, RFID `tagId`/`tagLen` in bytes).
2. **Pass 2 — Boundary & Fail-Closed:** Malformed JSON, missing/wrong-typed fields, byte limits (`160B` cmd / `192B` log), `data` non-object, JSON injection characters.
3. **Pass 3 — State Machine, Concurrency & Timing:** Forbidden transitions, rapid clicks while `PENDING_*`, watchdog arm/disarm/rollback/jam, PIR debounce + `millis()` wrap-around, rule `durationSec` timer cancellation & `cooldownSec`.
4. **Pass 4 — Resilience & Recovery:** Broker disconnect, LWT `SYSTEM/OFFLINE`, corrupt storage hydration, graceful shutdown cleanup.

## 3. Six Anti-Illusion Rules (Zero Fake Tests)
1. **Mock Only at I/O Edges:** Mock only MQTT transport/socket, hardware GPIO/SPI/Servo, `AsyncStorage`, clock/timers, or outbound HTTP. NEVER mock internal validators (`@repo/validators`), reducers (`deviceStateMachine`), adapters (`mqttLogAdapter`), or `RuleEngine`.
2. **Verify Real State & Outputs:** Do not treat `toHaveBeenCalled()` as sole proof of mutation; assert exact returned payloads, FSM states, emitted MQTT JSON, or persisted state.
3. **Ban Weak Primary Assertions:** Never rely on `toBeDefined()`, `toBeTruthy()`, or `not.toThrow()` alone.
4. **Hardcode Independent Expected Values:** Never compute expected outputs by duplicating production logic in the test.
5. **Order & Timer Independence:** Clean up timers, listeners, and storage in `afterEach`/`tearDown`; Vitest suites must pass with `--sequence.shuffle`.
6. **No Silent Test Weakening:** Never delete, `.skip`, or loosen assertions to force GREEN. If a test conflicts with contract SSOT, update contract/test explicitly in Phase 0/1.

## 4. Living Spec Readability
- Use descriptive, behavior-focused titles linking subsystem/invariant (e.g. `[Wire][Door] rejects CLOSED as command and only accepts OPEN/CLOSE`).
- Use truth tables (`it.each` / `subTest`) for FSM transition matrices and boundary payloads.
- Keep each test structured clearly as `// Given`, `// When`, `// Then`.

## 5. RED Proof Verification
Run the targeted test file BEFORE editing production code and confirm it **FAILS on the intended assertion** (not a syntax/import error):
- Mobile: `cd mobile && pnpm --filter <pkg> exec vitest run --reporter=verbose --sequence.shuffle <test-file>`
- Firmware: `pio test -e native -f <test-dir>`
- Server: `python -m unittest <module> -v`
