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
If a command contains invalid JSON, missing required fields, an unknown `device` or `id`, or an unsupported `action`:
- The command is rejected and device state remains unchanged.
- A failure log is published to `smarthome/logs` with `"success": false`:
  - Invalid JSON: `{"device":"UNKNOWN","id":0,"action":"INVALID_JSON","success":false,"data":{}}`
  - Missing `device` or `action`: `{"device":"<device|UNKNOWN>","id":<id|0>,"action":"<action|MISSING_FIELD>","success":false,"data":{}}`
  - Unknown device/id or unsupported action: `{"device":"<device>","id":<id>,"action":"<action>","success":false,"data":{}}`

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
- For RFID readers (`RFID_READER` / `RFID_TAG_DETECTED`, mirroring `RfidReaderEventData` in `src/devices/sensors/rfid_reader_events.h` and `LogService::logRfid` in `src/core/log_service.cpp`):
  ```json
  "data": {
    "tagId": "<uppercase-hex-string>",
    "tagLen": <byte-count>
  }
  ```
  - `tagLen` is the **UID length in bytes** (`1..8`, e.g., `4` for a 4-byte MIFARE Classic UID or `7` for a 7-byte NTAG/Ultralight UID).
  - `tagId` is the uppercase hexadecimal representation without spaces or separators (`2..16` hex characters, `tagId.length === tagLen * 2`, matching `^[0-9A-F]{2,16}$`).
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

#### Event Log with Context Data (RFID Reader — 4-byte UID)
```json
{
  "device": "RFID_READER",
  "id": 1,
  "action": "RFID_TAG_DETECTED",
  "success": true,
  "data": {
    "tagId": "C44E0307",
    "tagLen": 4
  }
}
```

---

### 3.3 Buffer and Serialization Constraints
- Maximum incoming command payload (`smarthome/cmd`) buffer on ESP32 is **160 bytes**.
- Maximum outgoing log payload (`smarthome/logs`) size is **192 bytes**.
- Payloads are serialized using static stack buffers to avoid heap fragmentation on ESP32.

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
- `success: false` on `LIGHT`/`DOOR` → app rolls the pending command back to the last confirmed state (never clearing a physical `JAMMED` door state implicitly).
- `MOTION_SENSOR` `MOTION_DETECTED`/`MOTION_CLEAR` → motion `DETECTED`/`CLEAR`.
- `RFID_READER` `RFID_TAG_DETECTED` → access event with `uid = data.tagId` (`2..16` hex chars uppercase, matching `tagLen` bytes if provided), `GRANTED` if `success` else `DENIED`.
- Validation SSOT in mobile monorepo: `@repo/validators` (`mobile/packages/validators/src/mqtt.validator.ts`), consumed by `mqttLogAdapter.ts`.
- The app connects over MQTT WebSocket (`ws://<broker>:8083/mqtt`), exposed by `docker-compose.yml`.

Machine-readable summary for tests/CI: `docs/contracts/mqtt-contract.json` (version `2.0.0`).
