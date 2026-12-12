# Quy Trình TDD Cho Phân Hệ Mobile (`mobile/`)

> **SSOT toàn repo:** [docs/testing/TDD-WORKFLOW.md](../../../docs/testing/TDD-WORKFLOW.md)  
> **Hợp đồng áp dụng:** [docs/contracts/mqtt-contract.json](../../../docs/contracts/mqtt-contract.json) (`v2.0.0`), [docs/contracts/mqtt-contract.md](../../../docs/contracts/mqtt-contract.md)  
> **Toolchain:** `pnpm` workspace + Turborepo + Vitest + Zod (`@repo/validators`)

Tài liệu này thay thế quy trình 5-gate cũ theo MQTT v1 / `npm`-only. Toàn bộ phân hệ `mobile/` tuân thủ chu trình **Contract-Anchored Incremental TDD** gồm 4 pha từ [TDD-WORKFLOW.md](../../../docs/testing/TDD-WORKFLOW.md):

1. **Phase 0 — Contract & Slice Baseline:** Đối chiếu `docs/contracts/mqtt-contract.json` (`v2.0.0`), `@repo/contracts`, `@repo/validators`, chọn 1 lát cắt use case + invariants cụ thể.
2. **Phase 1 — Incremental RED:** Mở rộng test dần theo từng lát cắt (không cố cover 100% domain từ lượt đầu). Tuân thủ 6 luật chống test ảo (cấm tautology, mock chỉ ở ranh giới I/O như Paho MQTT / `AsyncStorage` / fake timers, cấm weak assertions). Xác nhận test FAIL đúng lý do nghiệp vụ bằng:
   ```bash
   cd mobile
   pnpm test
   ```
3. **Phase 2 — Pragmatic GREEN:** Làm test pass với logic rõ ràng, dễ đọc, đúng contract — không tối ưu sớm hay over-engineer khi luồng chưa hoàn chỉnh. Phát hiện thêm invariant → đưa sang vòng RED kế tiếp.
4. **Phase 3 — Dedicated REFACTOR:** Khi khép kín luồng (hoặc trước PR/milestone), chạy đúng khung 4 phần trong [TDD-WORKFLOW.md § Phase 3](../../../docs/testing/TDD-WORKFLOW.md):
   - **Trigger & Guardrails** (Green-to-Green, không thêm tính năng, bug mới → `SPAWN-RED`, không làm yếu test).
   - **Checklist A/B/C** (Contract v2 parity + `@repo/validators` SSOT; `RingBuffer` thật + `AsyncStorage` fail-closed + Backoff `useRef` + `WatchdogEngine` disarm/cleanup; biên kiến trúc `UI → Hooks/Context → Services → Validators → Contracts`, không silent `catch`).
   - **5 bước thực thi atomic** và **Báo cáo sau REFACTOR** theo mẫu chuẩn.

## Lệnh Kiểm Tra Chuẩn (`mobile/`)

```bash
cd mobile
pnpm test               # Chạy Vitest trên @repo/contracts, @repo/validators, @repo/design-tokens, mobile_app
pnpm validate:contract  # Kiểm tra contract v2.0.0 & chặn regression về topic v1
pnpm lint               # ESLint 9
pnpm check:all          # lint + test + validate:contract
```

> Xem danh sách các Probes đối kháng dành riêng cho Mobile IoT tại [ADVERSARIAL-TDD-GUIDE.md](ADVERSARIAL-TDD-GUIDE.md).
