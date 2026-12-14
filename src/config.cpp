#include "config.h"
#include "core/security_policy.h" // canonical SMARTHOME_MQTT_TLS default (review nit #7)

#if __has_include("config.local.h")
#include "config.local.h"
#endif

#ifndef LOCAL_WIFI_SSID
#define LOCAL_WIFI_SSID "YOUR_WIFI_SSID"
#endif

#ifndef LOCAL_WIFI_PASSWORD
#define LOCAL_WIFI_PASSWORD "YOUR_WIFI_PASSWORD"
#endif

#ifndef LOCAL_MQTT_BROKER
#define LOCAL_MQTT_BROKER "192.168.137.1"
#endif

#ifndef LOCAL_OTA_HOSTNAME
#define LOCAL_OTA_HOSTNAME "esp32-smarthome-core"
#endif

#ifndef LOCAL_OTA_PASSWORD
#define LOCAL_OTA_PASSWORD ""
#endif

#ifndef LOCAL_MQTT_USERNAME
#define LOCAL_MQTT_USERNAME ""
#endif

#ifndef LOCAL_MQTT_PASSWORD
#define LOCAL_MQTT_PASSWORD ""
#endif

// Phase 5H (Task H1): TLS builds default to the secure MQTT port 8883; the
// legacy classroom env keeps 1883. Override with LOCAL_MQTT_PORT in
// src/config.local.h if the broker listens on a non-standard TLS port.
#ifndef LOCAL_MQTT_PORT
#if SMARTHOME_MQTT_TLS
#define LOCAL_MQTT_PORT 8883
#else
#define LOCAL_MQTT_PORT 1883
#endif
#endif

// ==========================================
// NETWORK (WiFi)
// ==========================================
// Override locally in src/config.local.h (gitignored; see src/config.local.h.example).
const char *WIFI_SSID = LOCAL_WIFI_SSID;
const char *WIFI_PASSWORD = LOCAL_WIFI_PASSWORD;

// ==========================================
// OTA (Wi-Fi Firmware Update)
// ==========================================
const char *OTA_HOSTNAME = LOCAL_OTA_HOSTNAME;
const char *OTA_PASSWORD = LOCAL_OTA_PASSWORD;

// ==========================================
// MQTT BROKER
// ==========================================
const char *MQTT_BROKER = LOCAL_MQTT_BROKER;
const int MQTT_PORT = LOCAL_MQTT_PORT;
const char *MQTT_CLIENT_ID = "ESP32_SmartHome_Core";

// ==========================================
// MQTT AUTHENTICATION (optional, Task 4)
// Empty by default -> MqttService connects anonymously, matching the legacy
// (unauthenticated) EMQX profile. Set LOCAL_MQTT_USERNAME/LOCAL_MQTT_PASSWORD
// in src/config.local.h when the broker runs with EMQX_AUTH_ENABLED=true.
// ==========================================
const char *MQTT_USERNAME = LOCAL_MQTT_USERNAME;
const char *MQTT_PASSWORD = LOCAL_MQTT_PASSWORD;

// ==========================================
// MQTT TOPICS — COMMANDS (App -> ESP32)
// ==========================================
const char *TOPIC_CMD = "smarthome/cmd";

// ==========================================
// MQTT TOPICS — LOGS (ESP32 -> App, non-retained)
// ==========================================
const char *TOPIC_LOGS = "smarthome/logs";

// ==========================================
// MQTT TOPICS — LEGACY STATE / EVENTS (Deprecated)
// ==========================================
const char *TOPIC_STATE_LIGHT = "smarthome/state/light";
const char *TOPIC_STATE_DOOR = "smarthome/state/door";
const char *TOPIC_STATE_MOTION = "smarthome/state/motion";
const char *TOPIC_STATE_ONLINE = "smarthome/state/online";
const char *TOPIC_EVENT_ACCESS = "smarthome/event/access";

// ==========================================
// HARDWARE PINS
// ==========================================
const uint8_t SERVO_PIN = 2;  // Servo SG90 (door)
const uint8_t LIGHT_PIN = 4;  // Module LED IO4, relay backup IO5
const uint8_t PIR_PIN = 39;   // Input-only GPIO, suitable for PIR output
const uint8_t RFID_SS_PIN = 32;
const uint8_t RFID_RST_PIN = 33;
const uint8_t RFID_SCK_PIN = 14;
const uint8_t RFID_MISO_PIN = 35;
const uint8_t RFID_MOSI_PIN = 17;

// ==========================================
// AUTOMATION TIMING
// ==========================================
const unsigned long PIR_STABLE_MS = 250;
const unsigned long MOTION_NO_MOTION_TIMEOUT_MS = 10000;

// ==========================================
// RFID ACCESS CONTROL
// ==========================================
// Add each authorized card UID here or define LOCAL_RFID_ALLOWED_UID in src/config.local.h.
const char *const RFID_ALLOWED_UIDS[] = {
#ifdef LOCAL_RFID_ALLOWED_UID
    LOCAL_RFID_ALLOWED_UID,
#else
    "C44E0307",
#endif
};
const size_t RFID_ALLOWED_UID_COUNT = sizeof(RFID_ALLOWED_UIDS) / sizeof(RFID_ALLOWED_UIDS[0]);
