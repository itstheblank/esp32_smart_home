#include "command_dispatcher.h"
#include "command_parser.h"
#include "mqtt_service.h"
#include "log_service.h"
#include "config.h"
#include <Arduino.h>

void CommandDispatcher::begin(Light *l, Door *d)
{
  light = l;
  door = d;

  MqttService::instance().onCommand(TOPIC_CMD, [](const char *payload, unsigned int len) {
    CommandDispatcher::instance().dispatch(payload, len);
  });
}

void CommandDispatcher::dispatch(const char *payload, unsigned int length)
{
  ParsedCommand cmd;
  CommandParseStatus status = parse_command(payload, length, &cmd);
  if (status != CommandParseStatus::OK)
  {
    logParseFailure(status, cmd);
    return;
  }

  if (cmd.deviceType == DeviceType::LIGHT && light && cmd.id == light->getId())
  {
    if (light->executeAction(cmd.lightAction) && lightCommandCb != nullptr) // Device logs itself on execution
    {
      lightCommandCb(cmd.lightAction);
    }
  }
  else if (cmd.deviceType == DeviceType::DOOR && door && cmd.id == door->getId())
  {
    if (door->executeAction(cmd.doorAction) && doorCommandCb != nullptr) // Device logs itself on execution
    {
      doorCommandCb(cmd.doorAction);
    }
  }
  else
  {
    Serial.printf("=> ERROR: Unknown device or id %u\n", cmd.id);
    LogService::instance().logAction("UNKNOWN", cmd.id, "UNKNOWN_DEVICE", false);
  }
}

// Mirrors the original dispatch() failure logging while emitting ONLY fixed
// contract literals (never interpolating raw untrusted command strings into
// JSON logs or Serial output — closes JSON/ANSI injection).
void CommandDispatcher::logParseFailure(CommandParseStatus status, const ParsedCommand &cmd)
{
  switch (status)
  {
  case CommandParseStatus::ERR_JSON:
    Serial.printf("=> ERROR: Command JSON parse failed: %s\n", cmd.err.c_str());
    LogService::instance().logAction("UNKNOWN", 0, "INVALID_JSON", false);
    break;

  case CommandParseStatus::ERR_PAYLOAD_BOUNDS:
    Serial.printf("=> ERROR: Command payload rejected (%u bytes, limit %u)\n",
                  cmd.payloadLength, (unsigned int)COMMAND_MAX_PAYLOAD_BYTES);
    LogService::instance().logAction("UNKNOWN", 0, "INVALID_JSON", false);
    break;

  case CommandParseStatus::ERR_INVALID_ID:
    Serial.println("=> ERROR: Command invalid or missing 'id'");
    LogService::instance().logAction("UNKNOWN", 0, "INVALID_FIELD", false);
    break;

  case CommandParseStatus::ERR_INVALID_DATA:
    Serial.println("=> ERROR: Command 'data' must be a JSON object");
    LogService::instance().logAction("UNKNOWN", cmd.id, "INVALID_FIELD", false);
    break;

  case CommandParseStatus::ERR_MISSING_FIELD:
    Serial.println("=> ERROR: Command missing 'device' or 'action'");
    LogService::instance().logAction("UNKNOWN", cmd.id, "MISSING_FIELD", false);
    break;

  case CommandParseStatus::ERR_UNKNOWN_DEVICE:
    Serial.printf("=> ERROR: Unknown device or id %u\n", cmd.id);
    LogService::instance().logAction("UNKNOWN", cmd.id, "INVALID_FIELD", false);
    break;

  case CommandParseStatus::ERR_INVALID_ACTION:
    if (cmd.deviceType == DeviceType::LIGHT)
      Serial.println("=> ERROR: Invalid light action");
    else
      Serial.println("=> ERROR: Invalid door action");
    LogService::instance().logAction(cmd.deviceType == DeviceType::LIGHT ? "LIGHT" : "DOOR",
                                     cmd.id, "INVALID_ACTION", false);
    break;

  case CommandParseStatus::OK:
  default:
    break;
  }
}
