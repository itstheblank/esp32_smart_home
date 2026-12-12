---
paths:
  - "**/*.test.tsx"
  - "**/*.test.jsx"
  - "**/*.spec.tsx"
  - "**/*.spec.jsx"
  - "**/__tests__/**/*.ts"
  - "**/__tests__/**/*.tsx"
---
# React Testing (`esp32_smart_home`)

> Extends [typescript-testing.md](typescript-testing.md) and [common-testing.md](common-testing.md).

## Core Principles
- **Headless-First:** Keep domain logic (FSM reducers, MQTT adapters, ring buffer, watchdog engine, backoff policy) in pure `.ts` modules tested directly in Vitest Node.
- **Test Real Contexts & Hooks:** Exercise `DeviceProvider`, `MqttProvider`, `LogProvider`, `ThemeProvider`, `I18nProvider`, and `useMqttCommand` directly with mocked I/O boundaries (Paho MQTT client, `AsyncStorage`, fake timers) rather than testing bare mocks.
- **No Weak Smoke-Only Coverage:** Avoid replacing behavioral tests with `toBeDefined()` export checks or static-only SSR checks when state transitions, timers, or error paths are under test.
- **Cleanup:** Always unmount rendered trees and clear timers/storage between tests.
