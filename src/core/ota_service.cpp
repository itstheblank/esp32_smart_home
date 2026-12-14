#include "ota_service.h"

#ifndef ENABLE_OTA
#define ENABLE_OTA 1
#endif

#if ENABLE_OTA
#include <Arduino.h>
#include <ArduinoOTA.h>

static const char *otaHostname = "esp32-smarthome-core";
static const char *otaPassword = "";
static bool otaInitialized = false;

static void initOta()
{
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
#else
  (void)hostname;
  (void)password;
#endif
}

void ota_loop(bool wifiConnected)
{
#if ENABLE_OTA
  if (!wifiConnected)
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
