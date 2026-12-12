# Quy Trình TDD Chuẩn — ESP32 Smart Home (`esp32_smart_home`)

> **Trạng thái:** Single Source of Truth (SSOT) cho toàn bộ repo  
> **Phạm vi áp dụng:** Firmware ESP32 (`src/`, `test/`), Server Python (`server/`), Mobile App (`mobile/`), Scripts & Integration (`scripts/`)  
> **Hợp đồng nền tảng:** [mqtt-contract.json](../contracts/mqtt-contract.json) (`v2.0.0`), [mqtt-contract.md](../contracts/mqtt-contract.md), [rule-contract.md](../contracts/rule-contract.md) (`2-tier`), [pin-contract.md](../contracts/pin-contract.md)

---

## 1. Triết Lý & 4 Nguyên Tắc Bất Biến

1. **Contract-First Baseline:** Mọi vòng TDD đều neo vào hợp đồng thực tế của dự án (MQTT v2 JSON, 2-tier Rule Contract, Pin Contract, `@repo/contracts`). Nếu phát hiện hợp đồng mơ hồ hoặc lệch giữa các phân hệ → chốt hợp đồng trước khi viết test.
2. **Incremental Domain-Driven RED (Mở rộng dần theo lát cắt):** Quá trình RED **không bao giờ** cover hết 100% domain chỉ từ lần thiết kế test ban đầu, dù đã có schema và đặc tả nghiệp vụ. Tập test được mở rộng dần theo từng **use case / domain invariant** qua nhiều vòng lặp nhỏ.
3. **Pragmatic, Contract-True GREEN (Đúng contract, rõ ràng — chưa ép tối ưu sâu):** Tối ưu hiệu năng, persistence, bộ nhớ hay kiến trúc đòi hỏi ngữ cảnh rộng hơn một test đơn lẻ. Pha GREEN tránh bẫy *"over-engineer"* hoặc *"plausible but subtly wrong"*; chỉ làm test pass bằng mã nguồn rõ ràng, dễ đọc, đúng contract.
4. **Dedicated REFACTOR Phase (Pha Refactor chuẩn chỉ):** Khi luồng nghiệp vụ đã đủ ngữ cảnh và 100% test đang GREEN, kích hoạt pha REFACTOR theo đúng bộ khung 4 phần: `Trigger & Guardrails` → `Checklist rà soát & tối ưu` → `Quy trình thực thi cụ thể` → `Định dạng báo cáo sau REFACTOR`.

---

## 2. Sơ Đồ Chu Trình 4 Pha

```text
Phase 0: Contract & Slice Baseline
   │  (Xác nhận contract SSOT + chọn 1 lát cắt Use Case / Invariant)
   ▼
Phase 1: Incremental RED ◄────────────────────────┐
   │  (Viết test FAIL cho lát cắt hiện tại;       │
   │   xác nhận FAIL đúng assertion nghiệp vụ)    │
   ▼                                              │ Còn use case / invariant
Phase 2: Pragmatic GREEN                          │ chưa đủ để khép luồng
   │  (Code rõ ràng, dễ đọc, đúng contract;       │
   │   tất cả test GREEN; không tối ưu sớm)       │
   ├── Đủ ngữ cảnh luồng hoặc chạm Trigger? ──────┘
   ▼ (Có)
Phase 3: Dedicated REFACTOR
   │  (Trigger & Guardrails → Checklist A/B/C → 5 bước thực thi → Báo cáo)
   ▼
Phase 4: Cross-Layer Verification
      (Contract Guard + Test suite các phân hệ liên quan + Lint/Typecheck)
```

---

## 3. Công Cụ Kiểm Thử Theo Phân Hệ

| Phân hệ | Runner chính | Lệnh chạy chuẩn | Ghi chú |
|---|---|---|---|
| **Mobile (`mobile/`)** | Vitest (Turborepo + `pnpm`) | `cd mobile && pnpm test` *(hoặc `pnpm --config.verify-deps-before-run=false test`)* · `pnpm validate:contract` · `pnpm lint` | Chạy thuần trên Node.js; hỗ trợ `--sequence.shuffle` |
| **Firmware (`src/`, `test/`)** | PlatformIO Unity (`env:native`) | `pio test -e native` & `pio run` | Test logic thuần không `#include <Arduino.h>` trên host |
| **Server (`server/`)** | Python `unittest` / `pytest` | `python -m unittest discover -s server/tests -v` | Test `RuleEngine`, `LogStore`, `MqttService`, `ApiController` |
| **E2E Wire (`scripts/`)** | `fake_esp32.py` + `golden_runner.py` | `python scripts/golden_runner.py` | Xác thực luồng MQTT v2.0.0 qua broker thật |

---

## 4. Chi Tiết Từng Pha

### Phase 0 — Contract & Slice Baseline

Trước khi gõ dòng test đầu tiên:
1. Kiểm tra file contract liên quan (`docs/contracts/mqtt-contract.json`, `rule-contract.md`, `pin-contract.md`, `mobile/packages/contracts/`).
2. Xác định rõ **1 lát cắt (Vertical Slice)** cụ thể:
   - Use case mục tiêu (1–2 câu).
   - Danh sách **Domain Invariants** cần bảo vệ trong lát cắt này.
   - Danh sách file sản xuất & file test dự kiến chạm tới.
3. Không cố liệt kê toàn bộ edge case của cả hệ thống trong 1 slice; các invariant phát hiện thêm sẽ mở thành các vòng RED kế tiếp.

---

### Phase 1 — Incremental Domain-Driven RED

#### Cách mở rộng tập test theo lớp (Layer-by-Layer Expansion)
Trong mỗi luồng nghiệp vụ, mở rộng các vòng RED theo thứ tự tự nhiên:
1. **Vòng 1 — Contract & Core Behavior:** Đúng topic (`smarthome/cmd`, `smarthome/logs`), đúng JSON schema, đúng mapping (`DOOR CLOSE` ↔ `CLOSED`, `tagId`/`tagLen` bytes).
2. **Vòng 2 — Wire Boundary & Fail-Closed:** JSON hỏng, thiếu trường, vượt byte limit (`160B` cmd / `192B` log), kiểu dữ liệu sai, `data` không phải object, `id` lạ, ký tự đặc biệt gây JSON injection.
3. **Vòng 3 — State Machine, Concurrency & Timing Invariants:** Chuyển trạng thái bị cấm, bấm đúp nhanh (`PENDING_*`), watchdog arm/disarm/rollback/jam, PIR debounce (`millis()` wrap-around), `durationSec` timer & `cooldownSec` của Rule Engine.
4. **Vòng 4 — Resilience & Recovery:** Broker disconnect, LWT `SYSTEM/OFFLINE`, storage corrupt, phục hồi trạng thái đã xác nhận.

#### 6 Quy Tắc Chống Test Ảo (Anti-Illusion Rules — Bắt Buộc)
1. **Cấm Tautology:** Mọi assertion phải kiểm tra output/state từ **mã sản xuất thật**; tuyệt đối cấm tự viết lại logic trong file test hoặc chỉ assert ngược trên mock tự tạo.
2. **Mock chỉ ở ranh giới I/O:** Chỉ mock ngoại vi ngoài quyền sở hữu hoặc phần cứng (MQTT transport/socket, GPIO/SPI/Servo, `AsyncStorage`, clock/timer, HTTP outbound). Cấm mock validator, reducer, parser, rule engine nội bộ.
3. **Cấm Assertion Yếu:** Không dùng `toBeDefined()`, `toBeTruthy()`, `not.toThrow()` làm assertion chính. Luôn assert giá trị cụ thể, state trước/sau, hoặc mã lỗi tường minh.
4. **Giá trị kỳ vọng độc lập:** Hardcode giá trị kỳ vọng có thể đọc hiểu bằng mắt thường; dùng bảng sự thật (`it.each` / parametrized) cho FSM & ma trận biên.
5. **Độc lập thứ tự:** Mỗi test tự khởi tạo fixture sạch, cleanup timer/state ở `afterEach`, chạy qua được khi đảo thứ tự (`--sequence.shuffle`).
6. **Xác nhận RED thực chứng:** Bắt buộc chạy test và quan sát **FAIL đúng lý do nghiệp vụ** (không phải SyntaxError hay ImportError) trước khi viết mã sản xuất.

---

### Phase 2 — Pragmatic, Contract-True GREEN

- Viết mã nguồn **rõ ràng, dễ đọc, đúng contract** để làm tập RED test hiện tại chuyển sang **GREEN** (và giữ toàn bộ test cũ GREEN).
- **Quy tắc chống Over-Engineering & "Plausible But Subtly Wrong":**
  - Không tự ý thiết kế cache/pool/abstraction layer phức tạp hoặc tối ưu hiệu năng sâu khi mới chạy 1 test đơn lẻ và luồng chưa hoàn chỉnh.
  - Mọi nhánh logic mới phải gắn với test RED hiện hữu.
  - Nếu trong quá trình code pha GREEN phát hiện thêm edge case / invariant chưa được test → ghi nhận vào danh sách RED cho vòng tiếp theo, không nhét code "đoán trước" không có test.
  - **Không sửa/làm yếu test để ép GREEN.** Nếu phát hiện chính test hiểu sai contract → quay lại Phase 0/1 cập nhật test tường minh trước.

---

### Phase 3 — Pha REFACTOR Chuẩn Chỉ (Bộ Khung 4 Phần)

Pha REFACTOR chỉ được thực hiện khi đã tích lũy đủ ngữ cảnh của cả luồng (sau 1 hoặc nhiều vòng RED→GREEN) và 100% test đang GREEN.

#### 3.1. Trigger & Guardrails

**Triggers (Điều kiện kích hoạt pha REFACTOR):**
1. **End-of-Flow Trigger:** Khép kín một luồng nghiệp vụ trọn vẹn (ví dụ: trọn luồng Command → Optimistic FSM → Watchdog Disarm/Rollback → LWT; hoặc trọn CRUD + Evaluation + Timed Revert của Rule Engine).
2. **Milestone / PR Gate Trigger:** Trước khi chốt checkpoint, tạo PR, hoặc gộp thay đổi liên phân hệ.
3. **Structural / Operational Smell Trigger:** Xuất hiện trùng lặp contract/parser ở >= 2 nơi, phát hiện vấn đề bộ nhớ/timer/file I/O, hoặc module/component bắt đầu phình to ôm quá nhiều trách nhiệm.

**Guardrails (5 Rào chắn bắt buộc):**
1. **Green-to-Green Lock:** Chỉ bắt đầu khi 100% test liên quan đang GREEN; sau mỗi lát cắt refactor nhỏ phải chạy lại test ngay để xác nhận vẫn GREEN.
2. **Behavior Preservation:** Không thêm tính năng mới, không đổi contract hành vi công khai trong bước refactor.
3. **Bug Discovery Detour (`SPAWN-RED`):** Nếu quá trình rà soát checklist phát hiện **lỗi hành vi thật** chưa có test bảo vệ → **không sửa lén trong bước refactor**; tách thành mini-cycle `RED (tái hiện bug) → GREEN (sửa bug)` rồi tiếp tục refactor.
4. **No Test Weakening:** Cấm xóa, `.skip`, hoặc nới lỏng assertion để ép xanh.
5. **Small Reversible Passes:** Chia refactor thành các lát cắt nhỏ, tách biệt theo chủ đề (Domain / Persistence & Perf / Architecture & Error Handling) để dễ review và hoàn nguyên.

#### 3.2. Checklist Rà Soát & Tối Ưu (100% Ngữ Cảnh `esp32_smart_home`)

##### Nhóm A — Domain, Event, Contract, Spec, Milestone & Business Logic
- [ ] **Contract Parity 4 chiều:** `docs/contracts/mqtt-contract.json` ↔ Firmware `src/` ↔ Server `server/` ↔ Mobile `@repo/contracts` & `@repo/validators` khớp topic, JSON schema, `CLOSE` vs `CLOSED`, `tagId`/`tagLen` (bytes), giới hạn byte (`160B` cmd / `192B` log) và error actions.
- [ ] **Single Source of Truth:** Không nhân bản logic validate/parse ở nhiều file (Mobile dùng chung `@repo/validators`; bỏ hằng số/nhánh legacy v1 thừa).
- [ ] **State Machine & Rule Invariants:** Không có trạng thái treo (`PENDING_*`, `JAMMED` bị clear nhầm), không vòng lặp rule (`smarthome/cmd` vs `smarthome/logs`), tôn trọng cooldown và luật bảo vệ cửa an toàn vật lý.
- [ ] **Event Log & i18n Integrity:** Log lưu theo key-based (`translationKey` + `params`), parity 100% EN/VI, severity chuẩn, không trộn chuỗi tĩnh.
- [ ] **Spec & Milestone Hygiene:** Đối chiếu với mục tiêu milestone hiện tại; xóa comment lỗi thời (ví dụ comment LWT `retain=true`) và dead code.

##### Nhóm B — Storage/Persistence, Hiệu Năng, Bộ Nhớ & Độ Tin Cậy (Reliability)
- [ ] **Firmware ESP32 (RAM / Heap / Timing):**
  - Không cấp phát `Arduino String` động trong MQTT callback / `LogService` / `CommandDispatcher`.
  - Buffer `char` tĩnh có kiểm tra tràn (`snprintf` return value); từ chối rõ payload quá cỡ thay vì cắt cụt âm thầm.
  - Không dùng `delay()` chặn `loop()`; so sánh `millis()` theo phép trừ unsigned (`now - start >= interval`) an toàn khi tràn 49 ngày.
- [ ] **Server Python (`rules.json` / `LogStore` / Threading / SSE):**
  - Ghi `rules.json` **atomic** (ghi file tạm + `os.replace`) và tránh ghi đĩa quá mức cho metadata runtime.
  - `LogStore` dùng `collections.deque(maxlen=...)` ($O(1)$) thay vì `list.pop(0)` ($O(n)$); dọn sạch SSE queue bị nghẽn/đóng.
  - Quản lý và hủy `threading.Timer` (`durationSec`) khi rule trigger lại cho cùng thiết bị, khi disable/delete rule, hoặc lúc shutdown.
- [ ] **Mobile App (`AsyncStorage` / RingBuffer / Backoff / Watchdog / Render):**
  - `RingBuffer` là pure service độc lập được dùng thật trong `LogContext` (không nhân bản inline).
  - Reconnect backoff không dính stale closure (dùng `useRef` cho `reconnectAttempt`).
  - `WatchdogEngine` được disarm ngay khi nhận log xác nhận hoặc broker disconnect, và `clearAll()` khi unmount.
  - Tránh re-render không cần thiết; giữ component UI mỏng (< 200 dòng, không chứa logic parse/MQTT).

##### Nhóm C — Kiến Trúc, Boundary & Error Handling
- [ ] **Biên phụ thuộc 1 chiều sạch:**
  - Firmware: `main → automation → devices → core`; logic thuần tách sạch khỏi `Arduino.h` để chạy `pio test -e native`.
  - Mobile: `Screens/Cards → Hooks/Context → Services → @repo/validators → @repo/contracts`.
  - Server: `ApiController → Services → Config`.
- [ ] **Fail-Closed & Security tại ranh giới I/O:**
  - Firmware: Escape JSON an toàn khi log chuỗi từ bên ngoài; reject payload sai schema hoặc vượt kích thước.
  - Server: Validate `/api/cmd` & `/api/rules` theo contract; chống path traversal ở `/static/`; kiểm tra SSRF ở webhook URL; không đẩy payload rác vào `RuleEngine`.
  - Mobile: Parse JSON / `AsyncStorage` / MQTT payload fail-closed — cấm `?? 0` hoặc fallback che giấu lỗi cảm biến/trạng thái.
- [ ] **Zero Silent Failures:** Rà soát mọi `catch (_) {}`, `except Exception: pass` — lỗi phải chuyển thành trạng thái rõ ràng hoặc log có ngữ cảnh.
- [ ] **Resource Cleanup:** Đảm bảo mọi subscription, timer, socket, SSE stream được giải phóng sạch sẽ khi unmount/disconnect/shutdown.

#### 3.3. Quy Trình Thực Thi Cụ Thể Pha REFACTOR (5 Bước)

1. **Bước 1 — Khóa Baseline Xanh:** Chạy toàn bộ test suite + contract guard + lint/typecheck của phân hệ liên quan; ghi nhận số lượng test PASS làm mốc đối chiếu.
2. **Bước 2 — Quét & Phân Hạng (Checklist A/B/C):** Quét toàn bộ file trong luồng, phân loại thành:
   - `P0`: Hỏng dữ liệu/rò rỉ tài nguyên/lỗi bảo mật/fail-open/lệch contract.
   - `P1`: Vi phạm biên kiến trúc, trùng lặp logic cốt lõi, silent error swallowing.
   - `P2`: Tối ưu hiệu năng/bộ nhớ, tách hàm dài, đặt tên tường minh, dọn dead code/comment cũ.
   - `SPAWN-RED`: Bug hành vi thật phát hiện thêm → tách ra mini RED→GREEN trước khi refactor tiếp.
3. **Bước 3 — Thực Thi Từng Lát Cắt Atomic:** Sửa theo thứ tự `P0` → `P1` → `P2`, mỗi lát cắt chỉ xử lý 1 nhóm vấn đề rõ ràng.
4. **Bước 4 — Xác Thực Sau Mỗi Lát Cắt:** Chạy lại test + lint/typecheck + contract guard; nếu có regression → hoàn nguyên lát cắt ngay và điều tra nguyên nhân.
5. **Bước 5 — Xuất Báo Cáo Sau REFACTOR:** Điền đầy đủ theo mẫu chuẩn §3.4 và đính kèm vào PR / commit summary (`refactor(<scope>): ...`).

#### 3.4. Định Dạng Báo Cáo Sau REFACTOR

```markdown
## REFACTOR REPORT — <Slice / Feature / Milestone>

### 1. Trigger & Scope
- **Trigger:** <End-of-Flow | Milestone Gate | Structural/Perf Smell>
- **Phân hệ tác động:** <Firmware | Server | Mobile | Scripts>
- **Files thay đổi:** <danh sách file + (+/- lines)>
- **Guardrails Check:** [x] No new features  [x] No contract break  [x] No test weakening

### 2. Verification Matrix (Baseline -> Post-Refactor)
| Phân hệ | Lệnh kiểm tra đã chạy | Trước Refactor | Sau Refactor | Ghi chú |
|---|---|---|---|---|
| Firmware (`native`) | `pio test -e native` | X/X PASS | X/X PASS | ... |
| Server (`python`) | `python -m unittest ...` | X/X PASS | X/X PASS | ... |
| Mobile (`vitest`) | `pnpm test` | X/X PASS | X/X PASS | ... |
| Contract & Lint | `pnpm validate:contract && pnpm lint` | PASS | PASS | ... |

### 3. Kết Quả Rà Soát Theo Checklist
#### A. Domain, Event, Contract & Business Logic
- [P0/P1/P2] <Vấn đề -> Thay đổi đã thực hiện -> File:line>
#### B. Persistence, Hiệu Năng, Bộ Nhớ & Độ Tin Cậy
- [P0/P1/P2] <Vấn đề -> Thay đổi đã thực hiện -> File:line>
#### C. Kiến Trúc & Error Handling
- [P0/P1/P2] <Vấn đề -> Thay đổi đã thực hiện -> File:line>

### 4. Bug/Gap Phát Hiện Thêm (SPAWN-RED)
- <Liệt kê bug/invariant đã tách thành RED test mới, hoặc "Không phát hiện">

### 5. Rủi Ro Còn Lại & Rollback
- **Rủi ro / Giả định:** <nếu có>
- **Rollback:** `git revert <commit-sha>`
```

---

### Phase 4 — Cross-Layer Verification

Trước khi chốt PR / Checkpoint:
1. Chạy contract guard (`pnpm validate:contract`) và toàn bộ test suite các phân hệ bị ảnh hưởng.
2. Nếu thay đổi chạm đường truyền MQTT hoặc phần cứng: chạy `python scripts/golden_runner.py` (sim mode) và xác nhận cuối cùng trên board ESP32 thật khi có phần cứng.
