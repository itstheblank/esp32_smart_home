# Subsystem Pack: Mobile App & Shared Packages (`mobile/`)

> Load when working on `mobile/packages/*` (`@repo/contracts`, `@repo/validators`, `@repo/design-tokens`) or `mobile/mobile_app/`.

## 1. Wire Contract v2 & Zod SSOT Probes
- **Command builder (`smarthome/cmd`):** Emits exact JSON `{"device":"LIGHT"|"DOOR","id":1,"action":"ON"|"OFF"|"OPEN"|"CLOSE","data":{}}` with `retain=false`, byte size `<= 160`. Rejects `"CLOSED"` as command and rejects deprecated v1 topics.
- **Log parser (`smarthome/logs` via `@repo/validators`):** Fail-closed on invalid JSON, arrays/primitives, missing required fields, negative/non-integer `id`, non-plain-object `data`, or UTF-8 byte length `> 192`.
- **RFID `tagId` & `tagLen`:** Accepts `2..16` hex chars (normalized uppercase); `tagLen` is byte count (`1..8`); if `tagLen` is present, rejects mismatch where `tagId.length !== tagLen * 2`.
- **Device ID scoping:** Ignores or isolates logs whose `id` does not match the target device instance.

## 2. Dual-Layer FSM, Watchdog & Hook Probes
- **Truth Table Sweep (`it.each`):** Verify all transitions in `LIGHT_TRANSITIONS`, `DOOR_TRANSITIONS`, and `BROKER_TRANSITIONS`, proving forbidden jumps are no-ops.
- **Watchdog Disarm on Confirmation:** Sending a command arms watchdog (`3000ms` light / `4000ms` door); receiving matching `smarthome/logs` confirmation **immediately disarms** the timer so no late rollback/jam occurs.
- **Publish Error Rollback:** If `publish()` throws for `LIGHT` or `DOOR`, FSM rolls back immediately to confirmed state and disarms timer (never stuck in `PENDING_*`).
- **Door Jam Preservation:** A `DOOR` log with `success: false` rolls back `PENDING_*` but NEVER clears a physical `JAMMED` state implicitly (only explicit `DOOR_JAM_RESET`).
- **Broker Disconnect Cleanup:** `BROKER_STATUS_CHANGED(false)` disables commands (`canSendCommands = false`), clears pending FSM states back to last verified state, and cancels active watchdogs.

## 3. Reconnect Backoff, RingBuffer & Storage Probes
- **Backoff Progression (`MqttContext`):** Consecutive connection failures increment `reconnectAttempt` (`0 → 1 → 2 ...`) without stale closure; `onSuccess` resets to `0`; manual `disconnect()` cancels pending timer.
- **Real RingBuffer (`ringBuffer.ts` + `LogContext`):** Bounded to `ASYNC_CONFIG.RING_BUFFER_MAX_SIZE` (`50`), newest-first ordering, evicting oldest entries accurately via production code.
- **Fail-Closed Storage Hydration:** Corrupted JSON in `AsyncStorage` never throws unhandled exceptions and falls back safely to defaults.

## 4. Verification Commands
```bash
cd mobile
pnpm test
pnpm validate:contract
pnpm lint
```
