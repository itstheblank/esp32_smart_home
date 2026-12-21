# Pre-Release / Deployment Security Checklist — Phase 5

Status: shipped in Phase 5 · Mirrors the acceptance matrix in
[plans/phase-5-security-hardening.md §Acceptance matrix](../../plans/phase-5-security-hardening.md)
· Related: [runbook.md](runbook.md) · [threat-model.md](threat-model.md)

Gate rule: **every** row must be checked (or have a documented, accepted
deviation) before a release, demo from a shared network, or deployment.

## 1. PKI & TLS

- [ ] `certs/` exists and contains a fresh `ca.crt`, `server.{crt,key}`, `broker.{crt,key}` (`./scripts/gen-certs.sh <lan-ip>`); `ca.key` handled per runbook (offline/deleted)
- [ ] `git status` clean of any `certs/`, `.env`, `*.key`, `*.pem` files (`.gitignore` holds; `git check-ignore certs/ca.key .env` both pass)
- [ ] Browser↔Server: `curl --cacert certs/ca.crt https://localhost:8443/api/health` → `200`
- [ ] Plain HTTP to the TLS listener fails; broker TLS verifies:
      `openssl s_client -connect localhost:8883 -CAfile certs/ca.crt` → `Verify return code: 0 (ok)`

## 2. Identity & endpoints (hardened profile)

- [ ] `.env` created from `.env.example`; all required secrets non-empty (`EMQX_ESP32_PASSWORD`, `EMQX_SERVER_PASSWORD`, `SERVER_AUTH_TOKEN`) — nothing left at example/empty values (`MQTT_PASSWORD` stays empty in `.env` so the server inherits `EMQX_SERVER_PASSWORD` via the compose default; there is no `mobile` broker role since the WSS→SSE migration)
- [ ] Every `/api/*` GET returns **401** without a token except `/api/health` and `/api/auth/status`; with the Bearer token they return 200
- [ ] All mobile↔server calls carry `Authorization: Bearer`; token lives in SecureStore (not AsyncStorage); cold join hydrates via the authenticated client
- [ ] Mobile↔Server transport is HTTPS `:8443` (SSE `GET /api/stream` + `POST /api/cmd` with Bearer auth); no direct mobile→EMQX/WSS connection remains; CA validated (public cert or OS-installed CA — see threat model R4)
- [ ] Server↔EMQX: `MQTT_PORT=8883` + `MQTT_TLS_CA` mounted + `server` role, **not** superuser, ACL-limited to `smarthome/#`
- [ ] CORS: no wildcard in hardened; `.env` `CORS_ALLOWED_ORIGINS` is an explicit allowlist (or empty for dashboard-only use)

## 3. Firmware & physical access

- [ ] `wt32-eth01-secure` flashed for anything beyond the bench: 8883 + CA + `esp32` creds; device refuses to connect when credentials are empty (fail-closed)
- [ ] EMQX rejects an anonymous MQTT connect (`mosquitto_sub` without `-u/-P` fails)
- [ ] Replay: double-tap an authorized RFID card within 10 s → exactly 1 door open + 1 `DENIED`/`REPLAY_WINDOW` log; different card unaffected
- [ ] OTA: default env has OTA compiled out; `wt32-eth01-ota` without `LOCAL_OTA_PASSWORD` fails closed (`OTA fail-closed` log); espota upload with password works; `-ota` never flashed to non-bench devices

## 4. Abuse resistance & observability

- [ ] Rate limit: burst of `/api/cmd` beyond 30/min → `429` + `Retry-After` header + audit row
- [ ] Audit: 401s, 429s, writes and SSE starts appear in `audit_events` (`GET /api/audit` Bearer-gated; `sqlite3 server/data/events.db 'SELECT * FROM audit_events ORDER BY id DESC LIMIT 10'`)
- [ ] Webhook egress: `http://192.168.1.1/`, `http://10.0.0.5/`, `http://[fc00::1]/`, and a DNS-failing hostname are all rejected by the rule engine; redirect-to-private is refused in hardened

## 5. CI, dependencies & supply chain

- [ ] [.github/workflows/security.yml](../../.github/workflows/security.yml) green on the release commit: gitleaks (full history), pip-audit, `pnpm audit --prod --audit-level=high`, trivy fs + both compose images
- [ ] CodeQL (python + javascript-typescript) has no open high/critical alerts
- [ ] [.github/dependabot.yml](../../.github/dependabot.yml) enabled; no open critical/high dependency alerts
- [ ] CI builds all shipped firmware envs: `pio run -e wt32-eth01 -e wt32-eth01-secure -e wt32-eth01-ota`

## 6. Test suites (definition of done)

- [ ] `pio test -e native` — all suites green
- [ ] `pytest server/tests -q` — all green
- [ ] `cd mobile && pnpm check:all` — lint + tests + contract validation green
- [ ] `docker compose config -q` — compose file valid
- [ ] No gitleaks findings on the release branch history (scratch-branch fake-secret test blocks the PR)

## 7. Escape hatch hygiene

- [ ] No `legacy` overrides left in `.env` (grep `EMQX_SECURITY_PROFILE\|SERVER_SECURITY_PROFILE\|EMQX_AUTH_ENABLED=false\|EMQX_TLS_ENABLED=false` → empty)
- [ ] If legacy was used for a classroom demo: runbook §4 "back to hardened" steps executed and verified (GETs gated again, broker auth on)
- [ ] The team knows the hatch is env-only and never a default ([runbook §4](runbook.md))
