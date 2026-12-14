# ESP32 OTA — Lockdown & Risk Notes (Phase 5H, Task H2)

Status: shipped in Phase 5H · Firmware: `src/core/ota_service.cpp`, `src/core/security_policy.h` · Env: `platformio.ini`

## Why OTA is dangerous by default

ArduinoOTA exposes a network-reachable firmware upload endpoint on the device:

1. **Plaintext protocol.** The ArduinoOTA protocol transmits the firmware image
   and its password challenge in cleartext over UDP/TCP. An attacker on the same
   LAN can sniff credentials and capture/replay the full image.
2. **No signature verification.** ArduinoOTA never verifies who *built* the
   image — only that the uploader knows the password. A stolen password is
   equivalent to permanent firmware control.
3. **Wide attack surface.** Any device on the network (not just the operator)
   can probe the OTA port; failed auth is the only protection.

## Lockdown shipped in Phase 5H

| Control | Where | Behavior |
| --- | --- | --- |
| **Off by default** | `ota_service.cpp`: `#ifndef ENABLE_OTA` → `0` | `ota_begin()`/`ota_loop()` are no-ops unless a build flag opts in. |
| **Explicit opt-in env** | `[env:wt32-eth01-ota]`: `-DENABLE_OTA=1` | The only env that compiles OTA code in. |
| **Mandatory password (fail closed)** | `security_policy::ota_decision` + `ota_begin()` | With `ENABLE_OTA=1` but empty `LOCAL_OTA_PASSWORD`, the device logs `OTA fail-closed ... ArduinoOTA disabled` and never calls `ArduinoOTA.begin()`. |
| **Auth error handler** | `initOta()` `OTA_AUTH_ERROR` branch | Wrong-password upload attempts are rejected and logged at runtime. |

### Operator quickstart (bench only)

1. In the gitignored `src/config.local.h`:
   ```c
   #define LOCAL_OTA_HOSTNAME "esp32-smarthome-core"
   #define LOCAL_OTA_PASSWORD "change-me-long-random"
   ```
2. Build/flash once over USB: `pio run -e wt32-eth01-ota -t upload`.
3. Later wireless uploads: `pio run -e wt32-eth01-ota -t upload --upload-flags="--auth=change-me-long-random"`.

Never flash the `-ota` env to devices deployed outside the lab bench.

## Phase 6 candidate — signed OTA (not implemented here)

Replace ArduinoOTA with a signed, TLS-protected pipeline:

- **Transport:** `esp_https_ota` (mbedTLS) fetching the image over HTTPS from
  the local server, pinned to the same CA distributed as `certs/ca.crt`.
- **Manifest verification:** a JSON manifest (version, SHA-256 of the image,
  Ed25519/ECDSA signature) fetched before the image; device refuses to apply
  on version rollback or digest/signature mismatch.
- **Image signing:** `espsecure.py sign_data` with the app signing key held
  off-device; secure boot v2 as the hardware root of trust where available.
- **Hardware notes:** the `esp32dev` board already uses a 2-partition OTA
  layout (`ota_0`/`ota_1` + `otadata`), so `esp_https_ota` can run with
  rollback (`CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`) and self-validation:
  the new app confirms itself only after the device passes its self-test,
  otherwise the bootloader reverts to the previous slot.
