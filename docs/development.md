# Quy trình phát triển & debug — làm việc được khi không có board

Phiên bản: **1.0.0**. Người soạn: member 1. Ngày: 02/11/2026.

Nguyên tắc: **đừng debug trên board**. Lỗi phải tái lập được trên máy tính; board chỉ dùng để xác nhận lần cuối. Đi kèm [architecture.md](architecture.md).

## 1. Unit test trên máy (`env:native`)

- Thêm `[env:native]` (`platform = native`, framework Unity) vào `platformio.ini`; chạy `pio test -e native` — không cần board, ai cũng chạy được.
- Chỉ test logic thuần **không include `Arduino.h`** — vào/ra qua `char*`, `millis()` nhận tham số `now` thay vì gọi trực tiếp. Đặt ở `*_logic.h` (architecture §2).
- Danh sách test tối thiểu theo contract:

| Nhóm | Test |
|---|---|
| Light | `ON`/`OFF` hợp lệ; `on`, có `\n`, có ngoặc kép bị từ chối; lệnh sai ⇒ state giữ nguyên |
| Door | `OPEN`/`CLOSE` hợp lệ; state publish là `CLOSED` (khác chữ lệnh `CLOSE`) |
| Motion | Chỉ cạnh LOW→HIGH tính; giữ HIGH không lặp sự kiện |
| RFID | JSON đủ `uid` + `result`; uid hex in hoa không dấu cách; ≤ 128 byte |
| motion_door | Detect ⇒ mở; sau 2s ⇒ đóng; không chặn vòng loop |

- Phần gọi phần cứng (`pinMode`, `servo.write`, …) nằm trong `.cpp` thiết bị, chỉ kiểm tra trên board.

## 2. Giả lập ESP32 (`scripts/fake_esp32.py`)

Đọc thẳng `docs/mqtt-contract.json` để không lệch contract:

- Subscribe `smarthome/cmd/+`, validate payload; lệnh sai chỉ log, đúng thì publish state retain (`CLOSE` ⇒ `CLOSED`).
- Mô phỏng online/offline và LWT `OFFLINE`; client id riêng, không trùng `ESP32_SmartHome_Core`.
- **Chế độ replay**: phát lại trình tự tin đã ghi từ phiên thật (MQTTX export) — tái lập lỗi của board ngay trên laptop.
- Ai dùng: member 4 phát triển app không cần board; member 2/3 chạy logic mới trước lượt board; ai làm sai contract bị từ chối ngay (vd `"ESP32 SEND ON"`).

Bắt trình tự tin thật: MQTTX lưu hội thoại, hoặc dashboard EMQX.

## 3. Khi có board: tận dụng Serial

- Thêm `monitor_filters = esp32_exception_decoder, time` vào `platformio.ini`: crash tự dịch ra `file:dòng`, log có timestamp đối chiếu được với timeline MQTT.
- Log theo `TAG + mức` (`NET`, `MQTT`, `LIGHT`, `DOOR`, `MOTION`, `RFID`, `AUTO`), thay cho `println` rải rác; mỗi lệnh đọc được trọn vòng đời `RX → hợp lệ → actuator → TX state`.
- Dòng sức khỏe ~30s: heap free, RSSI, `mqttClient.state()` — heap giảm dần ⇒ rò rỉ, phát hiện trước khi crash.
- Quy tắc cứng: **không nối `String` trong callback** — dùng buffer `char` tĩnh. `String` gây phân mảnh heap ⇒ crash muộn, xa chỗ gây lỗi, khó truy vết nhất trên ESP32.

## 4. Vòng debug 5 bước

1. Chụp trình tự tin MQTT + trace Serial.
2. Phát lại bằng `fake_esp32.py --replay`.
3. Viết test native thất bại tái hiện đúng lỗi.
4. Sửa đến khi test xanh; giữ test lại để không tái diễn.
5. Xác nhận trên board một lần cuối.

Thường chỉ cần board ở bước 1 và 5. JTAG/ESP-Prog là lựa chọn cuối — hầu hết lỗi thuộc logic/truyền tin.

## 5. CI và board dự phòng

- GitHub Actions: mỗi push chạy `pio run` (build firmware) + `pio test -e native` — không ai phá build mà không biết, không cần board. Từ Phase 5I, CI build cả ba env firmware (`wt32-eth01`, `wt32-eth01-secure`, `wt32-eth01-ota`) và có workflow [security.yml](../.github/workflows/security.yml) riêng: gitleaks (quét secret trên toàn lịch sử), pip-audit + `pnpm audit` (dependency), trivy (fs + 2 image compose) và CodeQL hằng tuần; Dependabot tự mở PR nâng cấp dependency (`.github/dependabot.yml`).
- DevKit ESP32 rẻ (~5$) làm board dự phòng: firmware nguyên, chỉ khác số chân trong config; không ai phải chờ wt32-eth01 luân chuyển. Lưu ý wt32-eth01 không có USB, cần adapter USB-TTL; DevKit cắm thẳng.

## 6. Chạy docker compose an toàn (Phase 5B)

Từ Phase 5B, broker EMQX mặc định **bật xác thực + profile hardened**: không còn
kết nối nặc danh, mỗi broker client (ESP32 / server) dùng mật khẩu role
riêng và chỉ đụng đúng slice ACL của mình (app mobile không còn là broker
client — nó đi qua HTTPS/SSE của server).

- Tạo `.env` từ `.env.example` (`cp .env.example .env`), sinh mật khẩu bằng
  `openssl rand -hex 32`; `.env` đã được git-ignore, `.env.example` là template
  được commit.
- Chạy `./scripts/gen-certs.sh` **trước** lần `docker compose up` đầu tiên để
  có PKI nội bộ (TLS broker/server/mobile).
- Server web kết nối EMQX bằng role `server` (không phải superuser);
  `MQTT_PASSWORD` phải khớp `EMQX_SERVER_PASSWORD` (hoặc để trống để tự kế thừa).
- Lưu ý TLS (mặc định Phase E, cập nhật sau WSS→SSE): broker chỉ giữ listener
  **MQTTS `8883`** (hai client duy nhất: ESP32 và server); server kết nối qua
  `mqtts://broker:8883` và xác minh chứng chỉ broker bằng
  CA được mount (`MQTT_TLS_CA=/run/certs/ca.crt`); dashboard chạy HTTPS trên
  cổng publish **`8443`** (đổi bằng `WEB_PUBLISH_PORT`) và app mobile tiêu thụ
  telemetry/lệnh qua cùng listener HTTPS này — SSE `GET /api/stream` +
  REST `POST /api/cmd` với Bearer token, không còn WSS `8084` trực tiếp tới broker.

### Chế độ legacy cho lớp học / demo (escape hatch)

Muốn quay lại hành vi nặc danh, plaintext như trước khi harden, phải khai báo
**tường minh và ĐỦ BỘ** trong `.env` (không bao giờ là mặc định — thiếu một
mục sẽ để lại stack nửa vời, ví dụ TLS vẫn bật trong khi listener đã về
plaintext):

```bash
EMQX_SECURITY_PROFILE=legacy
EMQX_AUTH_ENABLED=false
EMQX_TLS_ENABLED=false
SERVER_SECURITY_PROFILE=legacy
MQTT_PORT=1883
MQTT_TLS_CA=
WEB_TLS_CERT=
WEB_TLS_KEY=
WEB_PUBLISH_PORT=5000
CORS_ALLOWED_ORIGINS=*
```

Khi đó ACL allow-all kiểu legacy được render, broker không xác thực và không
TLS, server nối plaintext MQTT 1883 và dashboard chạy HTTP thuần trên cổng
5000 — chỉ dùng trong mạng lab mà bạn toàn quyền kiểm soát.

## Tham khảo

[architecture.md](architecture.md) · [Contract MQTT v1.0.0](contracts/mqtt-contract.md) · [PubSubClient 2.8](https://pubsubclient.knolleary.net/api)
