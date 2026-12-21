# Hướng Dẫn Kỹ Thuật Dành Cho AI Agents & Developers — Phân Hệ Mobile (`mobile/`)

> **Dự án:** ESP32 Smart Home IoT System (`esp32_smart_home`)  
> **Phân hệ:** `mobile/` (`pnpm` workspace + Turborepo: `mobile_app/`, `packages/contracts`, `packages/validators`, `packages/design-tokens`)  
> **Hợp đồng MQTT:** [docs/contracts/mqtt-contract.json](../../docs/contracts/mqtt-contract.json) (`v2.0.0`) · [docs/contracts/mqtt-contract.md](../../docs/contracts/mqtt-contract.md)  
> **Quy trình TDD SSOT:** [docs/testing/TDD-WORKFLOW.md](../../docs/testing/TDD-WORKFLOW.md)

---

## 1. Kiến Trúc & Toolchain Thực Tế

- **Package Manager:** Sử dụng **`pnpm`** trong thư mục `mobile/` (monorepo `pnpm-workspace.yaml` + Turborepo). Không chạy `npm ci` độc lập trong `mobile_app/` vì `mobile_app` phụ thuộc các gói `workspace:*` (`@repo/contracts`, `@repo/validators`, `@repo/design-tokens`).
- **Ngăn xếp công nghệ:** React Native / Expo + TypeScript + SSE/REST transport (`ServerStreamClient` + `SseFrameParser` cho `GET /api/stream`, `ServerApiClient` cho `POST /api/cmd` — qua HTTPS tới Python server, không còn `paho-mqtt`/WSS trực tiếp tới broker) + Zod (`@repo/validators`) + Vitest + ESLint 9 + Prettier.
- **Biên phụ thuộc 1 chiều (Headless-First):**
  ```text
  Screens & Cards (Thin UI, < 200 dòng, không parse JSON/MQTT)
        │
        ▼
  Hooks & Contexts (DeviceContext, MqttContext, LogContext, useMqttCommand)
        │
        ▼
  Pure Services (deviceStateMachine, mqttLogAdapter, ringBuffer, watchdogEngine, backoffPolicy, subscriptionDispatcher)
        │
        ▼
  @repo/validators (Zod v2 schemas — Fail-Closed SSOT)
        │
        ▼
  @repo/contracts (Topics, Device IDs, FSM transitions, ASYNC_CONFIG)
  ```

---

## 2. Quy Tắc Contract MQTT v2.0.0 Bắt Buộc

- **Chỉ dùng 2 topic:** `smarthome/cmd` (App → ESP32, `retain=false`, QoS 0) và `smarthome/logs` (ESP32 → App, `retain=false`, QoS 0). **Cấm quay lại các topic v1** (`smarthome/cmd/*`, `smarthome/state/*`, `smarthome/event/access`).
- **Đường đi lệnh/log (WSS→SSE migration):** App **không kết nối broker trực tiếp**. Lệnh đi qua REST `POST /api/cmd` (HTTPS, Bearer token) — Python server validate rồi publish lên `smarthome/cmd`; log nhận qua SSE `GET /api/stream` (`ServerStreamClient` + `SseFrameParser`) — server relay các frame `smarthome/logs`/`smarthome/cmd`. Endpoint mặc định hardened: **HTTPS `:8443`**.
- **Command vocabulary:** `LIGHT` nhận `"ON"`/`"OFF"`; `DOOR` nhận `"OPEN"`/`"CLOSE"` (**không bao giờ gửi `"CLOSED"`**).
- **RFID payload:** `data.tagId` là hex viết hoa `2..16` ký tự, `data.tagLen` là số **byte** (`1..8`, `tagId.length === tagLen * 2`).
- **Validation SSOT:** Toàn bộ việc parse/validate gói tin MQTT đi qua `@repo/validators` (fail-closed, kiểm tra giới hạn `192` bytes cho `smarthome/logs` và `160` bytes cho `smarthome/cmd`).

---

## 3. Quy Trình TDD & Pha REFACTOR Chuẩn

Tuân thủ [docs/testing/TDD-WORKFLOW.md](../../docs/testing/TDD-WORKFLOW.md) và [mobile/docs/TDD/ADVERSARIAL-TDD-GUIDE.md](../docs/TDD/ADVERSARIAL-TDD-GUIDE.md):

1. **Phase 0 (Contract & Slice Baseline):** Kiểm tra `mqtt-contract.json` và chốt 1 lát cắt use case / invariant.
2. **Phase 1 (Incremental RED):** Viết test FAIL theo từng lát cắt, mở rộng dần qua các vòng lặp. Nghiêm cấm tautology (tự viết logic trong test / test ngược mock), cấm weak assertions (`toBeDefined()`), chỉ mock ở ranh giới I/O.
3. **Phase 2 (Pragmatic GREEN):** Làm test pass với logic rõ ràng, dễ đọc, đúng contract — tránh over-engineering hoặc tối ưu sớm khi luồng chưa hoàn chỉnh.
4. **Phase 3 (Dedicated REFACTOR):** Sau khi khép luồng hoặc trước PR/milestone, chạy đủ bộ khung 4 phần (`Trigger & Guardrails` → `Checklist A/B/C` → `5 bước thực thi` → `REFACTOR Report`). Nếu phát hiện bug mới trong lúc rà soát → tách sang mini `RED → GREEN` (`SPAWN-RED`).

---

## 4. Lệnh Kiểm Tra Cục Bộ

```bash
cd mobile

# 1. Chạy toàn bộ unit/integration tests trên monorepo
pnpm test

# 2. Kiểm tra tính toàn vẹn Contract MQTT v2.0.0
pnpm validate:contract

# 3. Kiểm tra ESLint & Prettier
pnpm lint
pnpm format:check

# 4. Chạy tổng hợp (lint + test + validate:contract)
pnpm check:all
```
