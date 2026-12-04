# MQTT contract

## 1. ESP32 connection

| Item | Value | Note |
|---|---|---|
| Protocol | MQTT 3.1.1 over TCP, QoS 0, UTF-8 | No SSL, no username/password |
| Broker | `MQTT_BROKER`:`MQTT_PORT` from `src/config.cpp` | Phone, ESP32 and broker must share the LAN |
| Client id | `ESP32_SmartHome_Core` | Other clients must not reuse it |
| Session | Clean session, Keep Alive 30 s | Reconnect retried every 5 s |
| Last Will | `{"device":"SYSTEM","id":0,"action":"OFFLINE","success":true,"data":{}}`, retained false, on `smarthome/logs` | Published by broker when connection drops unexpectedly |
| On connect | Publishes `ONLINE` log, re-subscribes to command topics | — |
| Subscriptions | `smarthome/cmd` | Single command topic |

---

## 2. Commands — App → ESP32, retain false

All commands are published to **`smarthome/cmd`** as JSON objects.

> **Retain = false**: A reconnect must not re-execute an old command.

### 2.1 JSON Schema

Every command published to `smarthome/cmd` follows this general schema:

```json
{
  "device": "<string>",
  "id": <integer>,
  "action": "<string>",
  "data": <object>
}
```

#### Field Definitions

| Field | Type | Required | Description |
|---|---|---|---|
| `device` | string | Yes | Target device type (e.g. `"LIGHT"`, `"DOOR"`) |
| `id` | integer | Yes | Hardware unit instance identifier |
| `action` | string | Yes | Action to perform (e.g. `"ON"`, `"OFF"`, `"OPEN"`, `"CLOSE"`) |
| `data` | object | No | Optional contextual parameters (`{}` by default) |

#### Error Handling
If a command contains invalid JSON, an unknown `device` or `id`, or an unsupported `action`:
- The command is rejected and device state remains unchanged.
- A failure log is published to `smarthome/logs` with `"success": false`:
  ```json
  {"device":"<device>","id":<id>,"action":"<action>","success":false,"data":{}}
  ```

### 2.2 Examples

#### Light ON
```json
{
  "device": "LIGHT",
  "id": 1,
  "action": "ON",
  "data": {}
}
```

#### Door OPEN
```json
{
  "device": "DOOR",
  "id": 1,
  "action": "OPEN",
  "data": {}
}
```

---

## 3. Logs — ESP32 → App / Broker, retain false

All device state changes and discrete events are published to **`smarthome/logs`** as JSON objects.

> **Retain = false**: `smarthome/logs` is an event stream. Retain must NOT be set to `true`.

### 3.1 JSON Schema

Every message published to `smarthome/logs` follows this general schema:

```json
{
  "device": "<string>",
  "id": <integer>,
  "action": "<string>",
  "success": <boolean>,
  "data": <object>
}
```

#### Field Definitions

| Field | Type | Description |
|---|---|---|
| `device` | string | Target device identifier or type (e.g. `"LIGHT"`, `"RFID_READER"`, `"SYSTEM"`) |
| `id` | integer | Hardware unit instance identifier (`0` for system) |
| `action` | string | Action performed or event triggered |
| `success` | boolean | Outcome status of the action/event (`true` or `false`) |
| `data` | object | Contextual data payload (`{}` if no additional data is required) |

#### The `data` Field
The `data` object provides structured context when an event requires extra parameters:
- For `RFID_READER` `RFID_TAG_DETECTED` logs (mirroring `RfidReaderEventData` serialized by `LogService::logRfid()`), `data` includes:
  ```json
  "data": {
    "tagId": "<uppercase-hex-string>",
    "tagLen": <integer-byte-count>,
    "result": "GRANTED" | "DENIED"
  }
  ```
  - `tagId`: Uppercase hexadecimal UID without separators (e.g. `"12345678"`).
  - `tagLen`: **Raw UID byte count** (not hex string length; e.g. `4` bytes for an 8-character hex UID, `7` bytes for a 14-character hex UID, capped at `8` bytes by `RfidReaderEventData`).
  - `result`: Authorization outcome (`"GRANTED"` when `success` is `true`, `"DENIED"` when `success` is `false`).
- For actions/events without extra metadata, `data` is an empty object: `{}`.

---

### 3.2 Examples

#### Standard Action Log
```json
{
  "device": "LIGHT",
  "id": 1,
  "action": "ON",
  "success": true,
  "data": {}
}
```

#### Event Log with Context Data (RFID Reader)
```json
{
  "device": "RFID_READER",
  "id": 1,
  "action": "RFID_TAG_DETECTED",
  "success": true,
  "data": {
    "tagId": "12345678",
    "tagLen": 4,
    "result": "GRANTED"
  }
}
```
> **Note:** `tagLen` is `4` because `"12345678"` represents 4 raw UID bytes (2 hex chars per byte). When a card is rejected, `success` is `false` and `data.result` is `"DENIED"`.

---

### 3.3 Buffer and Serialization Constraints
- Maximum JSON payload size is **192 bytes**.
- Payloads are serialized using static stack buffers to avoid heap fragmentation.

---

## 4. Mobile app integration (checkpoint 1)

The mobile app (`mobile/mobile_app/`) talks to the ESP32 only through this contract:

| Direction | Topic | App code |
|---|---|---|
| App → ESP32 | `smarthome/cmd` | `useMqttCommand` → `buildCommandPayload()` in `mobile/mobile_app/src/services/mqttLogAdapter.ts` |
| ESP32 → App | `smarthome/logs` | `DeviceContext` → `parseLogPayload()` + `mapLogToActions()` |

Mapping rules used by the app:
- `SYSTEM` `ONLINE` / `OFFLINE` (LWT) → ESP32 online flag. Because `ONLINE` is not retained, any `LIGHT`/`DOOR`/`MOTION_SENSOR`/`RFID_READER` log also marks the ESP32 online.
- `LIGHT` `ON`/`OFF` → light state; `DOOR` `OPEN`/`CLOSE` → door state `OPEN`/`CLOSED`.
- `success: false` on `LIGHT`/`DOOR` → app rolls the pending command back to the last confirmed state.
- `MOTION_SENSOR` `MOTION_DETECTED`/`MOTION_CLEAR` → motion `DETECTED`/`CLEAR`.
- `RFID_READER` `RFID_TAG_DETECTED` → access event with `uid = data.tagId` (uppercased), reading `data.result` (`"GRANTED"` or `"DENIED"`) when present and falling back to `"GRANTED"` if `success` else `"DENIED"`.
- The app connects over MQTT WebSocket (`ws://<broker>:8083/mqtt`), exposed by `docker-compose.yml`.

Machine-readable summary for tests/CI: `docs/contracts/mqtt-contract.json` (version `2.0.0`).

---

## 5. Server-internal notification topic (non-MQTT)

The Python web service (`server/`) defines `Config.TOPIC_RULES = "smarthome/rules"` in `server/config.py`:

- **Transport:** **In-memory only** — never published to or subscribed on the MQTT broker (`smarthome/cmd` and `smarthome/logs` remain the only two broker topics).
- **Producer:** `RuleEngine._add_notify_log()` in `server/services/rule_engine.py`, when a server rule executes a `notify` action.
- **Payload shape:** Synthetic log entry pushed into `LogStore` and streamed to dashboard SSE clients:
  ```json
  {
    "time": "HH:MM:SS",
    "topic": "smarthome/rules",
    "device": "SYSTEM",
    "id": "",
    "action": "RULE_FIRED",
    "success": true,
    "data": { "rule": "<rule-name>", "message": "<text>" },
    "raw": "[RULE] <rule-name>: <text>"
  }
  ```
- **Loop prevention:** `RuleEngine.handle_log()` ignores entries whose `topic` equals `smarthome/rules`.
