---
name: tdd-workflow
description: Contract-anchored Incremental TDD workflow for esp32_smart_home across Firmware (PlatformIO Unity), Server (Python unittest), Mobile (pnpm + Vitest), and E2E scripts. Enforces incremental RED expansion, pragmatic contract-true GREEN, and a dedicated 4-part REFACTOR phase.
---

# Skill: Contract-Anchored Incremental TDD (`esp32_smart_home`)

> **Canonical SSOT:** `docs/testing/TDD-WORKFLOW.md`  
> **Contracts:** `docs/contracts/mqtt-contract.json` (`v2.0.0`), `docs/contracts/mqtt-contract.md`, `docs/contracts/rule-contract.md` (`2-tier`), `docs/contracts/pin-contract.md`.

## Core Principles

1. **Contract-First Baseline:** Verify the active contract before writing tests. Resolve contract ambiguity or drift first — never guess wire schemas.
2. **Incremental Domain-Driven RED:** RED never covers 100% of a domain on the first pass, even when schemas and specs exist. Expand test suites slice-by-slice across use cases and domain invariants:
   - Slice 1: Contract & Core Happy Path
   - Slice 2: Wire Boundary & Fail-Closed Inputs
   - Slice 3: State Machine, Timing & Concurrency Invariants
   - Slice 4: Network Resilience, Offline & Recovery
3. **Pragmatic, Contract-True GREEN:** Deep performance, persistence, and architectural optimizations require broader context than a single failing test. In GREEN, avoid over-engineering and "plausible but subtly wrong" premature abstractions — pass the tests with clear, readable, contract-true code. Log newly discovered invariants for the next RED cycle rather than adding untested logic.
4. **Dedicated REFACTOR Phase:** Once a flow has sufficient context (after one or more RED→GREEN cycles) and 100% of tests are GREEN, execute the full 4-part REFACTOR phase (`Trigger & Guardrails` → `Checklist A/B/C` → `5-Step Execution` → `REFACTOR Report`).

## Subsystem Test Runners

| Subsystem | Runner | Command |
|---|---|---|
| Mobile (`mobile/`) | Vitest (`pnpm` + Turborepo) | `cd mobile && pnpm test` · `pnpm validate:contract` · `pnpm lint` |
| Firmware (`src/`, `test/`) | PlatformIO Unity (`env:native`) | `pio test -e native` & `pio run` |
| Server (`server/`) | Python `unittest` | `python -m unittest discover -s server/tests -v` |
| E2E Wire (`scripts/`) | `fake_esp32.py` + `golden_runner.py` | `python scripts/golden_runner.py` |

## Anti-Illusion Test Rules (Non-Negotiable)

- **Zero Tautologies:** Always exercise real production code; never re-implement logic inside the test or assert against an in-test mock store without invoking production code.
- **Mock Only at I/O Edges:** Mock only external boundaries (MQTT transport/socket, hardware GPIO/SPI/Servo, `AsyncStorage`, clock/timers, outbound HTTP). Never mock internal validators, reducers, parsers, or rule engines.
- **No Weak Primary Assertions:** Never rely on `toBeDefined()`, `toBeTruthy()`, or `not.toThrow()` as sole proof of behavior.
- **Observed RED Proof:** Run the target test and confirm it FAILS on the expected business/contract assertion (not syntax/import errors) before writing production code.
- **Order Independence:** Each test isolates its state and cleans up timers/mocks in `afterEach`/`tearDown`; Vitest suites must pass with `--sequence.shuffle`.

## Dedicated REFACTOR Phase (Summary — Full Spec in `docs/testing/TDD-WORKFLOW.md`)

1. **Triggers:** End of a complete feature/use-case flow; before PR/checkpoint; or clear structural/performance/reliability smell.
2. **Guardrails:** Green-to-Green invariant; no new features or contract breaks; any newly discovered real behavior bug becomes a `SPAWN-RED` mini-cycle instead of a stealth edit; no test weakening; small reversible passes.
3. **Checklist A/B/C:**
   - **A (Domain, Event, Contract, Spec & Business Logic):** 4-way MQTT v2 contract parity, validator SSOT, FSM/Rule invariants (no stuck `PENDING_*`, no `smarthome/cmd` loop, door security guard), key-based i18n EN/VI parity.
   - **B (Persistence, Performance, Memory & Reliability):** ESP32 zero dynamic `String` / static buffers / non-blocking `millis()`; Python atomic `rules.json` / `deque` / `Timer` cancellation; Mobile real `RingBuffer` / `useRef` backoff / `WatchdogEngine` disarm & cleanup.
   - **C (Architecture & Error Handling):** One-way dependency boundaries, fail-closed I/O & security (JSON escaping, path traversal, SSRF, payload bounds), zero silent `catch`/`?? 0`, resource cleanup.
4. **Execution (5 steps):** Freeze GREEN baseline → Audit & classify (`P0`/`P1`/`P2`/`SPAWN-RED`) → Execute atomic passes → Verify GREEN after every pass → Emit standardized **REFACTOR Report** (`Trigger & Scope`, `Verification Matrix`, `Checklist A/B/C Findings`, `SPAWN-RED`, `Risks & Rollback`).
