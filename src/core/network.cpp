#include "network.h"
#include "security_policy.h"
#include <WiFi.h>
#include <time.h>

static const char *wifiSsid = nullptr;
static const char *wifiPassword = nullptr;
static bool wifiConnected = false;
static unsigned long lastWifiAttempt = 0;

// Medium (Phase 5H review): with SMARTHOME_MQTT_TLS=1 the TLS handshake needs
// a valid wall clock for the certificate validity-window check, so the SNTP
// client is started as early as possible. It is non-blocking and retries
// silently until any network interface is up (UTC, no DST — the clock is only
// used for certificate validation). Plain builds start no SNTP traffic.
static void network_begin_sntp()
{
#if SMARTHOME_MQTT_TLS
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
#endif
}

// Handle WiFi events (M1-03)
static void WiFiEvent(WiFiEvent_t event)
{
  switch (event)
  {
  case ARDUINO_EVENT_WIFI_STA_START:
    Serial.println("=> WiFi module has started!");
    break;
  case ARDUINO_EVENT_WIFI_STA_CONNECTED:
    Serial.println("=> WiFi connected!");
    break;
  case ARDUINO_EVENT_WIFI_STA_GOT_IP:
    Serial.print("=> Got IP: ");
    Serial.println(WiFi.localIP());
    wifiConnected = true;
    break;
  case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
    Serial.println("=> WiFi disconnected!");
    wifiConnected = false;
    break;
  default:
    break;
  }
}

void network_begin(const char *ssid, const char *password)
{
  wifiSsid = ssid;
  wifiPassword = password;

  WiFi.onEvent(WiFiEvent);
  WiFi.mode(WIFI_STA);
  WiFi.begin(wifiSsid, wifiPassword);
  network_begin_sntp();
}

void network_loop()
{
  // Automatically reconnect WiFi if disconnected
  if (!wifiConnected && millis() - lastWifiAttempt > 5000)
  {
    Serial.println("Attempting WiFi connection...");
    WiFi.disconnect();
    WiFi.begin(wifiSsid, wifiPassword);
    lastWifiAttempt = millis();
  }
}

bool network_connected()
{
  return wifiConnected;
}

bool network_time_synced()
{
  return security_policy::tls_clock_synced(time(nullptr));
}
