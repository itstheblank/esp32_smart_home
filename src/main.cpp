#include <Arduino.h>
#include "config.h"
#include "core/network.h"
#include "core/ota_service.h"
#include "core/mqtt_service.h"
#include "core/log_service.h"
#include "core/command_dispatcher.h"
#include "automation/device_action.h"
#include "automation/light_automation.h"
#include "automation/rule_engine.h"
#include "devices/actuators/door.h"
#include "devices/actuators/door_actions.h"
#include "devices/sensors/motion_sensor.h"
#include "devices/actuators/light.h"
#include "devices/actuators/light_actions.h"
#include "devices/sensors/rfid_reader.h"

static Door door;
static Motion motion;
static Light light;
static Rfid rfid;

static LightAutomation lightAutomation;
static bool doorAutoCloseArmed = false;
static unsigned long doorAutoCloseStartMs = 0;
static const unsigned long RFID_DOOR_AUTO_CLOSE_MS = 5000;

static void onExternalLightCommand(LightAction action)
{
  lightAutomation.onExternalLightCommand(action, motion.isDetected());
}

static void onExternalDoorCommand(DoorAction action)
{
  (void)action;
  doorAutoCloseArmed = false;
}

// Rule table — empty until the rule service (parse + store) lands.
static Rule rules[RULE_MAX_RULES];
static uint8_t ruleCount = 0;

static void execute_rule_action(const RuleAction &action)
{
  DeviceType deviceType;
  if (!device_type_from_code(action.deviceType, &deviceType))
  {
    Serial.printf("=> Unknown rule action device type %u\n", action.deviceType);
    return;
  }

  switch (deviceType)
  {
  case DeviceType::LIGHT:
  {
    LightAction lightAction;
    if (light_action_from_code(action.deviceAction, &lightAction))
      light.executeAction(lightAction); // Device logs itself on execution
    break;
  }
  case DeviceType::DOOR:
  {
    DoorAction doorAction;
    if (door_action_from_code(action.deviceAction, &doorAction))
      door.executeAction(doorAction); // Device logs itself on execution
    break;
  }
  default:
    Serial.println("=> Rule action targets a sensor, ignored");
    break;
  }
}

static void apply_event(const DeviceEvent &event)
{
  RuleAction actions[RULE_MAX_ACTIONS];
  uint8_t count = rule_engine_dispatch(rules, ruleCount, event, actions, RULE_MAX_ACTIONS);
  for (uint8_t i = 0; i < count; i++)
    execute_rule_action(actions[i]);
}

static void publishInitialStates()
{
  LogService::instance().logAction("LIGHT", light.getId(), light.isOn() ? "ON" : "OFF", true);
  LogService::instance().logAction("DOOR", door.getId(), door.isDoorOpen() ? "OPEN" : "CLOSE", true);
  LogService::instance().logAction("MOTION_SENSOR", motion.getId(),
                                   motion.isDetected() ? "MOTION_DETECTED" : "MOTION_CLEAR", true);
}

void setup()
{
  Serial.begin(115200);
  delay(1000);

  Serial.println("Initializing WiFi module...");

  network_begin(WIFI_SSID, WIFI_PASSWORD);
  ota_begin(OTA_HOSTNAME, OTA_PASSWORD);

  // Initialize devices
  door.init(1, SERVO_PIN);
  motion.init(1, PIR_PIN);
  light.init(1, LIGHT_PIN);
  rfid.init(1, RFID_SS_PIN, RFID_RST_PIN);

  // Setup MQTT Broker singleton with LWT on TOPIC_LOGS.
  // Task 4: MQTT_USERNAME/MQTT_PASSWORD default to "" (anonymous); they carry
  // the optional per-device broker credentials from config.local.h and are
  // never printed to Serial.
  MqttService::instance().begin(MQTT_BROKER, MQTT_PORT, MQTT_CLIENT_ID, TOPIC_LOGS,
                                MQTT_USERNAME, MQTT_PASSWORD);

  // Register command dispatcher BEFORE connecting
  CommandDispatcher::instance().begin(&light, &door);
  CommandDispatcher::instance().setLightCommandCallback(onExternalLightCommand);
  CommandDispatcher::instance().setDoorCommandCallback(onExternalDoorCommand);

  // Wait for the broker connection (wraparound-safe + yields to prevent busy-spin).
  const unsigned long connectStartMs = millis();
  while (!MqttService::instance().connected() && (millis() - connectStartMs) < 15000UL)
  {
    MqttService::instance().loop();
    delay(10);
  }
}

void loop()
{
  network_loop();
  ota_loop(network_connected());
  MqttService::instance().loop();

  static bool wasMqttConnected = false;
  bool isMqttConnected = MqttService::instance().connected();
  if (!wasMqttConnected && isMqttConnected)
  {
    publishInitialStates();
  }
  wasMqttConnected = isMqttConnected;

  // Motion sensor evaluation (device logs itself on state transition)
  MotionSensorEvent motionEvent = motion.loop();
  if (motionEvent == MotionSensorEvent::MOTION_DETECTED)
  {
    if (lightAutomation.onMotionDetected(millis(), light.isOn()))
      light.executeAction(LightAction::LIGHT_ON);
  }
  else if (motionEvent == MotionSensorEvent::MOTION_CLEAR)
  {
    lightAutomation.onMotionClear(millis(), light.isOn(), MOTION_NO_MOTION_TIMEOUT_MS);
  }

  if (motionEvent != MotionSensorEvent::NONE)
  {
    DeviceEvent event;
    if (device_event_from_motion(motionEvent, motion.getId(), &event))
      apply_event(event);
  }

  if (lightAutomation.shouldTurnOff(millis(), motion.isDetected(), light.isOn()))
    light.executeAction(LightAction::LIGHT_OFF);

  // RFID reader evaluation (device logs itself on tag detection)
  RfidReaderEventData rfidData = rfid.loop();
  if (rfidData.event == RfidReaderEvent::RFID_TAG_DETECTED)
  {
    if (rfidData.authorized)
    {
      door.executeAction(DoorAction::DOOR_OPEN);
      doorAutoCloseArmed = true;
      doorAutoCloseStartMs = millis();

      // Only authorized RFID events may trigger local automation rules.
      DeviceEvent event;
      if (device_event_from_rfid(rfidData, rfid.getId(), &event))
        apply_event(event);
    }
  }

  if (doorAutoCloseArmed && (millis() - doorAutoCloseStartMs >= RFID_DOOR_AUTO_CLOSE_MS))
  {
    doorAutoCloseArmed = false;
    if (door.isDoorOpen())
      door.executeAction(DoorAction::DOOR_CLOSE);
  }
}
