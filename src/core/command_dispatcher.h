#ifndef COMMAND_DISPATCHER_H
#define COMMAND_DISPATCHER_H

#include "command_parser.h"
#include "devices/actuators/light.h"
#include "devices/actuators/door.h"

using LightCommandCallback = void (*)(LightAction action);
using DoorCommandCallback = void (*)(DoorAction action);

class CommandDispatcher
{
public:
  static CommandDispatcher &instance()
  {
    static CommandDispatcher s_instance;
    return s_instance;
  }

  CommandDispatcher(const CommandDispatcher &) = delete;
  CommandDispatcher &operator=(const CommandDispatcher &) = delete;

  // Binds the actuators and registers the MQTT command subscription to TOPIC_CMD
  void begin(Light *light, Door *door);

  // Registers optional observer callbacks invoked after a valid MQTT command executes
  void setLightCommandCallback(LightCommandCallback cb) { lightCommandCb = cb; }
  void setDoorCommandCallback(DoorCommandCallback cb) { doorCommandCb = cb; }

  // Parses and routes incoming JSON commands from smarthome/cmd
  void dispatch(const char *payload, unsigned int length);

private:
  CommandDispatcher() = default;

  // Serial + LogService reporting for a rejected command (exact runtime
  // logging semantics; validation itself lives in core/command_parser.h)
  void logParseFailure(CommandParseStatus status, const ParsedCommand &cmd);

  Light *light = nullptr;
  Door *door = nullptr;
  LightCommandCallback lightCommandCb = nullptr;
  DoorCommandCallback doorCommandCb = nullptr;
};

#endif // COMMAND_DISPATCHER_H
