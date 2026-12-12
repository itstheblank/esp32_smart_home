---
paths:
  - "**/*.ts"
  - "**/*.tsx"
  - "**/*.js"
  - "**/*.jsx"
---
# TypeScript/JavaScript Testing (`esp32_smart_home`)

> Extends [common-testing.md](common-testing.md) and `docs/testing/TDD-WORKFLOW.md`.

## Tooling
- **Runner:** **Vitest** orchestrated via `pnpm` + Turborepo inside `mobile/` (`@repo/contracts`, `@repo/validators`, `@repo/design-tokens`, `mobile_app`).
- **Contract Validation:** `cd mobile && pnpm validate:contract` (checks `docs/contracts/mqtt-contract.json` v2.0.0 and blocks v1 topic regressions).
- **Order Independence:** Verify suites pass under `vitest run --sequence.shuffle`.

## Guidelines
- Validate wire payloads through `@repo/validators` (Zod SSOT) rather than ad-hoc parsing.
- Use `it.each` truth tables for FSM transitions and boundary matrices.
- Use `vi.useFakeTimers()` + `afterEach(() => vi.useRealTimers())` for deterministic watchdog and backoff tests.
