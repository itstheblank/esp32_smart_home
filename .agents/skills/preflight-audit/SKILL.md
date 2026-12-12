---
name: preflight-audit
description: >
  Execute the dedicated REFACTOR phase (Trigger & Guardrails, Checklist A/B/C,
  5-step execution, and standardized REFACTOR Report) plus mechanical pre-merge
  verification for esp32_smart_home across Firmware, Server, Mobile, and Scripts.
  Use once tests are GREEN at the end of a flow or before PR/milestone handoff.
---

# Skill: Dedicated REFACTOR Phase & Pre-Merge Audit (`esp32_smart_home`)

> **Canonical SSOT:** `docs/testing/TDD-WORKFLOW.md` (§ Phase 3 & Phase 4)

## 1. Trigger & Guardrails Check
Before starting REFACTOR, verify:
- **Trigger met:** End-of-Flow (full RED→GREEN slice sequence completed), Milestone/PR Gate, or Structural/Operational Smell.
- **5 Guardrails locked:**
  1. **Green-to-Green:** 100% of relevant tests are GREEN before touching code and after every refactor pass.
  2. **Behavior Preservation:** Zero new features, zero public contract breaks.
  3. **Bug Detour (`SPAWN-RED`):** Any newly discovered behavior bug is NOT fixed silently inside refactor — spawn a dedicated `RED → GREEN` mini-cycle first.
  4. **No Test Weakening:** Zero deleted tests, zero `.skip`/`.only`, zero loosened assertions.
  5. **Small Reversible Passes:** Separate Domain / Persistence-Perf / Architecture-Error-Handling passes.

## 2. Project-Native Checklist (A / B / C)
Audit all touched modules across the 3 groups (see `docs/testing/TDD-WORKFLOW.md § 3.2` for full details):
- **A. Domain, Event, Contract, Spec & Business Logic:** 4-way MQTT v2 contract parity (`mqtt-contract.json` ↔ Firmware ↔ Server ↔ Mobile), `@repo/validators` SSOT, FSM/Rule invariants (no stuck `PENDING_*`, no `JAMMED` clobber, no `smarthome/cmd` rule loop), EN/VI key-based i18n parity, remove stale v1 comments/dead code.
- **B. Storage/Persistence, Performance, Memory & Reliability:**
  - *Firmware:* Zero dynamic `String` in MQTT/log hot-paths, static buffers with truncation rejection, non-blocking `millis()` wrap-safe timing.
  - *Server:* Atomic `rules.json` writes (`tmp` + `os.replace`), `collections.deque(maxlen=...)` in `LogStore`, `threading.Timer` cancellation on re-trigger/delete/shutdown, SSE queue cleanup.
  - *Mobile:* Real `RingBuffer` pure service in `LogContext`, `useRef` reconnect backoff (no stale closure), centralized/disarmed `WatchdogEngine` + unmount cleanup, thin UI (< 200 LOC).
- **C. Architecture, Boundary & Error Handling:** One-way dependencies per subsystem, fail-closed I/O & security (JSON escaping, path traversal, SSRF, payload byte bounds), zero silent `catch`/`?? 0`, deterministic resource cleanup.

## 3. Five-Step Execution Procedure
1. **Freeze GREEN Baseline:** Run subsystem verification commands and record exact pass counts.
2. **Audit & Classify:** Tag findings as `P0`, `P1`, `P2`, or `SPAWN-RED`.
3. **Execute Atomic Passes:** Apply `P0` → `P1` → `P2` in small, isolated steps.
4. **Verify After Every Pass:** Re-run tests + contract guard + lint/typecheck. Roll back immediately on any unexpected failure.
5. **Emit REFACTOR Report:** Output the standardized 5-section report (`Trigger & Scope`, `Verification Matrix`, `Checklist A/B/C Results`, `SPAWN-RED`, `Remaining Risks & Rollback`).

## 4. Verification Commands (Run Real Commands — Never Fabricate PASS)
- **Mobile:**
  ```bash
  cd mobile
  pnpm test
  pnpm validate:contract
  pnpm lint
  ```
- **Firmware:**
  ```bash
  pio test -e native
  pio run
  ```
- **Server:**
  ```bash
  python -m unittest discover -s server/tests -v
  ```
- **E2E Wire (when broker is running):**
  ```bash
  python scripts/golden_runner.py
  ```
