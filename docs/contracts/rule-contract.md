# Rule Contract — 2-Tier Automation Architecture

> **Version:** 2.0.0 (Parallel 2-Tier Model)  
> **Scope:** Firmware local rules (`src/automation/`) + Server dynamic rules (`server/services/rule_engine.py`, `server/data/rules.json`)

The smart home intentionally maintains **two parallel rule tiers** with distinct responsibilities:

| Tier | Runtime | Primary Role | Works Offline (No Server)? | Storage |
|---|---|---|---|---|
| **Tier 1 — Firmware Local Rules** | ESP32 (`src/automation/`) | Low-latency safety/offline fallback rules (hard static caps, zero heap allocation) | **Yes** | Compiled / static table (`RULE_MAX_RULES = 8`) |
| **Tier 2 — Server Dynamic Rules** | Python server (`server/services/rule_engine.py`) | User-editable rules via Web UI (`/rules`), multi-condition `AND`/`OR`, timed revert (`durationSec`), `notify` & `webhook` actions | No (requires broker + server) | JSON file (`server/data/rules.json`) |

---

## 0. Cross-Tier Invariants (Mandatory for Both Tiers)

1. **MQTT Command Vocabulary Parity:** Every rule action targeting hardware must emit valid [MQTT contract v2.0.0](mqtt-contract.md) commands (`LIGHT`: `ON`/`OFF`; `DOOR`: `OPEN`/`CLOSE` — never `CLOSED`).
2. **Feedback-Loop Prevention:** Rules must only evaluate device state/event logs (`smarthome/logs`), never command echoes (`smarthome/cmd`) or rule-generated notifications (`smarthome/rules`), to avoid infinite trigger loops.
3. **Physical Security Guard (Door Protection):** Any dynamic rule capability must respect physical access security — Tier 1 firmware protected rules (e.g. RFID whitelist door open) cannot be overridden or disabled dynamically; Tier 2 server rules that actuate `DOOR` must explicitly match verified conditions (e.g. master `data.tagId`).

---

## 1. Tier 1 — Firmware Local Rules (`src/automation/`)

### 1.1 Current Runtime Model (Binary Static Structs)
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

### 1.2 Planned Declarative Schema (Firmware Rule Service Target)
When firmware rule parsing/storage lands, declarative local rules follow this compact JSON representation:

```json
{
  "id": 1,
  "name": "Motion turns light on",
  "description": "When stable motion is detected, switch the light on",
  "enabled": true,
  "trigger": {
    "type": "ChangedTo",
    "device": "MOTION_SENSOR",
    "id": 1,
    "value": "MOTION_DETECTED"
  },
  "actions": [
    { "device": "LIGHT", "id": 1, "action": "ON" }
  ]
}
```

- **Supported Trigger Types (target):**
  - `ChangedTo`: fires once per state transition into `value` (boot initial publish is **not** a transition).
  - `IsForMs`: fires once after continuous hold of `value` for `stableMs`; resets when leaving `value`.
  - `EventEquals`: fires once per discrete event whose `field` equals `value` (no replay).
- **Protected Built-in Rule Invariant:** A compiled firmware rule `rfid-door-open` (whitelisted RFID `GRANTED` → `DOOR OPEN`) is protected and cannot be disabled or bypassed by dynamic firmware rules targeting `DOOR` ← `OPEN`.

---

## 2. Tier 2 — Server Dynamic Rules (`server/`)

Implemented in `server/services/rule_engine.py`, exposed via `server/controllers/api_controller.py`, and persisted in `server/data/rules.json`.

### 2.1 Rule JSON Schema

```json
{
  "id": "6e7d0d57",
  "name": "Master card C44E0307 - Light 5s + Door 5s",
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
    {
      "type": "command",
      "device": "DOOR",
      "id": 1,
      "action": "OPEN",
      "data": {},
      "durationSec": 5.0,
      "offAction": "CLOSE"
    }
  ]
}
```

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

### 2.3 Server HTTP API Surface

| Method | Path | Semantics |
|---|---|---|
| `GET` | `/api/rules` | List persisted rules |
| `POST` | `/api/rules` | Validate and create a rule (`201`) |
| `PUT` | `/api/rules/{id}` | Validate and update an existing rule (`200` / `404`) |
| `DELETE` | `/api/rules/{id}` | Remove rule (`200` / `404`) |
| `POST` | `/api/rules/{id}/toggle` | Toggle `enabled` flag |
| `POST` | `/api/rules/test` | Dry-run `{ rule, sample }` with zero side effects |
| `GET` | `/api/rules/events` | Recent trigger history (newest first, bounded by `MAX_RULE_EVENTS`) |

### 2.4 Tier 2 Reliability Invariants (Target for Server Tests & Refactor)
- **Persistence Integrity:** `rules.json` updates must be atomic (temp file + replace) to avoid corruption on crash/concurrent writes.
- **Timed Revert Safety:** When a timed `command` action (`durationSec > 0`) fires again for the same `(device, id)` or the rule is disabled/deleted, any prior pending revert timer must be cancelled/replaced so an old timer does not cut short a newer session.
- **Topic Filtering:** Rule evaluation must ignore `smarthome/cmd` echoes and `smarthome/rules` notifications.
