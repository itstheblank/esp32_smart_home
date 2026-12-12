---
name: plan-drift
description: >
  Contract baseline check, caller census, and concise Slice Micro-Plan before
  starting a non-trivial TDD cycle in esp32_smart_home (Firmware, Server, Mobile,
  or Scripts). Skip for trivial edits or pure discussion.
---

# Skill: Contract & Slice Reconnaissance (`esp32_smart_home` — Phase 0)

> **Canonical SSOT:** `docs/testing/TDD-WORKFLOW.md`

## 1. Pre-Implementation Reconnaissance
1. **Workspace ground truth:** Run `git status --short` and `git rev-parse --short HEAD`.
2. **Contract SSOT check:** Inspect relevant contract files in `docs/contracts/`:
   - `mqtt-contract.json` & `mqtt-contract.md` (v2.0.0: `smarthome/cmd`, `smarthome/logs`)
   - `rule-contract.md` (2-tier: Firmware local + Server dynamic)
   - `pin-contract.md` (WT32-ETH01 GPIO mappings)
   - `mobile/packages/contracts/` & `mobile/packages/validators/`
   Flag any mismatch between contracts and existing code BEFORE writing RED tests.
3. **Caller census:** Use `git grep` across `src/`, `server/`, `mobile/mobile_app/src/`, `mobile/packages/*/src/`, and `scripts/` to list every caller affected by the slice.

## 2. Compact Slice Micro-Plan
Emit a concise slice plan before starting Phase 1 (Incremental RED):

```markdown
### SLICE PLAN: <Subsystem> — <Use Case>
- **Baseline:** `<sha>` | **Contract checked:** <mqtt-contract v2.0.0 | rule-contract | pin-contract>
- **Contract Drift Found:** <None or exact drift to resolve first>
- **Callers:** <exact file list>
- **Slice Scope (In / Out):**
  - In: <1–3 concrete behaviors / invariants>
  - Deferred to next RED slice: <1–2 items explicitly not crammed into pass 1>
- **Impacted Files:** <production + test files>
- **Incremental RED Sequence:**
  1. <Core contract / happy path>
  2. <Boundary / fail-closed / state invariant>
- **REFACTOR Trigger:** <End-of-flow condition when Phase 3 REFACTOR runs>
```
