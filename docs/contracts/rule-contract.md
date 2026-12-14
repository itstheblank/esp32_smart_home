# Rule Contract — 2-Tier Automation Architecture

> **Version:** 2.0.0 (Parallel 2-Tier Model)  
> **Scope:** Firmware local rules (`src/automation/`) + Server dynamic rules (`server/services/rule_engine.py`, `server/data/rules.json`)

The smart home intentionally maintains **two parallel rule tiers** with distinct responsibilities. Keep their schemas, ownership, and execution boundaries separate:

| Tier | Runtime | Primary Role | Works Offline (No Server)? | Storage |
|---|---|---|---|---|
| **Tier 1 — Firmware Local Rules** | ESP32 (`src/automation/`, `src/main.cpp`) | Low-latency safety/offline fallback rules (hard static caps, zero heap allocation) | **Yes** | Compiled / static table (`RULE_MAX_RULES = 8`) |
| **Tier 2 — Server Dynamic Rules** | Python server (`server/services/rule_engine.py`) | User-editable rules via Web UI (`/rules`), multi-condition `AND`/`OR`, timed revert (`durationSec`), `notify` & `webhook` actions | No (requires broker + server) | JSON file (`server/data/rules.json`) |

Both tiers enforce the **protected `DOOR` `OPEN` policy**: dynamic rules must never open the door; only the firmware RFID allowlist (or a direct authenticated user command on `smarthome/cmd`) may open it.

---

## 0. Cross-Tier Invariants (Mandatory for Both Tiers)

1. **MQTT Command Vocabulary Parity:** Every rule action targeting hardware must emit valid [MQTT contract v2.0.0](mqtt-contract.md) commands (`LIGHT`: `ON`/`OFF`; `DOOR`: `OPEN`/`CLOSE` — never `CLOSED`).
2. **Feedback-Loop Prevention:** Rule evaluation must never re-trigger on rule-generated notifications — `RuleEngine.handle_log()` drops any entry whose `topic` equals `smarthome/rules`. (Server-side evaluation runs over `LogStore` entries; both `smarthome/logs` events and `smarthome/cmd` command echoes flow through `LogStore`, so rule authors should scope `match`/`conditions` to device state/event logs.)
3. **Physical Security Guard (Door Protection):** Tier 1 firmware protected rules (e.g. RFID whitelist door open) cannot be overridden or disabled dynamically; Tier 2 dynamic rules that actuate `DOOR` must never issue `DOOR` + `OPEN` — `RuleEngine._validate()` rejects them outright (see §2.5).

---

## 1. Tier 1 — Firmware Local Rules (`src/automation/`)

### 1.1 Implemented Firmware Automation (`src/main.cpp`, `src/automation/`)

In the current firmware build, the core automations run directly as compiled-in logic alongside the pure rule dispatcher:

- **Protected RFID Door Access (`src/main.cpp`):**
  - When `rfid.loop()` emits `RFID_TAG_DETECTED` with `authorized == true` (UID matched `RFID_ALLOWED_UIDS` via `rfid_is_uid_allowed()`), firmware immediately executes `door.executeAction(DoorAction::DOOR_OPEN)` and arms an auto-close timer for **`RFID_DOOR_AUTO_CLOSE_MS = 5000` ms**.
  - After 5000 ms, if the door is still open, firmware executes `door.executeAction(DoorAction::DOOR_CLOSE)`. An external MQTT `DOOR` command disarms this timer via `onExternalDoorCommand()`.
- **`LightAutomation` (`src/automation/light_automation.h`, `src/config.cpp`):**
  - On `MOTION_DETECTED`: cancels any pending auto-off and turns the light `ON` unless `manualOverrideOff` is active or the light is already `ON`.
  - On `MOTION_CLEAR`: clears `manualOverrideOff` and, if the light is `ON`, arms quiet-period auto-off for **`MOTION_NO_MOTION_TIMEOUT_MS = 10000` ms**.
  - On external MQTT `LIGHT` command (`onExternalLightCommand()`): `LIGHT OFF` while motion is active sets `manualOverrideOff = true` and disarms auto-off; `LIGHT ON` clears `manualOverrideOff` and disarms auto-off.

### 1.2 Current Runtime Model (Binary Static Structs)
Implemented in `src/automation/rule.h`, `src/automation/device_action.h`, and `src/automation/rule_engine.h` (pure host-testable headers without `Arduino.h`):

- **Static Caps:** `RULE_MAX_RULES = 8`, `RULE_MAX_ACTIONS = 2` (zero dynamic memory allocation on ESP32).
- **`RuleTrigger`:** `{ uint8_t deviceType; uint8_t deviceId; uint8_t deviceEvent; }`
- **`RuleAction`:** `{ uint8_t deviceType; uint8_t deviceId; uint8_t deviceAction; uint8_t deviceActionParam; }`
- **`Rule`:** `{ uint8_t id; RuleTrigger trigger; RuleAction actions[RULE_MAX_ACTIONS]; uint8_t actionCount; }`
- **Dispatch Semantics (`rule_engine_dispatch`):**
  - Evaluates rules in declaration order (`0 .. ruleCount - 1`).
  - Matches exact `(deviceType, deviceId, deviceEvent)`.
  - Appends up to `RULE_MAX_ACTIONS` per rule without overflowing `outCap`.
  - Null pointers (`rules == nullptr` or `outActions == nullptr`) fail closed and return `0`.
  - Wired into `src/main.cpp` (`rules[]`, `apply_event()`). Currently initialized empty (`ruleCount = 0`) until an on-device rule parser/store lands.

### 1.3 Planned Declarative Schema (Firmware Rule Service Target)
When firmware rule parsing/storage lands, declarative local rules follow this compact JSON representation:

```json
{
  "id": 1,
  "name": "Motion turns light on",
  "description": "When stable motion is detected, switch the light on",
  "enabled": true,
  "trigger": {
    "type": "ChangedTo",
    "device": "motion",
    "field": "result",
    "value": "DETECTED",
    "stableMs": 10000
  },
  "actions": [
    { "device": "light", "command": "ON" }
  ]
}
```

**Supported Trigger Types (target):**
- `ChangedTo`: fires once per state transition into `value` (boot initial publish is **not** a transition).
- `IsForMs`: fires once after continuous hold of `value` for `stableMs`; resets when leaving `value`.
- `EventEquals`: fires once per discrete event whose `field` equals `value` (no replay).

**Action Fields (target):**

| Field | Values | Meaning |
|---|---|---|
| `device` | `light`, `door` | Sink devices only |
| `command` | `ON`, `OFF`, `OPEN`, `CLOSE` | Dispatched via the device's existing `handleCommand()` / `executeAction()`; invalid commands are dropped, state unchanged. Command vocabulary — `CLOSE`, never `CLOSED` |
| (limits) | `RULE_MAX_RULES = 8`, `RULE_MAX_ACTIONS = 2` | Static caps in `src/automation/rule.h` — no dynamic allocation on the ESP32; rules firing in the same cycle execute in declaration order |

**Protected Built-in Rule Invariant:** A compiled firmware rule `rfid-door-open` (whitelisted RFID `GRANTED` → `DOOR OPEN`, 5000 ms auto-close) is protected and cannot be disabled or bypassed by any dynamic rule targeting `DOOR` ← `OPEN`. Rule 2 (`motion-light-off`) lives inside `LightAutomation` because the manual-override interaction is stateful beyond a plain trigger.

---

## 2. Tier 2 — Server Dynamic Rules (`server/`)

Implemented in `server/services/rule_engine.py`, exposed via `server/controllers/api_controller.py`, and persisted in `server/data/rules.json`. The engine evaluates dynamic JSON rules in real time against `LogStore` entries (`smarthome/logs` and `smarthome/cmd`) and ignores `smarthome/rules` notifications to avoid feedback loops.

### 2.1 Rule JSON Schema

```json
{
  "id": "6e7d0d57",
  "name": "Master card C44E0307 - Light 5s",
  "enabled": true,
  "cooldownSec": 0.0,
  "match": {
    "device": "RFID_READER",
    "id": null
  },
  "logic": "AND",
  "conditions": [
    { "field": "data.tagId", "operator": "eq", "value": "C44E0307" }
  ],
  "actions": [
    {
      "type": "command",
      "device": "LIGHT",
      "id": 1,
      "action": "ON",
      "data": {},
      "durationSec": 5.0,
      "offAction": "OFF"
    },
    { "type": "notify", "message": "Master card presented — light ON for 5s" },
    { "type": "webhook", "url": "http://example.com/hook", "payload": {} }
  ]
}
```

> **Note:** A dynamic rule **cannot** issue `DOOR` + `OPEN` (protected policy, §2.5) — door opening is exclusive to the Tier 1 RFID whitelist and direct authenticated user commands.

### 2.2 Field & Validation Rules

| Field | Type / Allowed Values | Constraints |
|---|---|---|
| `id` | string (8-char hex UUID) | Server-generated on create |
| `name` | string (non-empty, max 100 chars) | Required |
| `enabled` | boolean | Default `true`; disabled rules are skipped |
| `match` | `{ device: string, id: int \| null }` | Coarse pre-filter; empty/`null` matches any |
| `logic` | `"AND"` \| `"OR"` | Default `"AND"` |
| `conditions` | array of `{ field, operator, value }` | Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `not_contains`, `exists`, `not_exists`; dotted paths supported under `data.*` |
| `actions` | non-empty array | Action types: `command`, `notify`, `webhook` |
| `actions[].durationSec` | number `>= 0` (for `command`) | If `> 0`, `offAction` is required (e.g. `OFF`, `CLOSE`) |
| `cooldownSec` | number `>= 0` | Minimum interval in seconds between consecutive triggers of the same rule |

### 2.3 Action Semantics

- **`command`:** validated via `validate_command_payload()` (`LIGHT`: `ON`/`OFF`, `DOOR`: `OPEN`/`CLOSE`, <= 160 bytes) and published to `smarthome/cmd`. Supports optional timed revert (`durationSec > 0` requires `offAction`).
- **`notify`:** emits an in-memory `SYSTEM` / `RULE_FIRED` log entry on internal topic `smarthome/rules` for SSE dashboard clients (never published to the MQTT broker).
- **`webhook`:** dispatches an async HTTP POST (`http://` or `https://`). Target URLs are validated by `_validate_webhook_url()`, which rejects non-http(s) schemes, invalid ports, and SSRF targets: `localhost`/`*.localhost`, `0.0.0.0`, and any literal or resolved loopback, link-local, or private/metadata IP in blocked ranges.

### 2.4 Server HTTP API Surface

| Method | Path | Semantics |
|---|---|---|
| `GET` | `/api/rules` | List persisted rules |
| `POST` | `/api/rules` | Validate and create a rule (`201`) |
| `PUT` | `/api/rules/{id}` | Validate and update an existing rule (`200` / `404`) |
| `DELETE` | `/api/rules/{id}` | Remove rule (`200` / `404`) |
| `POST` | `/api/rules/{id}/toggle` | Toggle `enabled` flag |
| `POST` | `/api/rules/test` | Dry-run `{ rule, sample }` with zero side effects |
| `GET` | `/api/rules/events` | Recent trigger history (newest first, bounded by `MAX_RULE_EVENTS`) |

### 2.5 Protected Policy Enforcement
`RuleEngine._validate()` rejects any `command` action (including timed `offAction`) targeting `device == "DOOR"` and `action == "OPEN"` with: `"Protected policy: dynamic rules cannot issue DOOR OPEN (RFID whitelist only)"`.

### 2.6 Tier 2 Reliability Invariants (Target for Server Tests & Refactor)
- **Persistence Integrity:** `rules.json` updates must be atomic (temp file + replace) to avoid corruption on crash/concurrent writes.
- **Timed Revert Safety:** When a timed `command` action (`durationSec > 0`) fires again for the same `(device, id)` or the rule is disabled/deleted, any prior pending revert timer must be cancelled/replaced so an old timer does not cut short a newer session.
- **Topic Filtering:** Rule evaluation must ignore `smarthome/rules` notifications (rule-generated entries must not re-trigger rules).
