# Subsystem Pack: Server & Tier-2 Rules Engine (`server/`)

> Load when working on `server/services/`, `server/controllers/`, or `server/data/rules.json`.

## 1. Rule Engine Domain & Timing Probes
- **Validation Matrix:** Reject empty names, invalid `logic`/`operator`/`action.type`, negative `cooldownSec` or `durationSec`, timed command (`durationSec > 0`) without `offAction`, invalid webhook scheme (`javascript:`, `file:`).
- **Topic & Loop Guard:** Verify `handle_log()` ignores `smarthome/rules` AND `smarthome/cmd` echoes (evaluates `smarthome/logs` only) to prevent feedback loops.
- **Condition Evaluators:** Sweep all 10 operators (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `not_contains`, `exists`, `not_exists`) with dotted `data.*` paths, `None`/missing fields, booleans, numeric strings, and `AND`/`OR` logic.
- **Cooldown & Timed Revert (`durationSec`):** Re-triggering within `cooldownSec` is suppressed; triggering a timed command again for the same `(device, id)` or disabling/deleting the rule cancels the prior pending revert timer.

## 2. Persistence, Concurrency & Security Probes
- **Atomic `rules.json` Persistence:** Write via temp file + `os.replace` so concurrent reads or crashes never produce truncated JSON; corrupt `rules.json` on startup fails gracefully without crashing server.
- **Bounded `LogStore` & SSE Cleanup:** Enforces `max_history` (`300`), newest-first order, drops full/disconnected SSE client queues without blocking MQTT callback thread.
- **API Controller & Security:** Validate `/api/cmd` against MQTT contract v2 (`LIGHT`: `ON`/`OFF`; `DOOR`: `OPEN`/`CLOSE`); reject path traversal (`../`) on `/static/`; dry-run `/api/rules/test` causes zero side effects (no MQTT publish, no rule mutation, no event recorded).

## 3. Verification Commands
```bash
python -m unittest discover -s server/tests -v
```
