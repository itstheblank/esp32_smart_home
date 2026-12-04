# Rule contract

This repository has **two distinct automation/rule layers**. Keep their schemas, ownership, and execution boundaries separate:

1. **Part A — Firmware Built-in Rules & Pure Engine** (`src/automation/`, `src/main.cpp`): compiled-in ESP32 safety/UX behaviors (RFID door access + auto-close, PIR light automation) plus a static-capacity C++ rule table dispatcher (`RULE_MAX_RULES = 8`, `RULE_MAX_ACTIONS = 2`).
2. **Part B — Server Dynamic Rules Engine** (`server/services/rule_engine.py`, documented in `server/README.md`): host-side Python rules persisted in `server/data/rules.json`, evaluated over `LogStore` entries, and managed via HTTP API (`/api/rules*`).

Both layers enforce the **protected `DOOR` `OPEN` policy**: dynamic rules must never open the door; only the firmware RFID allowlist (or direct authenticated user command on `smarthome/cmd`) may open it.

---

## Part A — Firmware Built-in Rules & Pure Engine

### 1. Implemented Firmware Automation (`src/main.cpp`, `src/automation/`)

In the current firmware build, the two core automations run directly as compiled-in logic alongside the pure rule dispatcher:

- **Protected RFID Door Access (`src/main.cpp`):**
  - When `rfid.loop()` emits `RFID_TAG_DETECTED` with `authorized == true` (UID matched `RFID_ALLOWED_UIDS` via `rfid_is_uid_allowed()`), firmware immediately executes `door.executeAction(DoorAction::DOOR_OPEN)` and arms an auto-close timer for **`RFID_DOOR_AUTO_CLOSE_MS = 5000` ms**.
  - After 5000 ms, if the door is still open, firmware executes `door.executeAction(DoorAction::DOOR_CLOSE)`. An external MQTT `DOOR` command disarms this timer via `onExternalDoorCommand()`.
- **`LightAutomation` (`src/automation/light_automation.h`, `src/config.cpp`):**
  - On `MOTION_DETECTED`: cancels any pending auto-off and turns the light `ON` unless `manualOverrideOff` is active or the light is already `ON`.
  - On `MOTION_CLEAR`: clears `manualOverrideOff` and, if the light is `ON`, arms quiet-period auto-off for **`MOTION_NO_MOTION_TIMEOUT_MS = 10000` ms**.
  - On external MQTT `LIGHT` command (`onExternalLightCommand()`): `LIGHT OFF` while motion is active sets `manualOverrideOff = true` and disarms auto-off; `LIGHT ON` clears `manualOverrideOff` and disarms auto-off.
- **Pure C++ Rule Table Dispatcher (`src/automation/rule.h`, `src/automation/rule_engine.h`, `src/automation/device_action.h`):**
  - Host-testable static-capacity engine (`rule_engine_dispatch()`, `RULE_MAX_RULES = 8`, `RULE_MAX_ACTIONS = 2`) wired into `src/main.cpp` (`rules[]`, `apply_event()`). Currently initialized empty (`ruleCount = 0`) until an on-device rule parser/store lands.

### 2. Firmware Rule Schema (Target C++ / On-Device Contract)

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

### 3. Firmware Rule Fields

| Field | Type / values | Meaning |
|---|---|---|
| `id` | integer, incremental | Rule identifier, assigned in declaration order (1, 2, 3, …), used in logs |
| `name` | string, short | Human-readable label shown in the app |
| `description` | string | One-line explanation of what the rule does and why |
| `enabled` | boolean | `false` — the engine ignores the rule entirely |
| `trigger` | object | What fires the rule — see §4 |
| `actions` | array, max 2 | What to do, executed in order — see §5 |

### 4. Firmware Trigger Fields

| Field | Values | Meaning |
|---|---|---|
| `type` | `ChangedTo` | Fires once per state transition into `value`; the initial publish at boot is **not** a transition |
| | `IsForMs` | Fires once per continuous hold of `value` for `stableMs`; resets whenever the state leaves `value` |
| | `EventEquals` | Fires once per event occurrence whose `field` equals `value`; no replay, missed events are lost |
| `device` | `motion`, `rfid` | Source devices only |
| `field` | event field name | Only for `EventEquals` — e.g. `result` |
| `value` | string | State value (`DETECTED`, `CLEAR`) or event value (`GRANTED`, `DENIED`) |
| `stableMs` | integer, ms | Only for `IsForMs` |

### 5. Firmware Action Fields

| Field | Values | Meaning |
|---|---|---|
| `device` | `light`, `door` | Sink devices only |
| `command` | `ON`, `OFF`, `OPEN`, `CLOSE` | Dispatched via the device's existing `handleCommand()` / `executeAction()`; invalid commands are dropped, state unchanged. Command vocabulary — `CLOSE`, never `CLOSED` |
| (limits) | `RULE_MAX_RULES = 8`, `RULE_MAX_ACTIONS = 2` | Static caps in `src/automation/rule.h` — no dynamic allocation on the ESP32; rules firing in the same cycle execute in declaration order |

### 6. Built-in Rules (Reference Specification)

```json
[
  {
    "id": 1,
    "name": "Motion turns light on",
    "description": "When stable motion is detected, switch the light on",
    "enabled": true,
    "trigger": { "type": "ChangedTo", "device": "motion", "value": "DETECTED" },
    "actions": [ { "device": "light", "command": "ON" } ]
  },
  {
    "id": 2,
    "name": "No-motion timeout",
    "description": "Turn the light off after motion has been clear for a while",
    "enabled": true,
    "trigger": { "type": "IsForMs", "device": "motion", "value": "CLEAR", "stableMs": 10000 },
    "actions": [ { "device": "light", "command": "OFF" } ]
  },
  {
    "id": 3,
    "name": "RFID opens door",
    "description": "Open the door when a whitelisted card is presented",
    "enabled": true,
    "trigger": { "type": "EventEquals", "device": "rfid", "field": "result", "value": "GRANTED" },
    "actions": [ { "device": "door", "command": "OPEN" } ]
  }
]
```

- **Rule 3 (`rfid-door-open`) is protected:** compiled into `src/main.cpp` with a 5000 ms auto-close timer, and cannot be disabled or overridden by any dynamic rule. Any dynamic rule engine must reject rules whose action is `DOOR` + `OPEN` — otherwise any trigger could open the door and defeat the RFID whitelist.
- **Rule 2 (`motion-light-off`) lives inside `LightAutomation`** (`src/automation/light_automation.h`) because the manual-override interaction (`manualOverrideOff` when `LIGHT OFF` arrives while motion is active) is stateful beyond a plain trigger.

---

## Part B — Server Dynamic Rules Engine (`server/`)

The Python web service (`server/services/rule_engine.py`, detailed in `server/README.md`) evaluates dynamic JSON rules in real time against `LogStore` entries (`smarthome/logs` and `smarthome/cmd`) and ignores `smarthome/rules` notifications to avoid feedback loops.

### 1. Server Rule Schema

```json
{
  "name": "Night motion notification",
  "enabled": true,
  "cooldownSec": 30,
  "match": { "device": "MOTION_SENSOR", "id": 1 },
  "logic": "AND",
  "conditions": [
    { "field": "action", "operator": "eq", "value": "MOTION_DETECTED" }
  ],
  "actions": [
    {
      "type": "command",
      "device": "LIGHT",
      "id": 1,
      "action": "ON",
      "data": {},
      "durationSec": 60,
      "offAction": "OFF"
    },
    { "type": "notify", "message": "Motion detected — light ON for 60s" },
    { "type": "webhook", "url": "http://example.com/hook", "payload": {} }
  ]
}
```

### 2. Server Rule Semantics & Constraints

- **Trigger matching:** `match` pre-filters on `device` (uppercase string, empty = any) and `id` (integer or `null` = any), followed by `conditions` (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `not_contains`, `exists`, `not_exists` over dotted paths like `device`, `id`, `action`, `topic`, `success`, `data`, `data.*`) combined with `logic` (`AND` or `OR`).
- **Cooldown:** `cooldownSec >= 0` prevents repeated triggers of the same rule within the window.
- **Actions:**
  - `command`: validated via `validate_command_payload()` (`LIGHT`: `ON`/`OFF`, `DOOR`: `OPEN`/`CLOSE`, <= 192 bytes) and published to `smarthome/cmd`. Supports optional timed revert (`durationSec > 0` requires `offAction`).
  - `notify`: emits an in-memory `SYSTEM` / `RULE_FIRED` log entry on internal topic `smarthome/rules` for SSE dashboard clients (never published to the MQTT broker).
  - `webhook`: dispatches an async HTTP POST (`http://` or `https://`, blocking loopback/private/link-local hosts).
- **Protected Policy Enforcement:** `RuleEngine._validate_rule_spec()` rejects any `command` action (including timed `offAction`) targeting `device == "DOOR"` and `action == "OPEN"` with: `"Protected policy: dynamic rules cannot issue DOOR OPEN (RFID whitelist only)"`.
- **Persistence & API:** Stored in `server/data/rules.json`; managed via `/api/rules`, `/api/rules/{id}`, `/api/rules/{id}/toggle`, `/api/rules/test`, and `/api/rules/events`.
