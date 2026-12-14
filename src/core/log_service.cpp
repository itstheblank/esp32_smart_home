#include "log_service.h"
#include "mqtt_service.h"
#include "config.h"
#include "devices/sensors/rfid_reader_events.h"
#include <Arduino.h>
#include <stdio.h>

static const size_t MAX_LOG_PAYLOAD = 192;

bool LogService::logAction(const char *device, uint8_t id, const char *action, bool success, const char *dataJson)
{
  if (!MqttService::instance().connected())
    return false;

  char payload[MAX_LOG_PAYLOAD];
  int n = snprintf(payload, sizeof(payload),
                   "{\"device\":\"%s\",\"id\":%u,\"action\":\"%s\",\"success\":%s,\"data\":%s}",
                   device ? device : "UNKNOWN",
                   id,
                   action ? action : "",
                   success ? "true" : "false",
                   (dataJson && dataJson[0] != '\0') ? dataJson : "{}");

  if (n < 0 || (size_t)n >= sizeof(payload))
  {
    Serial.println("=> ERROR: Log payload exceeded buffer size, dropped!");
    return false;
  }

  Serial.printf("=> Published [smarthome/logs]: %s\n", payload);
  return MqttService::instance().publishEvent(TOPIC_LOGS, payload);
}

bool LogService::logRfid(uint8_t id, const uint8_t *tagId, uint8_t tagLen, bool success, const char *reason)
{
  char hex[17] = {0};
  // A null tagId must never pair a non-zero tagLen with an empty hex string.
  uint8_t len = (tagId != nullptr && tagLen > 0) ? (tagLen < 8 ? tagLen : 8) : 0;
  if (len > 0)
    rfid_format_uid_hex(tagId, len, hex, sizeof(hex));

  char dataJson[96];
  // reason is a compile-time literal ("REPLAY_WINDOW"), never user input.
  int n = snprintf(dataJson, sizeof(dataJson),
                   "{\"tagId\":\"%s\",\"tagLen\":%u,\"result\":\"%s\"%s%s%s}",
                   hex, len, success ? "GRANTED" : "DENIED",
                   reason ? ",\"reason\":\"" : "",
                   reason ? reason : "",
                   reason ? "\"" : "");
  if (n < 0 || (size_t)n >= sizeof(dataJson))
  {
    Serial.println("=> ERROR: RFID dataJson exceeded buffer size, dropped!");
    return false;
  }
  return logAction("RFID_READER", id, "RFID_TAG_DETECTED", success, dataJson);
}

bool LogService::logSystem(const char *action, bool success)
{
  return logAction("SYSTEM", 0, action, success, "{}");
}
