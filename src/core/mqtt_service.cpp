#include "mqtt_service.h"
#include "network.h"
#include "security_policy.h"
#include <string.h>
#include <time.h>

static const unsigned long RECONNECT_INTERVAL_MS = 5000;
static const int MQTT_KEEP_ALIVE_S = 30;      // Clean session, Keep Alive 30s
static const int MQTT_LWT_QOS = 0;            // LWT: QoS 0, Retain false, JSON LWT_OFFLINE
static const int PAYLOAD_BUFFER_SIZE = 160;

static const char *LWT_OFFLINE = "{\"device\":\"SYSTEM\",\"id\":0,\"action\":\"OFFLINE\",\"success\":true,\"data\":{}}";
static const char *LWT_ONLINE = "{\"device\":\"SYSTEM\",\"id\":0,\"action\":\"ONLINE\",\"success\":true,\"data\":{}}";

// Wire a fresh broker session: publish online state and (re)subscribe to
// command topics. When optional MQTT credentials are configured (Task 4) the
// authenticated PubSubClient overload is used; otherwise the anonymous
// session stays exactly as before. The password is never printed to Serial.
static void connectOnce(PubSubClient &client, const char *clientId, const char *lwtTopic,
                        const char *mqttUser, const char *mqttPass,
                        const char *const *commandTopics, int commandCount)
{
  Serial.print("Attempting MQTT connection...");
  bool connected;
  if (mqttUser && mqttUser[0] != '\0')
  {
    connected = client.connect(clientId, mqttUser, mqttPass ? mqttPass : "",
                               lwtTopic, MQTT_LWT_QOS, false, LWT_OFFLINE);
  }
  else
  {
    connected = client.connect(clientId, lwtTopic, MQTT_LWT_QOS, false, LWT_OFFLINE);
  }
  if (connected)
  {
    Serial.println("connected");

    // Publish online state (non-retained)
    client.publish(lwtTopic, LWT_ONLINE, false);

    // Subscribe to command topics (M1-05)
    for (int i = 0; i < commandCount; i++)
    {
      client.subscribe(commandTopics[i]);
    }
  }
  else
  {
    Serial.print("failed, rc=");
    Serial.print(client.state());
    Serial.println(" try again in 5 seconds");
#if SMARTHOME_MQTT_TLS
    Serial.printf("=> MQTTS diag: epoch=%ld\n", static_cast<long>(time(nullptr)));
#endif
  }
}

// MQTT callback (Task M1-05 & M1-06): buffer, validate bounds, and dispatch.
static void dispatchMessage(const char *const *commandTopics, CommandHandler *commandHandlers,
                            int commandCount, char *topic, byte *payload, unsigned int length)
{
  if (topic == nullptr)
  {
    return;
  }

  static char buffer[PAYLOAD_BUFFER_SIZE + 1];
  const bool oversized = length > PAYLOAD_BUFFER_SIZE || (payload == nullptr && length > 0);
  if (!oversized && length > 0)
  {
    memcpy(buffer, payload, length);
  }
  buffer[oversized ? 0 : length] = '\0';

  for (int i = 0; i < commandCount; i++)
  {
    if (commandTopics[i] != nullptr && strcmp(topic, commandTopics[i]) == 0)
    {
      // Pass real `length` with nullptr on oversized payloads so parse_command()
      // returns ERR_PAYLOAD_BOUNDS instead of executing silently truncated JSON.
      commandHandlers[i](oversized ? nullptr : buffer, length);
      break;
    }
  }
}

void MqttService::begin(const char *broker, int port, const char *id, const char *lwt,
                        const char *username, const char *password)
{
  clientId = id;
  lwtTopic = lwt;
  mqttUser = username;
  mqttPass = password;
  commandCount = 0;
  lastAttempt = 0;

#if SMARTHOME_MQTT_TLS
  static const char *BROKER_TLS_HOSTNAME = "broker.smart-home.local";
  // Task H1, fail closed: with TLS on, refuse to ever connect unless the
  // port is valid and broker credentials plus a CA certificate are present.
  // The security/error log stays local (Serial only, no secrets printed).
  tlsReady = security_policy::mqtt_tls_config_valid(port, username, password, SMARTHOME_CA_PEM);
  if (!tlsReady)
  {
    Serial.println("=> ERROR: MQTTS fail-closed: SMARTHOME_MQTT_TLS requires a valid port, "
                   "non-empty MQTT username/password and a non-empty SMARTHOME_CA_PEM. "
                   "MQTT connection disabled.");
  }
  else
  {
    wifiClient.setCACert(SMARTHOME_CA_PEM);
    wifiClient.setVerifyConfig(BROKER_TLS_HOSTNAME, SMARTHOME_CA_PEM);
  }
#else
  tlsReady = true;
#endif

  client.setClient(wifiClient);
  client.setServer(broker, port);
  client.setKeepAlive(MQTT_KEEP_ALIVE_S);
  client.setBufferSize(256);
  client.setCallback([this](char *topic, byte *payload, unsigned int length) {
    dispatchMessage(commandTopics, commandHandlers, commandCount, topic, payload, length);
  });
}

void MqttService::onCommand(const char *topic, CommandHandler handler)
{
  if (commandCount < MAX_COMMANDS)
  {
    commandTopics[commandCount] = topic;
    commandHandlers[commandCount] = handler;
    commandCount++;
    if (client.connected())
    {
      client.subscribe(topic);
      Serial.printf("=> Subscribed to command topic: %s\n", topic);
    }
  }
}

bool MqttService::connected()
{
  return client.connected();
}

bool MqttService::publishState(const char *topic, const char *payload)
{
  return client.publish(topic, payload, true);
}

bool MqttService::publishEvent(const char *topic, const char *payload)
{
  return client.publish(topic, payload, false);
}

// Maintain and reconnect MQTT (M1-04)
void MqttService::loop()
{
  if (!network_connected())
    return;

#if SMARTHOME_MQTT_TLS
  if (!tlsReady)
    return; // fail closed: no connection attempts while the TLS policy fails

  // Medium (Phase 5H review): WiFiClientSecure checks the broker certificate
  // validity window against the wall clock, so never start a TLS handshake
  // before SNTP has synced (time(nullptr) stays near epoch 0 until then).
  // The wait is non-blocking: this branch returns immediately and is
  // re-evaluated every cycle, so the handshake starts as soon as the clock is
  // valid while sensors/automation keep running.
  if (!client.connected() && !network_time_synced())
  {
    static unsigned long lastClockLogMs = 0;
    if (millis() - lastClockLogMs > RECONNECT_INTERVAL_MS)
    {
      Serial.println("=> MQTTS: SNTP time not synced yet, deferring TLS handshake");
      lastClockLogMs = millis();
    }
    return;
  }
#endif

  if (client.connected())
  {
    client.loop();
  }
  else if (millis() - lastAttempt > RECONNECT_INTERVAL_MS)
  {
    lastAttempt = millis();
    connectOnce(client, clientId, lwtTopic, mqttUser, mqttPass, commandTopics, commandCount);
  }
}
