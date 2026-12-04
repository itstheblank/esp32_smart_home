#ifndef COMMAND_PARSER_H
#define COMMAND_PARSER_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include <ArduinoJson.h>

#include "devices/actuators/door_actions.h"
#include "devices/actuators/light_actions.h"
#include "devices/device_types.h"

// Pure JSON command parsing/validation for smarthome/cmd (MQTT contract v2.0.0).
// Host-testable: no Arduino.h, only standard C/C++ headers + ArduinoJson +
// the pure device action/typing headers.

// Maximum accepted command payload size in bytes. Payloads that are nullptr,
// empty, or longer than this are rejected before JSON parsing. Keep in sync
// with PAYLOAD_BUFFER_SIZE in core/mqtt_service.cpp.
static const uint16_t COMMAND_MAX_PAYLOAD_BYTES = 192;

enum class CommandParseStatus : uint8_t
{
  OK = 0,
  ERR_PAYLOAD_BOUNDS, // nullptr, empty, or length > COMMAND_MAX_PAYLOAD_BYTES
  ERR_JSON,           // malformed JSON document
  ERR_INVALID_ID,     // 'id' missing / non-integer / outside [0, 255]
  ERR_INVALID_DATA,   // 'data' present but neither null nor a JSON object
  ERR_MISSING_FIELD,  // 'device' or 'action' missing / null / non-string
  ERR_UNKNOWN_DEVICE, // device type not recognized
  ERR_INVALID_ACTION  // action not valid for the parsed device type
};

// Result of parse_command(). 'device'/'action' are string views owned by
// 'doc' and stay valid as long as the ParsedCommand object is alive.
struct ParsedCommand
{
  CommandParseStatus status = CommandParseStatus::ERR_JSON;
  DeserializationError err;
  unsigned int payloadLength = 0;
  uint8_t id = 0;
  const char *device = nullptr; // string view into doc (may be nullptr)
  const char *action = nullptr; // string view into doc (may be nullptr)
  DeviceType deviceType = DeviceType::LIGHT;
  LightAction lightAction = LightAction::LIGHT_ON;
  DoorAction doorAction = DoorAction::DOOR_OPEN;
  JsonDocument doc; // owns string storage for device/action
};

inline const char *command_parse_status_name(CommandParseStatus status)
{
  switch (status)
  {
  case CommandParseStatus::OK:
    return "OK";
  case CommandParseStatus::ERR_PAYLOAD_BOUNDS:
    return "ERR_PAYLOAD_BOUNDS";
  case CommandParseStatus::ERR_JSON:
    return "ERR_JSON";
  case CommandParseStatus::ERR_INVALID_ID:
    return "ERR_INVALID_ID";
  case CommandParseStatus::ERR_INVALID_DATA:
    return "ERR_INVALID_DATA";
  case CommandParseStatus::ERR_MISSING_FIELD:
    return "ERR_MISSING_FIELD";
  case CommandParseStatus::ERR_UNKNOWN_DEVICE:
    return "ERR_UNKNOWN_DEVICE";
  case CommandParseStatus::ERR_INVALID_ACTION:
    return "ERR_INVALID_ACTION";
  default:
    return "UNKNOWN_STATUS";
  }
}

// Parses and fully validates one smarthome/cmd JSON payload. On success the
// command is fully resolved (device type + typed action + id); on failure
// 'status' names the reason and whatever fields were readable (device/action
// strings, payload length) are still exposed so callers can log accurately.
inline CommandParseStatus parse_command(const char *payload, unsigned int length, ParsedCommand *out)
{
  if (out == nullptr)
    return CommandParseStatus::ERR_PAYLOAD_BOUNDS;

  out->status = CommandParseStatus::ERR_PAYLOAD_BOUNDS;
  out->err = DeserializationError();
  out->payloadLength = length;
  out->id = 0;
  out->device = nullptr;
  out->action = nullptr;
  out->deviceType = DeviceType::LIGHT;
  out->lightAction = LightAction::LIGHT_ON;
  out->doorAction = DoorAction::DOOR_OPEN;

  if (payload == nullptr || length == 0 || length > COMMAND_MAX_PAYLOAD_BYTES)
    return out->status;

  out->status = CommandParseStatus::ERR_JSON;
  out->err = deserializeJson(out->doc, payload, length);
  if (out->err)
    return out->status;

  // Missing, null, or non-string fields convert to nullptr.
  out->device = out->doc["device"];
  out->action = out->doc["action"];

  // Strict integer 'id' in [0, 255]: is<int>() is false for floats, strings,
  // booleans, and missing keys.
  if (!out->doc["id"].is<int>() || out->doc["id"].as<long>() < 0 ||
      out->doc["id"].as<long>() > 255)
  {
    out->status = CommandParseStatus::ERR_INVALID_ID;
    return out->status;
  }
  out->id = static_cast<uint8_t>(out->doc["id"].as<long>());

  // 'data' is optional; when present it must be null or a JSON object
  // (arrays, strings, numbers, and booleans are rejected).
  if (!out->doc["data"].isNull() && !out->doc["data"].is<JsonObjectConst>())
  {
    out->status = CommandParseStatus::ERR_INVALID_DATA;
    return out->status;
  }

  // Required non-null string 'device' and 'action'.
  if (!out->device || !out->action)
  {
    out->status = CommandParseStatus::ERR_MISSING_FIELD;
    return out->status;
  }

  if (strcmp(out->device, "LIGHT") == 0)
  {
    out->deviceType = DeviceType::LIGHT;
    if (!light_action_from_string(out->action, &out->lightAction))
    {
      out->status = CommandParseStatus::ERR_INVALID_ACTION;
      return out->status;
    }
  }
  else if (strcmp(out->device, "DOOR") == 0)
  {
    out->deviceType = DeviceType::DOOR;
    if (!door_action_from_string(out->action, &out->doorAction))
    {
      out->status = CommandParseStatus::ERR_INVALID_ACTION;
      return out->status;
    }
  }
  else
  {
    out->status = CommandParseStatus::ERR_UNKNOWN_DEVICE;
    return out->status;
  }

  out->status = CommandParseStatus::OK;
  return out->status;
}

#endif // COMMAND_PARSER_H
