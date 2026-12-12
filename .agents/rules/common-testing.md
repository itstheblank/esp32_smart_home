# Testing Requirements (`esp32_smart_home`)

> **Canonical SSOT:** `docs/testing/TDD-WORKFLOW.md`

## Workflow: Contract-Anchored Incremental TDD

1. **Contract & Slice Baseline (Phase 0):** Verify `docs/contracts/mqtt-contract.json` (`v2.0.0`), `docs/contracts/rule-contract.md` (`2-tier`), and `docs/contracts/pin-contract.md`; scope one use-case / invariant slice.
2. **Incremental RED (Phase 1):** Expand tests slice-by-slice across domain invariants (never pretend an initial test pass covers 100% of the domain). Run the runner and observe a real business/contract failure before writing production code.
3. **Pragmatic GREEN (Phase 2):** Make tests pass with clear, readable, contract-true code. Do not over-engineer or prematurely optimize before the flow has full context.
4. **Dedicated REFACTOR (Phase 3):** Once the flow is complete and all tests are GREEN, run the 4-part REFACTOR phase (`Trigger & Guardrails` → `Checklist A/B/C` → `5-step execution` → `REFACTOR Report`). Any newly discovered behavior bug spawns a dedicated `RED → GREEN` cycle (`SPAWN-RED`).

## Non-Negotiable Quality Rules

- **Zero Tautologies:** Always exercise real production code; never assert against locally duplicated logic or a bare mock store.
- **Mock Only at I/O Edges:** Mock only MQTT transport/sockets, hardware GPIO/SPI/Servo, `AsyncStorage`, clocks/timers, or outbound HTTP — never internal validators, reducers, adapters, or rule engines.
- **No Weak Primary Assertions:** Never rely solely on `toBeDefined()`, `toBeTruthy()`, or `not.toThrow()`.
- **Order & Timer Independence:** Isolate fixtures, clean up timers/subscriptions in `afterEach`/`tearDown`, and verify order independence (`--sequence.shuffle` in Vitest).

## Subsystem Runners

- **Mobile (`mobile/`):** `cd mobile && pnpm test` · `pnpm validate:contract` · `pnpm lint`
- **Firmware (`src/`, `test/`):** `pio test -e native` · `pio run`
- **Server (`server/`):** `python -m unittest discover -s server/tests -v`
- **E2E Wire (`scripts/`):** `python scripts/golden_runner.py`
