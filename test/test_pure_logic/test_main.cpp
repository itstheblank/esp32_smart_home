// Unity unit tests for the pure (host-testable, Arduino.h-free) firmware logic:
// device actions/events, motion debounce, RFID UID handling, light automation,
// and the rule engine. Run with: pio test -e native -f test_pure_logic
#include <unity.h>

#include <string.h>

#include "automation/device_action.h"
#include "automation/light_automation.h"
#include "automation/rule_engine.h"
#include "devices/actuators/door_actions.h"
#include "devices/actuators/light_actions.h"
#include "devices/sensors/motion_sensor_debounce.h"
#include "devices/sensors/motion_sensor_events.h"
#include "devices/sensors/rfid_reader_events.h"

void setUp() {}
void tearDown() {}

// ---------------------------------------------------------------------------
// light_action_from_string / light_action_from_code
// ---------------------------------------------------------------------------

void test_light_action_from_string_accepts_on_and_off()
{
  LightAction action = LightAction::LIGHT_OFF;
  TEST_ASSERT_TRUE(light_action_from_string("ON", &action));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_ON), static_cast<uint8_t>(action));
  TEST_ASSERT_TRUE(light_action_from_string("OFF", &action));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_OFF), static_cast<uint8_t>(action));
}

void test_light_action_from_string_rejects_invalid_payloads()
{
  LightAction action = LightAction::LIGHT_ON;
  TEST_ASSERT_FALSE(light_action_from_string(nullptr, &action));
  TEST_ASSERT_FALSE(light_action_from_string("on", &action));    // case-sensitive
  TEST_ASSERT_FALSE(light_action_from_string(" ON", &action));   // no whitespace
  TEST_ASSERT_FALSE(light_action_from_string("ON ", &action));
  TEST_ASSERT_FALSE(light_action_from_string("TOGGLE", &action));
  TEST_ASSERT_FALSE(light_action_from_string("", &action));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_ON), static_cast<uint8_t>(action)); // untouched
}

void test_light_action_from_string_rejects_null_out()
{
  TEST_ASSERT_FALSE(light_action_from_string("ON", nullptr));
}

void test_light_action_from_code()
{
  LightAction action = LightAction::LIGHT_OFF;
  TEST_ASSERT_TRUE(light_action_from_code(0, &action));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_ON), static_cast<uint8_t>(action));
  TEST_ASSERT_TRUE(light_action_from_code(1, &action));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_OFF), static_cast<uint8_t>(action));
  TEST_ASSERT_FALSE(light_action_from_code(2, &action)); // unknown code
  TEST_ASSERT_FALSE(light_action_from_code(255, &action));
  TEST_ASSERT_FALSE(light_action_from_code(0, nullptr));
}

// ---------------------------------------------------------------------------
// door_action_from_string / door_action_from_code
// ---------------------------------------------------------------------------

void test_door_action_from_string_accepts_open_and_close()
{
  DoorAction action = DoorAction::DOOR_CLOSE;
  TEST_ASSERT_TRUE(door_action_from_string("OPEN", &action));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DoorAction::DOOR_OPEN), static_cast<uint8_t>(action));
  TEST_ASSERT_TRUE(door_action_from_string("CLOSE", &action));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DoorAction::DOOR_CLOSE), static_cast<uint8_t>(action));
}

void test_door_action_from_string_rejects_closed_and_invalid()
{
  DoorAction action = DoorAction::DOOR_OPEN;
  TEST_ASSERT_FALSE(door_action_from_string("CLOSED", &action)); // state word, not command
  TEST_ASSERT_FALSE(door_action_from_string("open", &action));
  TEST_ASSERT_FALSE(door_action_from_string("OPEN ", &action));
  TEST_ASSERT_FALSE(door_action_from_string(nullptr, &action));
  TEST_ASSERT_FALSE(door_action_from_string("", &action));
  TEST_ASSERT_FALSE(door_action_from_string("OPEN", nullptr));
}

void test_door_action_from_code()
{
  DoorAction action = DoorAction::DOOR_CLOSE;
  TEST_ASSERT_TRUE(door_action_from_code(0, &action));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DoorAction::DOOR_OPEN), static_cast<uint8_t>(action));
  TEST_ASSERT_TRUE(door_action_from_code(1, &action));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DoorAction::DOOR_CLOSE), static_cast<uint8_t>(action));
  TEST_ASSERT_FALSE(door_action_from_code(2, &action));
  TEST_ASSERT_FALSE(door_action_from_code(255, &action));
  TEST_ASSERT_FALSE(door_action_from_code(0, nullptr));
}

// ---------------------------------------------------------------------------
// device_type_from_code / device_event_from_motion / device_event_from_rfid
// ---------------------------------------------------------------------------

void test_device_type_from_code()
{
  DeviceType type = DeviceType::LIGHT;
  TEST_ASSERT_TRUE(device_type_from_code(0, &type));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::LIGHT), static_cast<uint8_t>(type));
  TEST_ASSERT_TRUE(device_type_from_code(1, &type));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::DOOR), static_cast<uint8_t>(type));
  TEST_ASSERT_TRUE(device_type_from_code(2, &type));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::MOTION_SENSOR), static_cast<uint8_t>(type));
  TEST_ASSERT_TRUE(device_type_from_code(3, &type));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::RFID_READER), static_cast<uint8_t>(type));
  TEST_ASSERT_FALSE(device_type_from_code(4, &type)); // unknown code
  TEST_ASSERT_FALSE(device_type_from_code(255, &type));
  TEST_ASSERT_FALSE(device_type_from_code(0, nullptr));
}

void test_device_event_from_motion()
{
  DeviceEvent event;
  TEST_ASSERT_TRUE(device_event_from_motion(MotionSensorEvent::MOTION_DETECTED, 2, &event));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::MOTION_SENSOR), static_cast<uint8_t>(event.deviceType));
  TEST_ASSERT_EQUAL_UINT8(2, event.deviceId);
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(MotionSensorEvent::MOTION_DETECTED), event.deviceEvent);

  TEST_ASSERT_TRUE(device_event_from_motion(MotionSensorEvent::MOTION_CLEAR, 2, &event));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(MotionSensorEvent::MOTION_CLEAR), event.deviceEvent);

  TEST_ASSERT_FALSE(device_event_from_motion(MotionSensorEvent::NONE, 2, &event)); // no event
  TEST_ASSERT_FALSE(device_event_from_motion(MotionSensorEvent::MOTION_DETECTED, 2, nullptr));
}

void test_device_event_from_rfid()
{
  DeviceEvent event;
  RfidReaderEventData data;
  data.event = RfidReaderEvent::RFID_TAG_DETECTED;
  data.tagLen = 4;
  data.authorized = true;

  TEST_ASSERT_TRUE(device_event_from_rfid(data, 1, &event));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::RFID_READER), static_cast<uint8_t>(event.deviceType));
  TEST_ASSERT_EQUAL_UINT8(1, event.deviceId);
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(RfidReaderEvent::RFID_TAG_DETECTED), event.deviceEvent);

  data.event = RfidReaderEvent::NONE;
  TEST_ASSERT_FALSE(device_event_from_rfid(data, 1, &event));
  data.event = RfidReaderEvent::RFID_TAG_DETECTED;
  TEST_ASSERT_FALSE(device_event_from_rfid(data, 1, nullptr));
}

// ---------------------------------------------------------------------------
// motion_is_rising / MotionDebounceLogic
// ---------------------------------------------------------------------------

void test_motion_is_rising()
{
  TEST_ASSERT_TRUE(motion_is_rising(false, true));
  TEST_ASSERT_FALSE(motion_is_rising(true, true));   // already active
  TEST_ASSERT_FALSE(motion_is_rising(true, false));  // falling edge
  TEST_ASSERT_FALSE(motion_is_rising(false, false)); // idle
}

void test_motion_debounce_reset()
{
  MotionDebounceLogic logic(50);
  TEST_ASSERT_FALSE(logic.stableState());
  logic.reset(true, 1000);
  TEST_ASSERT_TRUE(logic.stableState());
  logic.reset(false, 2000);
  TEST_ASSERT_FALSE(logic.stableState());
}

void test_motion_debounce_ignores_bounce_shorter_than_stable_ms()
{
  MotionDebounceLogic logic(50);
  logic.reset(false, 0);

  // Raw pulse true at 10ms then back false at 20ms: shorter than 50ms.
  TEST_ASSERT_FALSE(logic.step(true, 10));
  TEST_ASSERT_FALSE(logic.step(false, 20));
  TEST_ASSERT_FALSE(logic.step(false, 200)); // raw == stable again, no transition
  TEST_ASSERT_FALSE(logic.stableState());

  // A fresh raw change must be stable for the full stableMs.
  TEST_ASSERT_FALSE(logic.step(true, 210));
  bool newStable = false;
  TEST_ASSERT_FALSE(logic.step(true, 255));              // 45ms since change
  TEST_ASSERT_TRUE(logic.step(true, 260, &newStable));   // 50ms since change
  TEST_ASSERT_TRUE(newStable);
  TEST_ASSERT_TRUE(logic.stableState());
}

void test_motion_debounce_stable_transitions_both_directions()
{
  MotionDebounceLogic logic(50);
  logic.reset(false, 0);

  TEST_ASSERT_FALSE(logic.step(true, 10)); // raw change, debounce timer starts
  bool newStable = false;
  TEST_ASSERT_TRUE(logic.step(true, 60, &newStable)); // 50ms elapsed, OFF -> ON
  TEST_ASSERT_TRUE(newStable);
  TEST_ASSERT_TRUE(logic.stableState());

  TEST_ASSERT_FALSE(logic.step(true, 70, &newStable)); // no raw change, no event
  TEST_ASSERT_TRUE(newStable);                         // untouched

  TEST_ASSERT_FALSE(logic.step(false, 80)); // bounce: raw false for 0ms
  TEST_ASSERT_FALSE(logic.step(true, 90));  // recovers within stableMs
  TEST_ASSERT_TRUE(logic.stableState());

  TEST_ASSERT_FALSE(logic.step(false, 100));            // raw change, 0ms ago
  TEST_ASSERT_TRUE(logic.step(false, 150, &newStable)); // 50ms elapsed, ON -> OFF
  TEST_ASSERT_FALSE(newStable);
  TEST_ASSERT_FALSE(logic.stableState());
}

void test_motion_debounce_wrap_around()
{
  MotionDebounceLogic logic(100);
  logic.reset(false, 4294967290UL);

  // Raw flips true near the timer wrap boundary: only 5ms elapsed.
  TEST_ASSERT_FALSE(logic.step(true, 4294967295UL));
  // Counter wraps: unsigned subtraction (99 - 4294967295) yields the wrapped
  // 100ms delta, so the transition must fire instead of blocking forever.
  bool newStable = false;
  TEST_ASSERT_TRUE(logic.step(true, 99UL, &newStable));
  TEST_ASSERT_TRUE(newStable);
  TEST_ASSERT_TRUE(logic.stableState());
}

// ---------------------------------------------------------------------------
// rfid_format_uid_hex / rfid_is_uid_allowed
// ---------------------------------------------------------------------------

void test_rfid_format_uid_hex_four_byte()
{
  const uint8_t uid[4] = {0x01, 0xA2, 0x03, 0xFF};
  char hex[16];
  TEST_ASSERT_TRUE(rfid_format_uid_hex(uid, 4, hex, sizeof(hex)));
  TEST_ASSERT_EQUAL_STRING("01A203FF", hex);
}

void test_rfid_format_uid_hex_seven_byte()
{
  const uint8_t uid[7] = {0xDE, 0xAD, 0x00, 0xBE, 0xEF, 0x42, 0x07};
  char hex[16];
  TEST_ASSERT_TRUE(rfid_format_uid_hex(uid, 7, hex, sizeof(hex)));
  TEST_ASSERT_EQUAL_STRING("DEAD00BEEF4207", hex); // leading zero byte preserved
}

void test_rfid_format_uid_hex_rejects_bad_input()
{
  char hex[16] = "keep";
  const uint8_t uid[4] = {0x01, 0x02, 0x03, 0x04};

  TEST_ASSERT_FALSE(rfid_format_uid_hex(nullptr, 4, hex, sizeof(hex)));
  TEST_ASSERT_EQUAL_UINT8(0, hex[0]); // emptied on failure
  TEST_ASSERT_FALSE(rfid_format_uid_hex(uid, 0, hex, sizeof(hex)));
  TEST_ASSERT_FALSE(rfid_format_uid_hex(uid, 4, nullptr, sizeof(hex)));
  TEST_ASSERT_FALSE(rfid_format_uid_hex(uid, 4, hex, 0));
  TEST_ASSERT_FALSE(rfid_format_uid_hex(uid, 4, hex, 8)); // needs 2*4+1 = 9
  TEST_ASSERT_TRUE(rfid_format_uid_hex(uid, 4, hex, 9));  // exact capacity fits
  TEST_ASSERT_EQUAL_STRING("01020304", hex);
}

void test_rfid_is_uid_allowed_four_byte()
{
  const uint8_t uid[4] = {0x01, 0xA2, 0x03, 0xFF};
  const char *allowed[] = {"01020304", "01A203FF"};
  TEST_ASSERT_TRUE(rfid_is_uid_allowed(uid, 4, allowed, 2));
  const char *other[] = {"01020304", "00000000"};
  TEST_ASSERT_FALSE(rfid_is_uid_allowed(uid, 4, other, 2));
}

void test_rfid_is_uid_allowed_case_insensitive()
{
  const uint8_t uid[4] = {0x01, 0xA2, 0x03, 0xFF};
  const char *lowercase[] = {"01a203ff"};
  const char *mixed[] = {"01a2 03ff", "01A203fF"};
  TEST_ASSERT_TRUE(rfid_is_uid_allowed(uid, 4, lowercase, 1));
  TEST_ASSERT_TRUE(rfid_is_uid_allowed(uid, 4, mixed, 2));
}

void test_rfid_is_uid_allowed_leading_zero_hex()
{
  const uint8_t uid[4] = {0x00, 0x0F, 0x10, 0x0A};
  const char *allowed[] = {"000f100a", "00000F10"};
  TEST_ASSERT_TRUE(rfid_is_uid_allowed(uid, 4, allowed, 2));
  const uint8_t notZero[4] = {0x10, 0x0F, 0x10, 0x0A};
  TEST_ASSERT_FALSE(rfid_is_uid_allowed(notZero, 4, allowed, 2));
}

void test_rfid_is_uid_allowed_seven_byte()
{
  const uint8_t uid[7] = {0xDE, 0xAD, 0x00, 0xBE, 0xEF, 0x42, 0x07};
  const char *allowed[] = {"dead00beef4207"};
  TEST_ASSERT_TRUE(rfid_is_uid_allowed(uid, 7, allowed, 1));
  const char *wrong[] = {"dead00beef4208"};
  TEST_ASSERT_FALSE(rfid_is_uid_allowed(uid, 7, wrong, 1));
}

void test_rfid_is_uid_allowed_rejects_bad_input()
{
  const uint8_t uid[4] = {0x01, 0x02, 0x03, 0x04};
  const char *allowed[] = {"01020304"};
  TEST_ASSERT_FALSE(rfid_is_uid_allowed(nullptr, 4, allowed, 1));
  TEST_ASSERT_FALSE(rfid_is_uid_allowed(uid, 0, allowed, 1));
  TEST_ASSERT_FALSE(rfid_is_uid_allowed(uid, 4, nullptr, 1));
  TEST_ASSERT_FALSE(rfid_is_uid_allowed(uid, 4, allowed, 0));
  TEST_ASSERT_FALSE(rfid_is_uid_allowed(uid, 11, allowed, 1)); // exceeds buffer bounds
  const char *nullEntry[] = {nullptr};
  TEST_ASSERT_FALSE(rfid_is_uid_allowed(uid, 4, nullEntry, 1));
}

// ---------------------------------------------------------------------------
// rfid_should_accept — replay window (Phase 5H, Task H3)
// ---------------------------------------------------------------------------

void test_rfid_retry_deny_default_ms()
{
  TEST_ASSERT_EQUAL_UINT32(10000, RFID_RETRY_DENY_MS);
}

void test_rfid_should_accept_first_read_without_history()
{
  // No last UID (null or empty): every read is accepted.
  TEST_ASSERT_TRUE(rfid_should_accept("C44E0307", nullptr, 0, 1000, RFID_RETRY_DENY_MS));
  TEST_ASSERT_TRUE(rfid_should_accept("C44E0307", "", 0, 1000, RFID_RETRY_DENY_MS));
}

void test_rfid_should_reject_same_uid_within_window()
{
  // Identical UID re-presented 0ms and 9999ms after the accepted read: denied.
  TEST_ASSERT_FALSE(rfid_should_accept("C44E0307", "C44E0307", 1000, 1000, RFID_RETRY_DENY_MS));
  TEST_ASSERT_FALSE(rfid_should_accept("C44E0307", "C44E0307", 1000, 10999, RFID_RETRY_DENY_MS));
}

void test_rfid_should_accept_same_uid_at_window_boundary()
{
  // Exactly minIntervalMs elapsed (10000): the window has expired, accept.
  TEST_ASSERT_TRUE(rfid_should_accept("C44E0307", "C44E0307", 1000, 11000, RFID_RETRY_DENY_MS));
  TEST_ASSERT_TRUE(rfid_should_accept("C44E0307", "C44E0307", 1000, 50000, RFID_RETRY_DENY_MS));
}

void test_rfid_should_accept_different_uid_within_window()
{
  // A different card is never blocked by the replay window.
  TEST_ASSERT_TRUE(rfid_should_accept("AABBCCDD", "C44E0307", 1000, 1001, RFID_RETRY_DENY_MS));
}

void test_rfid_should_treat_uid_match_case_insensitively()
{
  // UIDs are normalized to uppercase hex by rfid_format_uid_hex; a case-only
  // difference still counts as the same card for the replay window.
  TEST_ASSERT_FALSE(rfid_should_accept("c44e0307", "C44E0307", 1000, 2000, RFID_RETRY_DENY_MS));
}

void test_rfid_should_reject_null_or_empty_uid()
{
  // Fail closed: a null/empty UID is never accepted, even with no history.
  TEST_ASSERT_FALSE(rfid_should_accept(nullptr, nullptr, 0, 1000, RFID_RETRY_DENY_MS));
  TEST_ASSERT_FALSE(rfid_should_accept("", nullptr, 0, 1000, RFID_RETRY_DENY_MS));
}

void test_rfid_should_respect_custom_window()
{
  // minIntervalMs is a parameter: 0 disables the window entirely. The accept
  // boundary is "elapsed >= minIntervalMs" (see the default-window test above).
  TEST_ASSERT_TRUE(rfid_should_accept("C44E0307", "C44E0307", 1000, 1000, 0));
  TEST_ASSERT_FALSE(rfid_should_accept("C44E0307", "C44E0307", 1000, 1499, 500));
  TEST_ASSERT_TRUE(rfid_should_accept("C44E0307", "C44E0307", 1000, 1500, 500));
}

void test_rfid_should_handle_millis_wraparound()
{
  // uint32_t millis() wraps after ~49.7 days. The elapsed delta is computed
  // in uint32_t (the device's millis() width), so unsigned subtraction stays
  // correct across the wrap (same pattern as the motion debounce tests).
  // last read at 4294967295, now 5000 -> wrapped delta 5001ms: still in window.
  TEST_ASSERT_FALSE(rfid_should_accept("C44E0307", "C44E0307", 4294967295UL, 5000UL, RFID_RETRY_DENY_MS));
  // now 9999 -> wrapped delta 10000ms: window expired, accept.
  TEST_ASSERT_TRUE(rfid_should_accept("C44E0307", "C44E0307", 4294967295UL, 9999UL, RFID_RETRY_DENY_MS));
  // Window spanning the wrap with the default 10s interval: last read 5000ms
  // before the wrap (4294962296), so at now=4999 the wrapped delta is 9999ms
  // (deny) and at now=5000 it is exactly 10000ms (accept).
  TEST_ASSERT_FALSE(rfid_should_accept("01A203FF", "01A203FF", 4294962296UL, 4999UL, RFID_RETRY_DENY_MS));
  TEST_ASSERT_TRUE(rfid_should_accept("01A203FF", "01A203FF", 4294962296UL, 5000UL, RFID_RETRY_DENY_MS));
}

// ---------------------------------------------------------------------------
// LightAutomation (FR3 PIR -> light)
// ---------------------------------------------------------------------------

void test_light_automation_motion_turns_light_on()
{
  LightAutomation automation;
  TEST_ASSERT_TRUE(automation.onMotionDetected(100, false)); // FR3: motion ON
  TEST_ASSERT_FALSE(automation.isManualOverrideOff());
}

void test_light_automation_no_retrigger_when_already_on()
{
  LightAutomation automation;
  TEST_ASSERT_FALSE(automation.onMotionDetected(100, true)); // light already ON
}

void test_light_automation_manual_off_override_during_motion()
{
  LightAutomation automation;
  TEST_ASSERT_TRUE(automation.onMotionDetected(100, false));
  automation.onExternalLightCommand(LightAction::LIGHT_OFF, true); // user OFF while motion active
  TEST_ASSERT_TRUE(automation.isManualOverrideOff());
  TEST_ASSERT_FALSE(automation.onMotionDetected(200, true)); // automation must stay OFF
}

void test_light_automation_quiet_period_auto_off()
{
  LightAutomation automation;
  TEST_ASSERT_TRUE(automation.onMotionDetected(100, false));
  automation.onMotionClear(200, true, 5000); // motion ends while light ON
  TEST_ASSERT_TRUE(automation.isAutoOffArmed());

  TEST_ASSERT_FALSE(automation.shouldTurnOff(300, false, true)); // 100ms < 5000ms
  TEST_ASSERT_FALSE(automation.shouldTurnOff(5199, false, true)); // 4999ms
  TEST_ASSERT_TRUE(automation.shouldTurnOff(5200, false, true));  // 5000ms elapsed
  TEST_ASSERT_FALSE(automation.isAutoOffArmed());
  TEST_ASSERT_FALSE(automation.shouldTurnOff(6000, false, true)); // fires only once
}

void test_light_automation_clears_override_on_motion_clear()
{
  LightAutomation automation;
  TEST_ASSERT_TRUE(automation.onMotionDetected(100, false));
  automation.onExternalLightCommand(LightAction::LIGHT_OFF, true);
  TEST_ASSERT_TRUE(automation.isManualOverrideOff());

  automation.onMotionClear(300, false, 5000); // motion ends, light OFF
  TEST_ASSERT_FALSE(automation.isManualOverrideOff());
  TEST_ASSERT_FALSE(automation.isAutoOffArmed()); // nothing to time out
  TEST_ASSERT_TRUE(automation.onMotionDetected(400, false)); // next motion turns it ON
}

void test_light_automation_clears_override_on_external_light_on()
{
  LightAutomation automation;
  TEST_ASSERT_TRUE(automation.onMotionDetected(100, false));
  automation.onExternalLightCommand(LightAction::LIGHT_OFF, true);
  TEST_ASSERT_TRUE(automation.isManualOverrideOff());

  automation.onExternalLightCommand(LightAction::LIGHT_ON, true); // user ON again
  TEST_ASSERT_FALSE(automation.isManualOverrideOff());
  TEST_ASSERT_FALSE(automation.isAutoOffArmed());
}

void test_light_automation_disarms_timer_if_light_turned_off_externally()
{
  LightAutomation automation;
  TEST_ASSERT_TRUE(automation.onMotionDetected(100, false));
  automation.onMotionClear(200, true, 5000);
  TEST_ASSERT_TRUE(automation.isAutoOffArmed());

  automation.onExternalLightCommand(LightAction::LIGHT_OFF, false); // motion inactive: no override
  TEST_ASSERT_FALSE(automation.isAutoOffArmed());
  TEST_ASSERT_FALSE(automation.shouldTurnOff(6000, false, false));
}

// ---------------------------------------------------------------------------
// rule_engine_dispatch
// ---------------------------------------------------------------------------

static Rule make_motion_rule(uint8_t id)
{
  Rule rule;
  rule.id = id;
  rule.trigger.deviceType = static_cast<uint8_t>(DeviceType::MOTION_SENSOR);
  rule.trigger.deviceId = 1;
  rule.trigger.deviceEvent = static_cast<uint8_t>(MotionSensorEvent::MOTION_DETECTED);
  rule.actions[0].deviceType = static_cast<uint8_t>(DeviceType::LIGHT);
  rule.actions[0].deviceId = 0;
  rule.actions[0].deviceAction = static_cast<uint8_t>(LightAction::LIGHT_ON);
  rule.actions[0].deviceActionParam = 0;
  rule.actions[1].deviceType = static_cast<uint8_t>(DeviceType::LIGHT);
  rule.actions[1].deviceId = 0;
  rule.actions[1].deviceAction = static_cast<uint8_t>(LightAction::LIGHT_OFF);
  rule.actions[1].deviceActionParam = 0;
  rule.actionCount = 2;
  return rule;
}

static Rule make_rfid_rule(uint8_t id)
{
  Rule rule;
  rule.id = id;
  rule.trigger.deviceType = static_cast<uint8_t>(DeviceType::RFID_READER);
  rule.trigger.deviceId = 1;
  rule.trigger.deviceEvent = static_cast<uint8_t>(RfidReaderEvent::RFID_TAG_DETECTED);
  rule.actions[0].deviceType = static_cast<uint8_t>(DeviceType::DOOR);
  rule.actions[0].deviceId = 1;
  rule.actions[0].deviceAction = static_cast<uint8_t>(DoorAction::DOOR_OPEN);
  rule.actions[0].deviceActionParam = 0;
  rule.actionCount = 1;
  return rule;
}

void test_rule_engine_dispatch_matches_motion_event()
{
  Rule rules[2];
  rules[0] = make_motion_rule(1);
  rules[1] = make_rfid_rule(2);

  DeviceEvent event;
  TEST_ASSERT_TRUE(device_event_from_motion(MotionSensorEvent::MOTION_DETECTED, 1, &event));

  RuleAction actions[4];
  TEST_ASSERT_EQUAL_UINT8(2, rule_engine_dispatch(rules, 2, event, actions, 4));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_ON), actions[0].deviceAction);
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_OFF), actions[1].deviceAction);
}

void test_rule_engine_dispatch_matches_rfid_event()
{
  Rule rules[2];
  rules[0] = make_motion_rule(1);
  rules[1] = make_rfid_rule(2);

  RfidReaderEventData data;
  data.event = RfidReaderEvent::RFID_TAG_DETECTED;
  data.tagLen = 4;
  data.authorized = true;
  DeviceEvent event;
  TEST_ASSERT_TRUE(device_event_from_rfid(data, 1, &event));

  RuleAction actions[4];
  TEST_ASSERT_EQUAL_UINT8(1, rule_engine_dispatch(rules, 2, event, actions, 4));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::DOOR), actions[0].deviceType);
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DoorAction::DOOR_OPEN), actions[0].deviceAction);
}

void test_rule_engine_dispatch_ignores_non_matching_events()
{
  Rule rules[1];
  rules[0] = make_motion_rule(1);

  RuleAction actions[4];

  // Wrong event id (motion clear vs detected trigger).
  DeviceEvent event;
  TEST_ASSERT_TRUE(device_event_from_motion(MotionSensorEvent::MOTION_CLEAR, 1, &event));
  TEST_ASSERT_EQUAL_UINT8(0, rule_engine_dispatch(rules, 1, event, actions, 4));

  // Wrong device id.
  TEST_ASSERT_TRUE(device_event_from_motion(MotionSensorEvent::MOTION_DETECTED, 2, &event));
  TEST_ASSERT_EQUAL_UINT8(0, rule_engine_dispatch(rules, 1, event, actions, 4));

  // Wrong device type.
  DeviceEvent rfidLike;
  rfidLike.deviceType = DeviceType::RFID_READER;
  rfidLike.deviceId = 1;
  rfidLike.deviceEvent = static_cast<uint8_t>(MotionSensorEvent::MOTION_DETECTED);
  TEST_ASSERT_EQUAL_UINT8(0, rule_engine_dispatch(rules, 1, rfidLike, actions, 4));

  // Empty rule set.
  TEST_ASSERT_TRUE(device_event_from_motion(MotionSensorEvent::MOTION_DETECTED, 1, &event));
  TEST_ASSERT_EQUAL_UINT8(0, rule_engine_dispatch(rules, 0, event, actions, 4));
}

void test_rule_engine_dispatch_respects_rule_max_actions()
{
  Rule rule = make_motion_rule(1);
  rule.actionCount = 3; // exceeds RULE_MAX_ACTIONS: clamped

  DeviceEvent event;
  TEST_ASSERT_TRUE(device_event_from_motion(MotionSensorEvent::MOTION_DETECTED, 1, &event));

  RuleAction actions[4];
  TEST_ASSERT_EQUAL_UINT8(RULE_MAX_ACTIONS, rule_engine_dispatch(&rule, 1, event, actions, 4));
}

void test_rule_engine_dispatch_respects_out_cap()
{
  Rule rules[2];
  rules[0] = make_motion_rule(1);
  rules[1] = make_motion_rule(2); // same trigger: 4 candidate actions total

  DeviceEvent event;
  TEST_ASSERT_TRUE(device_event_from_motion(MotionSensorEvent::MOTION_DETECTED, 1, &event));

  RuleAction actions[3];
  TEST_ASSERT_EQUAL_UINT8(3, rule_engine_dispatch(rules, 2, event, actions, 3)); // capped
  RuleAction oneAction[1];
  TEST_ASSERT_EQUAL_UINT8(1, rule_engine_dispatch(rules, 2, event, oneAction, 1));
}

void test_rule_engine_dispatch_handles_nullpointers()
{
  Rule rule = make_motion_rule(1);
  DeviceEvent event;
  TEST_ASSERT_TRUE(device_event_from_motion(MotionSensorEvent::MOTION_DETECTED, 1, &event));

  RuleAction actions[4];
  TEST_ASSERT_EQUAL_UINT8(0, rule_engine_dispatch(nullptr, 1, event, actions, 4));
  TEST_ASSERT_EQUAL_UINT8(0, rule_engine_dispatch(&rule, 1, event, nullptr, 4));
}

int main()
{
  UNITY_BEGIN();

  RUN_TEST(test_light_action_from_string_accepts_on_and_off);
  RUN_TEST(test_light_action_from_string_rejects_invalid_payloads);
  RUN_TEST(test_light_action_from_string_rejects_null_out);
  RUN_TEST(test_light_action_from_code);

  RUN_TEST(test_door_action_from_string_accepts_open_and_close);
  RUN_TEST(test_door_action_from_string_rejects_closed_and_invalid);
  RUN_TEST(test_door_action_from_code);

  RUN_TEST(test_device_type_from_code);
  RUN_TEST(test_device_event_from_motion);
  RUN_TEST(test_device_event_from_rfid);

  RUN_TEST(test_motion_is_rising);
  RUN_TEST(test_motion_debounce_reset);
  RUN_TEST(test_motion_debounce_ignores_bounce_shorter_than_stable_ms);
  RUN_TEST(test_motion_debounce_stable_transitions_both_directions);
  RUN_TEST(test_motion_debounce_wrap_around);

  RUN_TEST(test_rfid_format_uid_hex_four_byte);
  RUN_TEST(test_rfid_format_uid_hex_seven_byte);
  RUN_TEST(test_rfid_format_uid_hex_rejects_bad_input);
  RUN_TEST(test_rfid_is_uid_allowed_four_byte);
  RUN_TEST(test_rfid_is_uid_allowed_case_insensitive);
  RUN_TEST(test_rfid_is_uid_allowed_leading_zero_hex);
  RUN_TEST(test_rfid_is_uid_allowed_seven_byte);
  RUN_TEST(test_rfid_is_uid_allowed_rejects_bad_input);

  RUN_TEST(test_rfid_retry_deny_default_ms);
  RUN_TEST(test_rfid_should_accept_first_read_without_history);
  RUN_TEST(test_rfid_should_reject_same_uid_within_window);
  RUN_TEST(test_rfid_should_accept_same_uid_at_window_boundary);
  RUN_TEST(test_rfid_should_accept_different_uid_within_window);
  RUN_TEST(test_rfid_should_treat_uid_match_case_insensitively);
  RUN_TEST(test_rfid_should_reject_null_or_empty_uid);
  RUN_TEST(test_rfid_should_respect_custom_window);
  RUN_TEST(test_rfid_should_handle_millis_wraparound);

  RUN_TEST(test_light_automation_motion_turns_light_on);
  RUN_TEST(test_light_automation_no_retrigger_when_already_on);
  RUN_TEST(test_light_automation_manual_off_override_during_motion);
  RUN_TEST(test_light_automation_quiet_period_auto_off);
  RUN_TEST(test_light_automation_clears_override_on_motion_clear);
  RUN_TEST(test_light_automation_clears_override_on_external_light_on);
  RUN_TEST(test_light_automation_disarms_timer_if_light_turned_off_externally);

  RUN_TEST(test_rule_engine_dispatch_matches_motion_event);
  RUN_TEST(test_rule_engine_dispatch_matches_rfid_event);
  RUN_TEST(test_rule_engine_dispatch_ignores_non_matching_events);
  RUN_TEST(test_rule_engine_dispatch_respects_rule_max_actions);
  RUN_TEST(test_rule_engine_dispatch_respects_out_cap);
  RUN_TEST(test_rule_engine_dispatch_handles_nullpointers);

  return UNITY_END();
}
