// Unity unit tests for the pure JSON command parser (src/core/command_parser.h).
// Run with: pio test -e native -f test_command_parser
#include <unity.h>

#include <string.h>

#include <string>

#include "core/command_parser.h"

void setUp() {}
void tearDown() {}

static CommandParseStatus parse_str(const char *payload, ParsedCommand *out)
{
  return parse_command(payload, payload ? static_cast<unsigned int>(strlen(payload)) : 0u, out);
}

// Builds a {"device":"LIGHT","id":1,"action":"ON","data":{"pad":"AAA…"}} payload
// padded with 'A' characters to exactly targetLen bytes.
static std::string build_padded_payload(size_t targetLen)
{
  std::string payload = "{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\",\"data\":{\"pad\":\"";
  const std::string suffix = "\"}}";
  if (targetLen < payload.size() + suffix.size())
    return payload;
  payload.append(targetLen - payload.size() - suffix.size(), 'A');
  payload += suffix;
  return payload;
}

// ---------------------------------------------------------------------------
// Valid commands
// ---------------------------------------------------------------------------

void test_valid_light_on()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\"}", &cmd)));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::LIGHT), static_cast<uint8_t>(cmd.deviceType));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_ON), static_cast<uint8_t>(cmd.lightAction));
  TEST_ASSERT_EQUAL_UINT8(1, cmd.id);
  TEST_ASSERT_EQUAL_STRING("LIGHT", cmd.device);
  TEST_ASSERT_EQUAL_STRING("ON", cmd.action);
}

void test_valid_light_off()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":2,\"action\":\"OFF\"}", &cmd)));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_OFF), static_cast<uint8_t>(cmd.lightAction));
}

void test_valid_door_open_and_close()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"DOOR\",\"id\":1,\"action\":\"OPEN\"}", &cmd)));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::DOOR), static_cast<uint8_t>(cmd.deviceType));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DoorAction::DOOR_OPEN), static_cast<uint8_t>(cmd.doorAction));

  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"DOOR\",\"id\":1,\"action\":\"CLOSE\"}", &cmd)));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DoorAction::DOOR_CLOSE), static_cast<uint8_t>(cmd.doorAction));
}

void test_valid_data_variants()
{
  ParsedCommand cmd;
  // Omitted data.
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\"}", &cmd)));
  // Explicit null data.
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\",\"data\":null}", &cmd)));
  // Empty object data.
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\",\"data\":{}}", &cmd)));
  // Non-empty object data.
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\",\"data\":{\"source\":\"ui\",\"level\":80}}", &cmd)));
}

void test_valid_id_boundaries()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":0,\"action\":\"ON\"}", &cmd)));
  TEST_ASSERT_EQUAL_UINT8(0, cmd.id);
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":255,\"action\":\"OFF\"}", &cmd)));
  TEST_ASSERT_EQUAL_UINT8(255, cmd.id);
}

void test_valid_exact_192_byte_payload()
{
  ParsedCommand cmd;
  std::string payload = build_padded_payload(192);
  TEST_ASSERT_EQUAL_UINT32(192, static_cast<unsigned int>(payload.size()));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::OK),
                        static_cast<int>(parse_command(payload.c_str(),
                                                       static_cast<unsigned int>(payload.size()), &cmd)));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(LightAction::LIGHT_ON), static_cast<uint8_t>(cmd.lightAction));
  TEST_ASSERT_EQUAL_UINT32(192, cmd.payloadLength);
}

// ---------------------------------------------------------------------------
// Payload bounds
// ---------------------------------------------------------------------------

void test_reject_null_payload()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_PAYLOAD_BOUNDS),
                        static_cast<int>(parse_str(nullptr, &cmd)));
}

void test_reject_empty_payload()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_PAYLOAD_BOUNDS),
                        static_cast<int>(parse_str("", &cmd)));
}

void test_reject_193_byte_payload()
{
  ParsedCommand cmd;
  std::string payload = build_padded_payload(193);
  TEST_ASSERT_EQUAL_UINT32(193, static_cast<unsigned int>(payload.size()));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_PAYLOAD_BOUNDS),
                        static_cast<int>(parse_command(payload.c_str(),
                                                       static_cast<unsigned int>(payload.size()), &cmd)));
}

// ---------------------------------------------------------------------------
// Malformed JSON
// ---------------------------------------------------------------------------

void test_reject_malformed_json()
{
  ParsedCommand cmd;
  const char *bad[] = {
      "not json",
      "{\"device\":\"LIGHT\",",
      "{\"device\" \"LIGHT\"}",
  };
  for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++)
  {
    TEST_ASSERT_EQUAL_INT_MESSAGE(static_cast<int>(CommandParseStatus::ERR_JSON),
                                  static_cast<int>(parse_str(bad[i], &cmd)), bad[i]);
  }
}

void test_top_level_array_is_not_valid_command()
{
  ParsedCommand cmd;
  // A top-level array parses as JSON (no parse error) but has no 'id' field,
  // matching the original dispatcher's field-validation order.
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ID),
                        static_cast<int>(parse_str("[1,2,3]", &cmd)));
}

// ---------------------------------------------------------------------------
// Invalid 'id'
// ---------------------------------------------------------------------------

void test_reject_missing_id()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ID),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"action\":\"ON\"}", &cmd)));
  TEST_ASSERT_EQUAL_UINT8(0, cmd.id); // id stays 0 for logging
  TEST_ASSERT_EQUAL_STRING("LIGHT", cmd.device); // readable fields preserved for logging
  TEST_ASSERT_EQUAL_STRING("ON", cmd.action);
}

void test_reject_float_id()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ID),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1.5,\"action\":\"ON\"}", &cmd)));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ID),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":2.0,\"action\":\"ON\"}", &cmd)));
}

void test_reject_string_id()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ID),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":\"1\",\"action\":\"ON\"}", &cmd)));
}

void test_reject_negative_and_overflow_id()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ID),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":-1,\"action\":\"ON\"}", &cmd)));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ID),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":256,\"action\":\"ON\"}", &cmd)));
}

// ---------------------------------------------------------------------------
// Invalid 'data'
// ---------------------------------------------------------------------------

void test_reject_non_object_data()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_DATA),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\",\"data\":[1,2]}", &cmd)));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_DATA),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\",\"data\":\"x\"}", &cmd)));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_DATA),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\",\"data\":5}", &cmd)));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_DATA),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"ON\",\"data\":true}", &cmd)));
  // id already parsed and fields readable for logging.
  TEST_ASSERT_EQUAL_UINT8(1, cmd.id);
  TEST_ASSERT_EQUAL_STRING("LIGHT", cmd.device);
}

// ---------------------------------------------------------------------------
// Missing 'device' / 'action'
// ---------------------------------------------------------------------------

void test_reject_missing_device_or_action()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_MISSING_FIELD),
                        static_cast<int>(parse_str("{\"id\":1,\"action\":\"ON\"}", &cmd)));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_MISSING_FIELD),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1}", &cmd)));
  // Null or non-string fields are also rejected.
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_MISSING_FIELD),
                        static_cast<int>(parse_str("{\"device\":null,\"id\":1,\"action\":\"ON\"}", &cmd)));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_MISSING_FIELD),
                        static_cast<int>(parse_str("{\"device\":5,\"id\":1,\"action\":\"ON\"}", &cmd)));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_MISSING_FIELD),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":7}", &cmd)));
}

// ---------------------------------------------------------------------------
// Invalid actions / unknown devices
// ---------------------------------------------------------------------------

void test_reject_invalid_light_action()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ACTION),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"TOGGLE\"}", &cmd)));
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ACTION),
                        static_cast<int>(parse_str("{\"device\":\"LIGHT\",\"id\":1,\"action\":\"on\"}", &cmd)));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::LIGHT), static_cast<uint8_t>(cmd.deviceType));
  TEST_ASSERT_EQUAL_STRING("LIGHT", cmd.device);
}

void test_reject_door_closed_action()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_INVALID_ACTION),
                        static_cast<int>(parse_str("{\"device\":\"DOOR\",\"id\":1,\"action\":\"CLOSED\"}", &cmd)));
  TEST_ASSERT_EQUAL_UINT8(static_cast<uint8_t>(DeviceType::DOOR), static_cast<uint8_t>(cmd.deviceType));
  TEST_ASSERT_EQUAL_STRING("DOOR", cmd.device);
  TEST_ASSERT_EQUAL_STRING("CLOSED", cmd.action);
}

void test_reject_unknown_device()
{
  ParsedCommand cmd;
  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_UNKNOWN_DEVICE),
                        static_cast<int>(parse_str("{\"device\":\"THERMOSTAT\",\"id\":1,\"action\":\"ON\"}", &cmd)));
  TEST_ASSERT_EQUAL_STRING("THERMOSTAT", cmd.device);
  TEST_ASSERT_EQUAL_STRING("ON", cmd.action);

  TEST_ASSERT_EQUAL_INT(static_cast<int>(CommandParseStatus::ERR_UNKNOWN_DEVICE),
                        static_cast<int>(parse_str("{\"device\":\"MOTION_SENSOR\",\"id\":1,\"action\":\"MOTION_DETECTED\"}", &cmd)));
}

// ---------------------------------------------------------------------------
// Status helper
// ---------------------------------------------------------------------------

void test_status_names_are_distinct()
{
  TEST_ASSERT_EQUAL_STRING("OK", command_parse_status_name(CommandParseStatus::OK));
  TEST_ASSERT_EQUAL_STRING("ERR_JSON", command_parse_status_name(CommandParseStatus::ERR_JSON));
  TEST_ASSERT_NOT_NULL(command_parse_status_name(CommandParseStatus::ERR_PAYLOAD_BOUNDS));
  TEST_ASSERT_NOT_NULL(command_parse_status_name(CommandParseStatus::ERR_INVALID_ID));
}

int main()
{
  UNITY_BEGIN();

  RUN_TEST(test_valid_light_on);
  RUN_TEST(test_valid_light_off);
  RUN_TEST(test_valid_door_open_and_close);
  RUN_TEST(test_valid_data_variants);
  RUN_TEST(test_valid_id_boundaries);
  RUN_TEST(test_valid_exact_192_byte_payload);

  RUN_TEST(test_reject_null_payload);
  RUN_TEST(test_reject_empty_payload);
  RUN_TEST(test_reject_193_byte_payload);

  RUN_TEST(test_reject_malformed_json);
  RUN_TEST(test_top_level_array_is_not_valid_command);

  RUN_TEST(test_reject_missing_id);
  RUN_TEST(test_reject_float_id);
  RUN_TEST(test_reject_string_id);
  RUN_TEST(test_reject_negative_and_overflow_id);

  RUN_TEST(test_reject_non_object_data);

  RUN_TEST(test_reject_missing_device_or_action);

  RUN_TEST(test_reject_invalid_light_action);
  RUN_TEST(test_reject_door_closed_action);
  RUN_TEST(test_reject_unknown_device);

  RUN_TEST(test_status_names_are_distinct);

  return UNITY_END();
}
