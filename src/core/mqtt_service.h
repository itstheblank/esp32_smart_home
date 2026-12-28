#ifndef MQTT_SERVICE_H
#define MQTT_SERVICE_H

#include <Arduino.h>
#include <PubSubClient.h>

#include "security_policy.h" // canonical SMARTHOME_MQTT_TLS default (review nit #7)

// Phase 5H (Task H1): SMARTHOME_MQTT_TLS=1 (env wt32-eth01-secure) switches
// the transport to WiFiClientSecure validated against SMARTHOME_CA_PEM; the
// legacy env keeps the plain WiFiClient. The flag default lives in
// security_policy.h so it cannot diverge from config.cpp's port default.

#if SMARTHOME_MQTT_TLS
#include <WiFiClientSecure.h>
#include "tls_cert.h"

// Mbed TLS 2.28.7 (Arduino-ESP32 2.0.x) does not match literal IPv4 strings
// against iPAddress SANs during X.509 verification. When the broker address is
// a literal IP, keep TCP aimed at that IP while strictly verifying the CA chain
// and DNS SAN/CN against the broker certificate's canonical hostname.
class BrokerTlsClient : public WiFiClientSecure
{
public:
  using WiFiClientSecure::connect;

  void setVerifyConfig(const char *verifyHost, const char *caPem)
  {
    _verifyHost = verifyHost;
    _caPem = caPem;
  }

  int connect(const char *host, uint16_t port) override
  {
    IPAddress ip;
    if (host != nullptr && ip.fromString(host) && _verifyHost != nullptr && _caPem != nullptr)
    {
      return WiFiClientSecure::connect(ip, port, _verifyHost, _caPem, nullptr, nullptr);
    }
    return WiFiClientSecure::connect(host, port);
  }

private:
  const char *_verifyHost = nullptr;
  const char *_caPem = nullptr;
};
#else
#include <WiFiClient.h>
#endif

typedef void (*CommandHandler)(const char *payload, unsigned int length);

class MqttService
{
public:
  static MqttService &instance()
  {
    static MqttService s_instance;
    return s_instance;
  }

  MqttService(const MqttService &) = delete;
  MqttService &operator=(const MqttService &) = delete;

  // Task 4: `username`/`password` are optional (default nullptr) so existing
  // 4-argument callers stay compatible; empty/absent credentials connect
  // anonymously exactly as before. With SMARTHOME_MQTT_TLS=1 they are
  // mandatory: begin() fails closed and never connects when they or the CA
  // certificate are missing (security_policy::mqtt_tls_config_valid).
  void begin(const char *broker, int port, const char *clientId, const char *lwtTopic,
             const char *username = nullptr, const char *password = nullptr);
  void loop();
  bool connected();
  void onCommand(const char *topic, CommandHandler handler);
  bool publishState(const char *topic, const char *payload);
  bool publishEvent(const char *topic, const char *payload);

private:
  MqttService() = default;

  static const int MAX_COMMANDS = 8;

#if SMARTHOME_MQTT_TLS
  BrokerTlsClient wifiClient;
#else
  WiFiClient wifiClient;
#endif
  PubSubClient client;
  const char *clientId = nullptr;
  const char *lwtTopic = nullptr;
  const char *mqttUser = nullptr;   // Task 4: optional broker credentials
  const char *mqttPass = nullptr;   // (never printed to Serial)
  const char *commandTopics[MAX_COMMANDS] = {nullptr};
  CommandHandler commandHandlers[MAX_COMMANDS] = {nullptr};
  int commandCount = 0;
  unsigned long lastAttempt = 0;
  // Phase 5H: fail-closed default until begin() validates TLS or non-TLS mode.
  bool tlsReady = false;
};

#endif // MQTT_SERVICE_H
