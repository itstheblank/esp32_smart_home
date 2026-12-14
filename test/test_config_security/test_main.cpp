// Unity unit tests for the pure security policy (src/core/security_policy.h):
// MQTT TLS configuration invariants (Task H1) and the OTA lockdown decision
// (Task H2). Run with: pio test -e native -f test_config_security
#include <unity.h>

#include "core/security_policy.h"

void setUp() {}
void tearDown() {}

// ---------------------------------------------------------------------------
// MQTT TLS defaults (Task H1)
// ---------------------------------------------------------------------------

void test_mqtt_tls_default_ports()
{
  TEST_ASSERT_EQUAL_INT(8883, security_policy::MQTT_TLS_DEFAULT_PORT);
  TEST_ASSERT_EQUAL_INT(1883, security_policy::MQTT_PLAINTEXT_DEFAULT_PORT);
}

// ---------------------------------------------------------------------------
// mqtt_tls_config_valid — fail-closed invariants when SMARTHOME_MQTT_TLS=1
// ---------------------------------------------------------------------------

void test_mqtt_tls_config_valid_accepts_secure_config()
{
  TEST_ASSERT_TRUE(security_policy::mqtt_tls_config_valid(8883, "esp32", "broker-secret",
                                                          "-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----\n"));
}

void test_mqtt_tls_config_valid_requires_username()
{
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(8883, "", "broker-secret", "-----BEGIN CERTIFICATE-----\n"));
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(8883, nullptr, "broker-secret", "-----BEGIN CERTIFICATE-----\n"));
}

void test_mqtt_tls_config_valid_requires_password()
{
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(8883, "esp32", "", "-----BEGIN CERTIFICATE-----\n"));
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(8883, "esp32", nullptr, "-----BEGIN CERTIFICATE-----\n"));
}

void test_mqtt_tls_config_valid_requires_ca_cert()
{
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(8883, "esp32", "broker-secret", ""));
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(8883, "esp32", "broker-secret", nullptr));
}

void test_mqtt_tls_config_valid_rejects_invalid_ports()
{
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(0, "esp32", "broker-secret", "-----BEGIN CERTIFICATE-----\n"));
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(-1, "esp32", "broker-secret", "-----BEGIN CERTIFICATE-----\n"));
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(65536, "esp32", "broker-secret", "-----BEGIN CERTIFICATE-----\n"));
  TEST_ASSERT_FALSE(security_policy::mqtt_tls_config_valid(99999, "esp32", "broker-secret", "-----BEGIN CERTIFICATE-----\n"));
}

void test_mqtt_tls_config_valid_accepts_any_valid_port()
{
  // Port validity is a range check: the secure default is 8883 but a broker
  // running TLS on 1..65535 (e.g. legacy 1883 in a bench setup) is valid.
  TEST_ASSERT_TRUE(security_policy::mqtt_tls_config_valid(1, "esp32", "broker-secret", "CA"));
  TEST_ASSERT_TRUE(security_policy::mqtt_tls_config_valid(65535, "esp32", "broker-secret", "CA"));
  TEST_ASSERT_TRUE(security_policy::mqtt_tls_config_valid(1883, "esp32", "broker-secret", "CA"));
}

// ---------------------------------------------------------------------------
// tls_clock_synced — SNTP gate before the TLS handshake (Phase 5H review)
// ---------------------------------------------------------------------------

void test_tls_clock_min_epoch_threshold()
{
  // 1700000000 == 2023-11-14T22:13:20Z: after any CA/notBefore in use and far
  // from the 1970 epoch a cold RTC (no battery) boots with.
  TEST_ASSERT_EQUAL_INT64(1700000000, security_policy::TLS_CLOCK_MIN_EPOCH);
}

void test_tls_clock_synced_rejects_epoch_and_stale_clocks()
{
  TEST_ASSERT_FALSE(security_policy::tls_clock_synced(0));        // cold boot, no RTC
  TEST_ASSERT_FALSE(security_policy::tls_clock_synced(1));
  TEST_ASSERT_FALSE(security_policy::tls_clock_synced(86400));    // 1970-01-02
  TEST_ASSERT_FALSE(security_policy::tls_clock_synced(1699999999)); // one second early
}

void test_tls_clock_synced_accepts_post_threshold_clocks()
{
  TEST_ASSERT_TRUE(security_policy::tls_clock_synced(1700000000)); // exact boundary
  TEST_ASSERT_TRUE(security_policy::tls_clock_synced(1700000001));
  TEST_ASSERT_TRUE(security_policy::tls_clock_synced(1735689600)); // 2025-01-01
}

// ---------------------------------------------------------------------------
// OTA lockdown (Task H2) — off by default, mandatory password when enabled
// ---------------------------------------------------------------------------

void test_ota_default_is_disabled()
{
  // ENABLE_OTA must default to 0 in ota_service.cpp; the policy header keeps
  // the off-by-default invariant host-testable.
  TEST_ASSERT_FALSE(security_policy::OTA_DEFAULT_ENABLED);
}

void test_ota_decision_disabled_when_not_enabled()
{
  TEST_ASSERT_EQUAL(static_cast<int>(security_policy::OtaDecision::OTA_DISABLED),
                    static_cast<int>(security_policy::ota_decision(false, "")));
  TEST_ASSERT_EQUAL(static_cast<int>(security_policy::OtaDecision::OTA_DISABLED),
                    static_cast<int>(security_policy::ota_decision(false, nullptr)));
  TEST_ASSERT_EQUAL(static_cast<int>(security_policy::OtaDecision::OTA_DISABLED),
                    static_cast<int>(security_policy::ota_decision(false, "secret")));
}

void test_ota_decision_enabled_without_password_denied()
{
  TEST_ASSERT_EQUAL(static_cast<int>(security_policy::OtaDecision::OTA_DENIED_NO_PASSWORD),
                    static_cast<int>(security_policy::ota_decision(true, "")));
  TEST_ASSERT_EQUAL(static_cast<int>(security_policy::OtaDecision::OTA_DENIED_NO_PASSWORD),
                    static_cast<int>(security_policy::ota_decision(true, nullptr)));
}

void test_ota_decision_enabled_with_password_allowed()
{
  TEST_ASSERT_EQUAL(static_cast<int>(security_policy::OtaDecision::OTA_ALLOWED),
                    static_cast<int>(security_policy::ota_decision(true, "bench-ota-pass")));
}

int main()
{
  UNITY_BEGIN();

  RUN_TEST(test_mqtt_tls_default_ports);
  RUN_TEST(test_mqtt_tls_config_valid_accepts_secure_config);
  RUN_TEST(test_mqtt_tls_config_valid_requires_username);
  RUN_TEST(test_mqtt_tls_config_valid_requires_password);
  RUN_TEST(test_mqtt_tls_config_valid_requires_ca_cert);
  RUN_TEST(test_mqtt_tls_config_valid_rejects_invalid_ports);
  RUN_TEST(test_mqtt_tls_config_valid_accepts_any_valid_port);

  RUN_TEST(test_tls_clock_min_epoch_threshold);
  RUN_TEST(test_tls_clock_synced_rejects_epoch_and_stale_clocks);
  RUN_TEST(test_tls_clock_synced_accepts_post_threshold_clocks);

  RUN_TEST(test_ota_default_is_disabled);
  RUN_TEST(test_ota_decision_disabled_when_not_enabled);
  RUN_TEST(test_ota_decision_enabled_without_password_denied);
  RUN_TEST(test_ota_decision_enabled_with_password_allowed);

  return UNITY_END();
}
