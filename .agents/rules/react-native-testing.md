---
paths:
  - "mobile/**/*.ts"
  - "mobile/**/*.tsx"
---
# React Native / Expo Testing (`esp32_smart_home`)

> Extends [common-testing.md](common-testing.md) and `docs/testing/TDD-WORKFLOW.md`.

## Tooling (`mobile/`)
- **Unit & Integration:** **Vitest** via `pnpm test` in `mobile/` (with `mobile/mobile_app/src/__tests__/setup.ts` providing edge mocks for RN primitives, `AsyncStorage`, and fonts).
- **Contract Guard:** `pnpm validate:contract`
- **Lint & Typecheck:** `pnpm lint`

## Boundaries & Probes
- Keep `mobile_app/src/services/`, `@repo/contracts`, and `@repo/validators` 100% pure TypeScript testable without React Native runtime.
- Mock only at I/O boundaries (`paho-mqtt`, `@react-native-async-storage/async-storage`, timers). Never mock `@repo/validators`, `deviceStateMachine`, or `mqttLogAdapter`.
- Follow the 6 Mobile IoT Probes in `mobile/docs/TDD/ADVERSARIAL-TDD-GUIDE.md` incrementally across RED cycles, and finish with the Dedicated REFACTOR phase (`docs/testing/TDD-WORKFLOW.md § Phase 3`).
