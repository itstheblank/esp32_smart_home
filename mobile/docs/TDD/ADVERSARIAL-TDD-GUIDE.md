# Cẩm Nang Kiểm Thử Đối Kháng (Adversarial Probes) — Mobile IoT (`v2.0.0`)

> **SSOT quy trình:** [docs/testing/TDD-WORKFLOW.md](../../../docs/testing/TDD-WORKFLOW.md)  
> **Hợp đồng MQTT:** [docs/contracts/mqtt-contract.json](../../../docs/contracts/mqtt-contract.json) (`v2.0.0`: `smarthome/cmd` + `smarthome/logs`, QoS 0, `retain=false`)

Tài liệu này liệt kê các **Domain Probes** được bổ sung **tăng dần (Incremental RED)** theo từng lát cắt nghiệp vụ cho phân hệ `mobile/`. Không bắt buộc nhồi tất cả 6 probes ngay từ lần viết test đầu tiên; hãy mở rộng tập test qua từng vòng RED khi luồng nghiệp vụ hình thành.

---

## 1. 4 Căn Bệnh Kiểm Thử Bắt Buộc Loại Bỏ

| Căn bệnh | Ví dụ sai đã từng tồn tại | Quy tắc khắc phục |
|---|---|---|
| **Tautology (Test tự xưng)** | Tự viết vòng lặp `buffer.unshift()` trong test mà không import `RingBuffer`; hoặc chỉ test `AsyncStorage.setItem/getItem` trên mock `Map` mà không gọi Context thật. | Mọi test bắt buộc gọi hàm/service/hook/context sản xuất thật. |
| **Weak Assertion** | Chỉ dùng `expect(Comp).toBeDefined()` hoặc `not.toThrow()`. | Assert giá trị, state machine, payload JSON và tác dụng phụ cụ thể. |
| **Contract Split / Drift** | `@repo/validators` vẫn parse schema v1 trong khi `mqttLogAdapter.ts` tự viết parser tay v2. | Gom schema JSON v2 vào `@repo/validators` làm SSOT duy nhất. |
| **Silent / Deceptive Fallback** | Bỏ qua `data` sai kiểu thành `{}`, nuốt lỗi bằng `catch (_) {}`, hoặc dùng `?? 0` che giấu mất tín hiệu. | Fail-closed: reject payload sai contract, trả trạng thái `OFFLINE` / `null` / rollback rõ ràng. |

---

## 2. Ma Trận 6 Probes Đối Kháng Theo Contract v2.0.0

### Probe 1 — Wire Contract v2 & Payload Boundary
- **Command (`smarthome/cmd`):** `buildCommandPayload()` xuất đúng JSON `{"device":"LIGHT"|"DOOR","id":1,"action":"ON"|"OFF"|"OPEN"|"CLOSE","data":{}}` với `retain=false`, kích thước `<= 160` bytes. Tuyệt đối không xuất `"CLOSED"` làm command, không xuất topic v1 (`smarthome/cmd/*`).
- **Log (`smarthome/logs`):** `@repo/validators` (`parseMqttLogPayload`) từ chối (fail-closed): JSON lỗi, non-object, thiếu `device`/`id`/`action`/`success`, `id < 0` hoặc không phải integer, `data` không phải plain object (vd array/string/null), payload vượt quá `192` bytes.
- **RFID `tagId` / `tagLen`:** `tagId` phải khớp `^[0-9A-Fa-f]{2,16}$` (chuẩn hóa uppercase), `tagLen` là **số byte** (`1..8`); nếu `tagLen` được gửi kèm thì phải khớp `tagId.length === tagLen * 2`.

### Probe 2 — Optimistic FSM, Watchdog Disarm & Rollback / Jam
- Khi gửi lệnh `LIGHT` (`ON`/`OFF`): FSM chuyển `PENDING_ON`/`PENDING_OFF`, arm watchdog `3000ms`.
  - Nếu nhận log `LIGHT` `success: true` → cập nhật state và **disarm watchdog ngay lập tức** (không bắn rollback trễ).
  - Nếu nhận log `LIGHT` `success: false` hoặc hết `3000ms` hoặc `publish()` throw → **disarm** và rollback về `lightState` đã xác nhận.
- Khi gửi lệnh `DOOR` (`OPEN`/`CLOSE`): FSM chuyển `PENDING_OPEN`/`PENDING_CLOSE`, arm watchdog `4000ms`.
  - Nếu nhận log `DOOR` `OPEN`/`CLOSE` với `success: true` → cập nhật `OPEN`/`CLOSED` và **disarm watchdog**.
  - Nếu `publish()` throw hoặc nhận log `DOOR` `success: false` khi đang `PENDING_*` → rollback về `doorState` đã xác nhận, **tuyệt đối không xóa nhầm trạng thái `JAMMED` thật**.
  - Nếu hết `4000ms` mà vẫn đang `PENDING_*` → chuyển sang `JAMMED`.

### Probe 3 — Concurrency, Rapid Click & Timer Lifecycle
- Bấm liên tiếp khi thiết bị đang `PENDING_*` hoặc `JAMMED` hoặc `!canSendCommands`: bị chặn (guard), không gửi bão gói tin lên `smarthome/cmd`.
- Khi component unmount hoặc broker disconnect: mọi timer trong `WatchdogEngine` được giải phóng (`clearAll()`), không có timer mồ côi bắn action sau khi unmount.
- Lệnh gửi từ nhiều điểm vào (`LightControlCard`, `DoorSecurityCard`, `QuickActionsModal`) dùng chung trạng thái watchdog đồng bộ trong `DeviceContext`.

### Probe 4 — Network Resilience, Exponential Backoff & LWT (`SYSTEM/OFFLINE`)
- Nhận log `{"device":"SYSTEM","id":0,"action":"OFFLINE","success":true,"data":{}}` → `esp32Online = false`, `canSendCommands = false`, khóa nút điều khiển, cập nhật audit sang `OFFLINE`.
- Khi Broker mất kết nối (`BROKER_STATUS_CHANGED(false)`): `canSendCommands = false`, hủy watchdog và rollback mọi trạng thái `PENDING_*` để không kẹt spinner.
- Reconnect backoff: `reconnectAttempt` tăng đúng (`0 → 1 → 2 → ...`) qua `useRef` (không dính stale closure), bị reset về `0` khi kết nối thành công và bị hủy sạch khi `disconnect()` thủ công.

### Probe 5 — Event Log RingBuffer & Key-Based i18n Parity
- `RingBuffer` là pure service độc lập được `LogContext` sử dụng trực tiếp: giữ tối đa `50` bản ghi mới nhất, loại bản ghi cũ nhất chính xác.
- Nhật ký lưu theo `translationKey` + `params` (không lưu chuỗi tĩnh); kiểm tra parity 100% giữa `translations.vi` và `translations.en`.

### Probe 6 — Storage Persistence & Fail-Closed Hydration
- Kiểm tra trực tiếp các Provider/Storage helper thật (`ThemeProvider`, `I18nProvider`, `LogProvider`, `MqttProvider`) với mock `AsyncStorage` ở biên I/O:
  - Dữ liệu hợp lệ được khôi phục đúng.
  - Dữ liệu JSON bị hỏng/corrupt trong `AsyncStorage` không làm crash app và rơi về trạng thái mặc định an toàn (fail-closed).
