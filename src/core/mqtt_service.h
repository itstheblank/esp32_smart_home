#ifndef MQTT_SERVICE_H
#define MQTT_SERVICE_H

#include <Arduino.h>
#include <WiFiClient.h>
#include <PubSubClient.h>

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
  // anonymously exactly as before.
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

  WiFiClient wifiClient;
  PubSubClient client;
  const char *clientId = nullptr;
  const char *lwtTopic = nullptr;
  const char *mqttUser = nullptr;   // Task 4: optional broker credentials
  const char *mqttPass = nullptr;   // (never printed to Serial)
  const char *commandTopics[MAX_COMMANDS] = {nullptr};
  CommandHandler commandHandlers[MAX_COMMANDS] = {nullptr};
  int commandCount = 0;
  unsigned long lastAttempt = 0;
};

#endif // MQTT_SERVICE_H
