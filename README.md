# ESP32 Smart Home

Hệ thống IoT điều khiển và giám sát thiết bị trong nhà qua mạng LAN với kiến trúc **Hardened-by-Default (TLS toàn trình + Xác thực & ACL)**: ESP32 đọc cảm biến (PIR, RFID) và điều khiển thiết bị (đèn, cửa servo), mọi tin nhắn đi qua broker **EMQX** (MQTTS `:8883`) theo [MQTT contract v2.0.0](docs/contracts/mqtt-contract.md). Người dùng điều khiển bằng **App Mobile** (React Native/Expo) hoặc **Web Dashboard** (Python) qua **HTTPS `:8443`** (SSE + REST + Bearer Token), kèm **Rules Engine** tự động hóa và lưu lịch sử sự kiện vào SQLite.

> **Trạng thái hiện tại (`main` & `feat/final-report`): Final Hardened Release (Secure-Only)** — Toàn bộ stack (Broker EMQX, Python Server/Web, ESP32 Firmware, Mobile App) chạy mặc định chế độ **Bảo mật duy nhất** (`HTTPS :8443` + `MQTTS :8883` + Auth/ACL + PIN/Biometric).
> *(Nếu cần chế độ **Nội bộ Lab HTTP :5000 / MQTT :1883** song song để chạy giả lập, sử dụng nhánh riêng `feat/lab-https-demo` cùng `scripts/switch-mode.ps1`.)*

## Kiến trúc tổng thể

```text
 PIR / RFID / Đèn / Servo                     Web Dashboard + Rules Engine (server/, HTTPS :8443)
          │                                            ▲
      ESP32 WT32-ETH01 ── MQTTS 8883 ──► EMQX Broker ◄── MQTTS 8883 ── Python Server (server/)
         (role: esp32)    smarthome/cmd  ◄── lệnh JSON (app, dashboard, rule)      ▲
                          smarthome/logs ──► log JSON (trạng thái + sự kiện)       │
                                                            App Mobile (mobile/) ◄── SSE + REST qua HTTPS :8443
                                                            (GET /api/stream, POST /api/cmd, Bearer Token)
```

| Topic | Chiều | Payload |
|---|---|---|
| `smarthome/cmd` | App / Server → ESP32 | `{"device":"LIGHT","id":1,"action":"ON","data":{}}` |
| `smarthome/logs` | ESP32 → App / Server | `{"device":"DOOR","id":1,"action":"OPEN","success":true,"data":{}}` |

QoS 0, retain `false` cho cả hai. Last Will: log `SYSTEM`/`OFFLINE` trên `smarthome/logs`. Chi tiết: [mqtt-contract.md](docs/contracts/mqtt-contract.md) · [mqtt-contract.json](docs/contracts/mqtt-contract.json).

## Cấu trúc repo

| Thư mục | Nội dung |
|---|---|
| `src/` | Firmware ESP32 (PlatformIO, Arduino, mặc định `wt32-eth01-secure`): `core/` (Wi-Fi, MQTTS fail-closed, log, command dispatcher), `devices/` (light, door, motion, rfid), `automation/` |
| `server/` | Web dashboard + Rules engine + SQLite `EventDatabase` + RFID Whitelist + REST/SSE API (Python, Paho MQTT), xem [server/README.md](server/README.md) |
| `mobile/` | **App Mobile** (pnpm workspace riêng): `mobile_app/` (React Native/Expo: dashboard, điều khiển đèn/cửa, PIN/Biometric gate, năng lượng 24h thật từ `/api/stats/energy`, RFID whitelist sống, giọng nói, Quick Paste Setup HTTPS-only), `packages/` (`contracts`, `validators`, `design-tokens`, config ESLint/TS) |
| `docker/` | Cấu hình & entrypoint hardened cho EMQX 6.2.4 (`acl.conf`, `entrypoint.sh` tự sinh Erlang cookie & khóa cổng plaintext) |
| `scripts/` | Script setup nhanh & công cụ kiểm thử: `setup-secure-demo.ps1` (auto Wi-Fi IPv4 + `--reuse-ca` + `-SyncEsp32` + `-CopySetup`), `gen-certs.sh`, `mqtt_wire.py`, `fake_esp32.py`, `golden_runner.py`, `periodic_toggle.py`, `discover_devices.py`, `scripts/tests/` |
| `docs/` | [contracts](docs/contracts/) (MQTT, chân pin, rule), [kiến trúc](docs/architecture.md), [quy trình phát triển](docs/development.md), [bảo mật](docs/security/) (overview, threat model, runbook, checklist, OTA, RFID), [báo cáo cuối kỳ & slide](docs/reports/final-report/) |

---

## Khởi động & Cấu hình nhanh toàn bộ các Domain (Secure-Only)

### 1. Khởi động nhanh Docker Stack + PKI + `.env` (Khuyến nghị — 1 lệnh trên Windows)

Script [scripts/setup-secure-demo.ps1](scripts/setup-secure-demo.ps1) tự động nhận diện **IPv4 Wi-Fi đang kết nối** (như `ipconfig`), tự sinh/cập nhật chứng chỉ TLS **giữ nguyên Root CA (`--reuse-ca`)** để không phải cài lại `ca.crt` khi đổi Wi-Fi, tạo `.env` hardened (không in secret ra màn hình), khởi động Docker Compose và kiểm tra sống `https://<wifi-ip>:8443/api/health` + `HTTP 401`:

```powershell
# Khởi động đầy đủ chế độ bảo mật + copy sẵn link 1-paste cho Mobile App vào Clipboard
.\scripts\setup-secure-demo.ps1 -CopySetup

# Demo thực tế: kèm IP Hotspot dự phòng (192.168.137.1) + đồng bộ luôn src/config.local.h cho ESP32
.\scripts\setup-secure-demo.ps1 -IncludeHotspot -SyncEsp32 -CopySetup

# Khi máy nối nhiều mạng (Wi-Fi + Hotspot) và muốn bấm số chọn adapter
.\scripts\setup-secure-demo.ps1 -PickIp -CopySetup

# Kiểm tra trạng thái stack, IP Wi-Fi và SAN chứng chỉ hiện tại
.\scripts\setup-secure-demo.ps1 status
```

#### Khởi động thủ công (Linux / macOS / Docker Compose trực tiếp)

```bash
cp .env.example .env                               # điền EMQX_*_PASSWORD, SERVER_AUTH_TOKEN (openssl rand -hex 32)
./scripts/gen-certs.sh <LAN_IP>                    # sinh PKI lần đầu (hoặc thêm --reuse-ca khi đổi IP Wi-Fi)
docker compose up -d --force-recreate              # khởi động EMQX (MQTTS :8883) + Web Server (HTTPS :8443)
docker compose ps                                  # xác nhận cả 2 container đều healthy
```

- **Web Dashboard:** `https://localhost:8443` hoặc `https://<WIFI_IP>:8443` (cài `certs/ca.crt` vào Trust Store 1 lần; đăng nhập bằng `SERVER_AUTH_TOKEN`).
- **Rules Engine:** `https://<WIFI_IP>:8443/rules` (lưu tại `server/data/rules.json`).
- **EMQX Broker:** MQTTS `:8883` (chỉ role `esp32` và `server`), EMQX Dashboard `http://localhost:18083` (chỉ loopback).

### 2. Domain Firmware ESP32 (`src/`)

1. Chạy đồng bộ tự động từ host (tạo/cập nhật `src/config.local.h` — file gitignored, tự điền IP Wi-Fi, port `8883`, `esp32` password và `SMARTHOME_CA_PEM`):
   ```powershell
   .\scripts\setup-secure-demo.ps1 -SyncEsp32
   ```
2. Mở `src/config.local.h` điền `LOCAL_WIFI_SSID` / `LOCAL_WIFI_PASSWORD` (chỉ cần làm 1 lần, các lần sau script tự giữ nguyên).
3. Nạp firmware chế độ bảo mật mặc định (`wt32-eth01-secure`) và mở Serial Monitor (`115200`):
   ```powershell
   pio run -e wt32-eth01-secure -t upload
   pio device monitor -b 115200
   ```
   *(Firmware chạy fail-closed: từ chối kết nối nếu thiếu CA hoặc credential MQTT.)*

### 3. Domain App Mobile (`mobile/`)

```powershell
cd mobile
pnpm install          # cài đặt pnpm workspace
pnpm dev:mobile       # chạy Expo (mobile/mobile_app)
```

- **Kết nối nhanh 1 chạm (HTTPS-only `:8443`):**
  1. Trên máy chủ chạy `.\scripts\setup-secure-demo.ps1 -CopySetup -NoRestart` (copy `smarthome://setup?url=...&token=...` vào Clipboard).
  2. Trên App Mobile vào **Cài đặt (Settings)** → **Dán cấu hình nhanh (Demo 1-chạm)** → **Dán** → **Áp Dụng** → **Lưu & Kết Nối**.
  3. Với CA nội bộ tự ký, cài `certs/ca.crt` vào điện thoại **1 lần duy nhất** (nhờ `--reuse-ca`, đổi mạng Wi-Fi vẫn giữ nguyên trust).

### 4. Domain Kiểm thử toàn hệ thống

```powershell
# Mobile App (Lint + Contract v2.0.0 Guard + 394 Vitest tests)
cd mobile; pnpm check:all

# Server & Security Hardening (Pytest)
pytest server/tests -v

# Firmware ESP32 (PlatformIO Unity native — 80 tests)
pio test -e native

# Scripts & E2E protocol tests
python -m unittest discover -s scripts/tests -v
```

---

## Bảo mật (Phase 5 — Hardened-by-Default)

- **Transport:** Mọi đường truyền đều mã hóa TLS 1.2/1.3 (`MQTTS :8883`, `HTTPS :8443`); EMQX tự đóng listener plaintext (`1883`/`8083`) ở chế độ hardened.
- **Auth & ACL:** Broker phân quyền tối thiểu theo role (`esp32` chỉ publish `smarthome/logs` + subscribe `smarthome/cmd`; `server` quản lý `smarthome/#`); HTTP API bảo vệ bằng `Authorization: Bearer <SERVER_AUTH_TOKEN>` + rate limit + security headers + SSRF guard.
- **Mobile App:** Chỉ chấp nhận `HTTPS :8443` trên `main` & `feat/final-report`, lưu token trong `SecureStore`, khóa thao tác mở cửa bằng **PIN + Biometric** với brute-force lockout bền vững.
- **Tài liệu bảo mật chi tiết:** [overview.md](docs/security/overview.md) · [threat-model.md](docs/security/threat-model.md) · [runbook.md](docs/security/runbook.md) · [checklist.md](docs/security/checklist.md).

## Phần cứng

Sơ đồ chân đầy đủ: [pin-contract.md](docs/contracts/pin-contract.md).

| Thiết bị | Chân ESP32 | Trạng thái |
|---|---|---|
| ESP32 WT32-ETH01 (Wi-Fi) | — | Đang dùng |
| Servo SG90 (cửa, 0°–90°) | IO2, nguồn 5V riêng từ LM2596 | Đang dùng |
| Đèn LED / relay 5V | IO4 | Đang dùng |
| PIR HC-SR501 / RCWL-0516 | IO39 | Đang dùng |
| RFID RC522 (SPI, 3V3) | SCK IO14, MOSI IO17, MISO IO35, SS IO32, RST IO33 | Đang dùng |
| Buck LM2596, adapter 12V 2A | Rail 5V cho servo, chung GND | Đang dùng |

## Hiện trạng hoàn thiện (Final Report)

- [x] **Firmware ESP32:** Wi-Fi + MQTTS `:8883` fail-closed (`wt32-eth01-secure`), command dispatcher JSON contract v2.0.0, đèn Relay/LED, cửa Servo SG90 (0°–90°), PIR debounce (`250 ms`), RFID RC522 replay-window guard, Last Will `OFFLINE`, 80/80 Unity native tests PASS.
- [x] **EMQX Broker & Docker:** EMQX 6.2.4 hardened profile, xác thực + ACL theo role, auto-generated Erlang cookie, read-only container + `cap_drop: ALL` + `no-new-privileges`.
- [x] **Python Server & Web Dashboard:** HTTPS `:8443`, Bearer Token auth, SSE `/api/stream`, Rules Engine (`rules.json`), SQLite `EventDatabase` + thống kê năng lượng `/api/stats/energy`, quản lý thẻ RFID `/api/rfid`, security headers & SSRF protection.
- [x] **Mobile App:** Migrate hoàn toàn sang SSE + REST over HTTPS `:8443` (Secure-Only), PIN/Biometric unlock gate, EnergyBanner dữ liệu thật 24h, RFID whitelist trực tiếp từ server, 1-paste Quick Setup, voice command parser, 394/394 Vitest tests PASS, 0 High/Critical `pnpm audit`.
- [x] **Tooling & CI/CD:** `setup-secure-demo.ps1` (auto Wi-Fi IPv4 + `--reuse-ca` + `-SyncEsp32` + `-CopySetup`), `gen-certs.sh`, `fake_esp32.py`, `golden_runner.py`, GitHub Actions (`core-ci.yml`, `mobile-ci.yml`, `repo-ci.yml`).

## Nhóm

| Thành viên | Phụ trách |
|---|---|
| M1 — Trần Sỹ Nguyên | Wi-Fi/MQTT core, giao diện firmware |
| M2 — Lăng Hồng Nguyệt Anh | PIR, RFID, automation |
| M3 — Lương Ngọc Vũ Long | Nguồn, đi dây, actuator, mô hình |
| M4 — Hà Đức Dương | App mobile, điều khiển & UI/UX sự kiện |
| M5 — Nguyễn Vũ Anh Khoa | Broker, tích hợp, bảo mật, QA, báo cáo |
