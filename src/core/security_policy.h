#ifndef SECURITY_POLICY_H
#define SECURITY_POLICY_H

#include <stddef.h>
#include <stdint.h>
#include <time.h>

// Canonical SMARTHOME_MQTT_TLS default (Phase 5H review nit #7): every TU
// that branches on the transport flag includes this header — config.cpp
// (MQTT port default), mqtt_service.h (WiFiClientSecure vs WiFiClient) and
// network.cpp (SNTP startup) — so the transport and the port default cannot
// diverge. Only platformio.ini overrides it (-DSMARTHOME_MQTT_TLS=1 in the
// wt32-eth01-secure env).
#ifndef SMARTHOME_MQTT_TLS
#define SMARTHOME_MQTT_TLS 0
#endif

// Pure, host-testable security policy for Phase 5H (no Arduino.h).
//
// MQTT TLS (Task H1): with SMARTHOME_MQTT_TLS=1 the device must refuse to
// connect unless the broker port is valid, broker credentials are configured
// and a CA certificate is present (fail closed).
//
// OTA (Task H2): ArduinoOTA only runs when explicitly enabled at build time
// AND a non-empty password is configured; otherwise it stays off or denies.

namespace security_policy
{
const int MQTT_TLS_DEFAULT_PORT = 8883;
const int MQTT_PLAINTEXT_DEFAULT_PORT = 1883;

// Off-by-default OTA (Task H2): mirrors the ENABLE_OTA default in
// ota_service.cpp. Only the wt32-eth01-ota env opts in via -DENABLE_OTA=1.
const bool OTA_DEFAULT_ENABLED = false;

inline bool non_empty(const char *s)
{
  return s != nullptr && s[0] != '\0';
}

inline bool mqtt_port_valid(int port)
{
  return port > 0 && port <= 65535;
}

inline bool mqtt_credentials_present(const char *username, const char *password)
{
  return non_empty(username) && non_empty(password);
}

inline bool ca_cert_present(const char *caPem)
{
  return non_empty(caPem);
}

// Fail-closed gate evaluated before any MQTT connection attempt while TLS is
// enabled. Returns false when any requirement is missing.
inline bool mqtt_tls_config_valid(int port, const char *username, const char *password, const char *caPem)
{
  return mqtt_port_valid(port) && mqtt_credentials_present(username, password) && ca_cert_present(caPem);
}

// TLS clock gate (Phase 5H review, Medium #1): with SMARTHOME_MQTT_TLS=1,
// WiFiClientSecure validates the broker certificate's notBefore/notAfter
// window against the wall clock. Until SNTP has synced, time(nullptr) stays
// near the 1970 epoch and every handshake would fail — callers (network.cpp /
// MqttService::loop()) defer the handshake non-blocking until this is true.
// 1700000000 == 2023-11-14T22:13:20Z, safely after any CA in use and far from
// the epoch a cold RTC boots with.
const time_t TLS_CLOCK_MIN_EPOCH = 1700000000;

inline bool tls_clock_synced(time_t now)
{
  return now >= TLS_CLOCK_MIN_EPOCH;
}

enum class OtaDecision : uint8_t
{
  OTA_DISABLED,            // ENABLE_OTA=0 (default): ArduinoOTA is never started
  OTA_DENIED_NO_PASSWORD,  // enabled at build time but LOCAL_OTA_PASSWORD is empty
  OTA_ALLOWED              // explicitly enabled and password-protected
};

inline OtaDecision ota_decision(bool enabled, const char *password)
{
  if (!enabled)
    return OtaDecision::OTA_DISABLED;
  if (!non_empty(password))
    return OtaDecision::OTA_DENIED_NO_PASSWORD;
  return OtaDecision::OTA_ALLOWED;
}
} // namespace security_policy

#endif // SECURITY_POLICY_H
