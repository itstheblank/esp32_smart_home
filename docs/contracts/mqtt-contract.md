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
  - Invalid `id` or non-object `data` on an otherwise parseable command: `{"device":"<device|UNKNOWN>","id":<id|0>,"action":"<action|INVALID_FIELD>","success":false,"data":{}}`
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
- For RFID readers (`RFID_READER` / `RFID_TAG_DETECTED`, mirroring `RfidReaderEventData` in `src/devices/sensors/rfid_reader_events.h` and `LogService::logRfid` in `src/core/log_service.cpp`), `data` includes:
  ```json
  "data": {
    "tagId": "<uppercase-hex-string>",
    "tagLen": <integer-byte-count>,
    "result": "GRANTED" | "DENIED",
    "reason": "<optional denial reason string>"
  }
  ```
  - `tagId`: Uppercase hexadecimal UID without spaces or separators (`2..16` hex characters, `tagId.length === tagLen * 2`, matching `^[0-9A-F]{2,16}$`).
  - `tagLen`: **Raw UID length in bytes** — not hex string length (`1..8`, e.g. `4` bytes for an 8-character hex UID such as a MIFARE Classic UID, `7` bytes for a 14-character hex NTAG/Ultralight UID, capped at `8` bytes by `RfidReaderEventData`).
  - `result`: Authorization outcome (`"GRANTED"` when `success` is `true`, `"DENIED"` when `success` is `false`).
  - `reason`: **Optional** denial reason string, present only on `DENIED` RFID outcomes. Emitted by `LogService::logRfid` in `src/core/log_service.cpp` as a compile-time firmware literal (never user input), e.g. `"REPLAY_WINDOW"` when an identical UID is re-presented within the replay window (`src/devices/sensors/rfid_reader.cpp`).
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
    "tagId": "12345678",
    "tagLen": 4,
    "result": "GRANTED"
  }
}
```
> **Note:** `tagLen` is `4` because `"12345678"` represents 4 raw UID bytes (2 hex chars per byte). When a card is rejected, `success` is `false` and `data.result` is `"DENIED"`; a `DENIED` log may also carry an optional `data.reason` (e.g. `"REPLAY_WINDOW"`).

---

### 3.3 Buffer and Serialization Constraints
- Maximum incoming command payload (`smarthome/cmd`) size is **160 bytes** — enforced by `COMMAND_MAX_PAYLOAD_BYTES` in `src/core/command_parser.h`, `PAYLOAD_BUFFER_SIZE` in `src/core/mqtt_service.cpp`, and `MAX_COMMAND_PAYLOAD_BYTES` in `server/config.py`.
- Maximum outgoing log payload (`smarthome/logs`) size is **192 bytes** (`MAX_LOG_PAYLOAD` in `src/core/log_service.cpp`).
- Payloads are serialized using static stack buffers to avoid heap fragmentation on ESP32.

---

## 4. Mobile app integration (checkpoint 1 + WSS→SSE migration)

The mobile app (`mobile/mobile_app/`) talks to the ESP32 only through this contract — relayed by the Python server:

| Direction | Topic | Path from the app |
|---|---|---|
| App → ESP32 | `smarthome/cmd` | `useMqttCommand` → `buildCommandPayload()` in `mobile/mobile_app/src/services/mqttLogAdapter.ts` → **`POST /api/cmd`** (REST, Bearer) → server validates and publishes to `smarthome/cmd` |
| ESP32 → App | `smarthome/logs` | **SSE `GET /api/stream`** (`ServerStreamClient` + `SseFrameParser`) → `DeviceContext` → `parseLogPayload()` + `mapLogToActions()` |

Mapping rules used by the app:
- `SYSTEM` `ONLINE` / `OFFLINE` (LWT) → ESP32 online flag. Because `ONLINE` is not retained, any `LIGHT`/`DOOR`/`MOTION_SENSOR`/`RFID_READER` log also marks the ESP32 online.
- `LIGHT` `ON`/`OFF` → light state; `DOOR` `OPEN`/`CLOSE` → door state `OPEN`/`CLOSED`.
- `success: false` on `LIGHT`/`DOOR` → app rolls the pending command back to the last confirmed state (never clearing a physical `JAMMED` door state implicitly).
- `MOTION_SENSOR` `MOTION_DETECTED`/`MOTION_CLEAR` → motion `DETECTED`/`CLEAR`.
- `RFID_READER` `RFID_TAG_DETECTED` → access event with `uid = data.tagId` (`2..16` hex chars uppercase, matching `tagLen` bytes if provided), reading `data.result` (`"GRANTED"` or `"DENIED"`) when present and falling back to `"GRANTED"` if `success` else `"DENIED"`.
- Validation SSOT in mobile monorepo: `@repo/validators` (`mobile/packages/validators/src/mqtt.validator.ts`), consumed by `mqttLogAdapter.ts`.
- **Transport (post WSS→SSE migration):** the app no longer connects to EMQX directly (the former `ws://<broker>:8083/mqtt` / `wss://:8084` paths are retired). It consumes both topics through the Python server's HTTPS relay — **SSE `GET /api/stream`** (telemetry) + **REST `POST /api/cmd`** (commands) with `Authorization: Bearer` — on the server's TLS listener (**`:8443`** in the docker hardened default); the server is the only component besides the ESP32 that speaks MQTTS `:8883` to the broker.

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
