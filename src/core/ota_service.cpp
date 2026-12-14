#include "ota_service.h"

#include "security_policy.h"

// Phase 5H (Task H2): OTA is OFF by default. Only the wt32-eth01-ota env opts
// in with -DENABLE_OTA=1 (explicit build-time opt-in).
#ifndef ENABLE_OTA
#define ENABLE_OTA 0
#endif

#if ENABLE_OTA
#include <Arduino.h>
#include <ArduinoOTA.h>

static const char *otaHostname = "esp32-smarthome-core";
static const char *otaPassword = "";
static bool otaInitialized = false;
// Fail-closed gate decided in ota_begin(): stays false unless ENABLE_OTA=1
// AND a non-empty password was provided (security_policy::ota_decision).
static bool otaAllowed = false;

static void initOta()
{
  if (!otaAllowed)
  {
    return;
  }
  if (otaHostname != nullptr && otaHostname[0] != '\0')
  {
    ArduinoOTA.setHostname(otaHostname);
  }
  if (otaPassword != nullptr && otaPassword[0] != '\0')
  {
    ArduinoOTA.setPassword(otaPassword);
  }

  ArduinoOTA
      .onStart([]()
               {
                 const char *type = (ArduinoOTA.getCommand() == U_FLASH) ? "sketch" : "filesystem";
                 Serial.printf("=> OTA start updating %s\n", type);
               })
      .onEnd([]()
             { Serial.println("\n=> OTA update complete, rebooting..."); })
      .onError([](ota_error_t error)
               {
                 Serial.printf("=> OTA error[%u]: ", error);
                 if (error == OTA_AUTH_ERROR)
                   Serial.println("Auth Failed");
                 else if (error == OTA_BEGIN_ERROR)
                   Serial.println("Begin Failed");
                 else if (error == OTA_CONNECT_ERROR)
                   Serial.println("Connect Failed");
                 else if (error == OTA_RECEIVE_ERROR)
                   Serial.println("Receive Failed");
                 else if (error == OTA_END_ERROR)
                   Serial.println("End Failed");
               });

  ArduinoOTA.begin();
  otaInitialized = true;
  Serial.printf("=> OTA ready (%s.local)\n", otaHostname != nullptr ? otaHostname : "esp32");
}
#endif

void ota_begin(const char *hostname, const char *password)
{
#if ENABLE_OTA
  otaHostname = hostname;
  otaPassword = password;

  // Task H2, fail closed: OTA enabled at build time without a password never
  // brings ArduinoOTA up. The OTA_AUTH_ERROR handler in initOta() remains as
  // the second line of defense for wrong passwords.
  otaAllowed = security_policy::ota_decision(true, password) == security_policy::OtaDecision::OTA_ALLOWED;
  if (!otaAllowed)
  {
    Serial.println("=> ERROR: OTA fail-closed: ENABLE_OTA=1 requires a non-empty "
                   "LOCAL_OTA_PASSWORD in src/config.local.h. ArduinoOTA disabled.");
  }
#else
  (void)hostname;
  (void)password;
#endif
}

void ota_loop(bool wifiConnected)
{
#if ENABLE_OTA
  if (!wifiConnected || !otaAllowed)
  {
    return;
  }
  if (!otaInitialized)
  {
    initOta();
  }
  ArduinoOTA.handle();
#else
  (void)wifiConnected;
#endif
}
