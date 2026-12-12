---
paths:
  - "server/static/**/*"
  - "server/templates/**/*"
---
# Web Dashboard Testing (`esp32_smart_home`)

> Extends [common-testing.md](common-testing.md) and `docs/testing/TDD-WORKFLOW.md`.

## Scope
- Applies to the Python server web UI (`server/templates/index.html`, `server/templates/rules.html`, `server/static/js/app.js`, `server/static/js/rules.js`).
- Keep UI thin: command payload validation, rule schema validation, and MQTT contract enforcement live in Python backend services (`server/services/` & `server/controllers/`), verified via `python -m unittest discover -s server/tests -v`.
- Verify SSE streaming (`/api/stream`), command submission (`/api/cmd`), and rule CRUD (`/api/rules*`) through backend HTTP integration tests without relying on brittle markup snapshots.
