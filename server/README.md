# Smart Home Web Service & MQTT Test Center

Standardized modular web service to test MQTT commands, observe live telemetry stream (`smarthome/logs` & `smarthome/cmd`) and automate reactions with the **Rules Engine**.

## Architecture

```
server/
├── config.py                 # Central configuration (Broker, Ports, Topics, Rules file)
├── main.py                   # Service entrypoint, argument parsing, graceful shutdown
├── run.sh                    # Startup helper script
├── requirements.txt          # Python dependencies (paho-mqtt, rich)
├── data/
│   └── rules.json            # Persisted rules (auto-created, survives restarts)
├── services/
│   ├── log_store.py          # Thread-safe log buffering, SSE subscribers & listeners
│   ├── mqtt_service.py       # Paho MQTT connection, subscriptions & command publishing
│   └── rule_engine.py        # Rule evaluation engine (conditions -> actions)
├── controllers/
│   └── api_controller.py     # HTTP route handlers (API, SSE stream, static files)
├── templates/
│   ├── index.html            # Dashboard HTML markup
│   └── rules.html            # Rules Engine page markup
└── static/
    ├── css/
    │   └── style.css         # Clean, simple styling
    └── js/
        ├── app.js            # Front-end SSE listener, command sender & log rendering
        └── rules.js          # Rule builder UI, CRUD calls & trigger history
```

## How to Run

From the project root:

```bash
# Using the helper script:
./server/run.sh

# Or directly with python:
python3 server/main.py

# Optional parameters:
python3 server/main.py --broker 192.168.2.6 --port 1883 --web-port 5000
```

Open your browser at:
**`http://localhost:5000`** (Dashboard) or **`http://localhost:5000/rules`** (Rules Engine)

## Deployment & Security (docker compose, Phase 5B + Phase E)

The broker ships **secure by default**: `EMQX_AUTH_ENABLED=true` with the
`hardened` ACL profile. Every broker client (ESP32, server) must
authenticate with its own role credential and can only touch its ACL slice;
anonymous connections are rejected. The mobile app is not a broker client —
it consumes the server's HTTPS/SSE + REST surface instead (see below).

### First-time setup

```bash
cp .env.example .env          # then fill every password (openssl rand -hex 32)
./scripts/gen-certs.sh        # local PKI for TLS (broker/server/mobile links)
docker compose up -d
```

- `.env` is git-ignored; `.env.example` is the tracked template.
- `MQTT_PASSWORD` must match `EMQX_SERVER_PASSWORD` (the server connects as
  the scoped, non-superuser `server` broker role; leave it empty to inherit
  `EMQX_SERVER_PASSWORD` automatically).
- Phase E default posture: the broker serves **MQTTS on 8883** (its only TLS
  listener — ESP32 and the server are its sole clients); the web server
  connects via `mqtts://broker:8883` and verifies the
  broker certificate against the mounted CA (`MQTT_TLS_CA=/run/certs/ca.crt`,
  required whenever MQTT credentials are configured under the hardened
  profile). The dashboard listener itself speaks TLS (`WEB_TLS_CERT` /
  `WEB_TLS_KEY`), so browsers reach it on **https://localhost:8443**
  (override the published port with `WEB_PUBLISH_PORT`). Mobile app clients
  use the same HTTPS listener: live telemetry via SSE
  (`GET /api/stream`) and command dispatch via `POST /api/cmd`, both
  Bearer-authenticated — the server relays `smarthome/#` between them and
  the broker over MQTTS.
- Under the default `hardened` profile a non-empty `SERVER_AUTH_TOKEN` is
  mandatory: the API endpoints answer `Authorization: Bearer <token>`.

### Classroom / demo legacy mode (escape hatch)

To reproduce the pre-hardening anonymous, plaintext behaviour for a local
demo, set the **complete, consistent set** explicitly in `.env` (never the
default — flipping a subset leaves a half-broken stack, e.g. TLS still on
against a plaintext listener or a hardened server refusing to boot):

```bash
EMQX_SECURITY_PROFILE=legacy
EMQX_AUTH_ENABLED=false
EMQX_TLS_ENABLED=false
SERVER_SECURITY_PROFILE=legacy
MQTT_PORT=1883
MQTT_TLS_CA=
WEB_TLS_CERT=
WEB_TLS_KEY=
WEB_PUBLISH_PORT=5000
CORS_ALLOWED_ORIGINS=*
```

This renders the legacy allow-all ACL, disables broker authentication and
the TLS listeners, connects the server over plaintext MQTT 1883 and serves
the dashboard over plain HTTP on port 5000.
Do not use it on any network you do not fully control.

## Rules Engine

Every incoming MQTT message (log or command) is evaluated against all enabled rules.
A rule fires when the trigger match and its conditions pass, then executes one or more actions.

### Rule Schema

```json
{
  "name": "High temperature alert",
  "enabled": true,
  "cooldownSec": 30,
  "match": { "device": "MOTION_SENSOR", "id": null },
  "logic": "AND",
  "conditions": [
    { "field": "data.temperature", "operator": "gt", "value": "30" }
  ],
  "actions": [
    { "type": "command", "device": "LIGHT", "id": 1, "action": "ON", "data": {} },
    { "type": "notify", "message": "Temperature above 30°C!" },
    { "type": "webhook", "url": "http://example.com/hook", "payload": {} }
  ]
}
```

- **match**: pre-filter on `device` / `id` (empty / `null` = any).
- **conditions**: dotted field paths (`device`, `id`, `action`, `topic`, `success`, `data`, `data.*`).
  Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `not_contains`, `exists`, `not_exists`.
  Combined with `logic`: `AND` (all) or `OR` (any). No conditions = always matches.
- **actions**: `command` (publish to `smarthome/cmd`), `notify` (inject SYSTEM event into the log stream) and/or `webhook` (async HTTP POST with rule context). Multiple actions allowed.
- **cooldownSec**: minimum seconds between two triggers of the same rule (anti-spam).

### HTTP API

| Method | Path                     | Description                              |
|--------|--------------------------|------------------------------------------|
| GET    | `/api/rules`             | List all rules                           |
| POST   | `/api/rules`             | Create a rule (validated)                |
| PUT    | `/api/rules/{id}`        | Update a rule                            |
| DELETE | `/api/rules/{id}`        | Delete a rule                            |
| POST   | `/api/rules/{id}/toggle` | Toggle enabled/disabled                  |
| POST   | `/api/rules/test`        | Dry-run `{rule, sample}` - no side effects |
| GET    | `/api/rules/events`      | Recent trigger events (newest first)     |
