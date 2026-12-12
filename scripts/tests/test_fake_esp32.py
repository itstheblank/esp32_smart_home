import json
from pathlib import Path
import sys
import unittest

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import fake_esp32  # noqa: E402
from tests.mqtt_test_broker import LocalMqttTestBroker  # noqa: E402


class FakeEsp32ContractV2Tests(unittest.TestCase):
    def test_loads_contract_v2_from_docs_contracts_directory(self):
        contract = fake_esp32.load_contract()
        self.assertEqual(contract["version"], "2.0.0")
        self.assertEqual(contract["connection"]["lastWill"]["topic"], "smarthome/logs")
        self.assertFalse(contract["connection"]["lastWill"]["retain"])

    def test_extracts_v2_command_and_log_config(self):
        contract = fake_esp32.load_contract()
        cfg = fake_esp32.build_contract_config(contract)

        self.assertEqual(cfg["cmd_topic"], "smarthome/cmd")
        self.assertEqual(cfg["logs_topic"], "smarthome/logs")
        self.assertEqual(cfg["cmd_max_bytes"], 160)
        self.assertEqual(cfg["logs_max_bytes"], 192)
        self.assertEqual(cfg["keep_alive"], 30)
        self.assertEqual(cfg["esp32_client_id"], "ESP32_SmartHome_Core")
        self.assertEqual(cfg["commands"]["LIGHT"], {"ON", "OFF"})
        self.assertEqual(cfg["commands"]["DOOR"], {"OPEN", "CLOSE"})
        self.assertNotIn("CLOSED", cfg["commands"]["DOOR"])
        self.assertFalse(cfg["will"]["retain"])

    def test_valid_commands_update_state_and_emit_success_log(self):
        cfg = fake_esp32.build_contract_config(fake_esp32.load_contract())
        device = fake_esp32.VirtualEsp32State(cfg)

        self.assertEqual(device.light_state, "OFF")
        self.assertEqual(device.door_state, "CLOSE")

        log_light = device.handle_command(
            json.dumps({"device": "LIGHT", "id": 1, "action": "ON", "data": {}}).encode("utf-8")
        )
        self.assertEqual(
            log_light,
            {"device": "LIGHT", "id": 1, "action": "ON", "success": True, "data": {}},
        )
        self.assertEqual(device.light_state, "ON")

        log_door_open = device.handle_command(
            json.dumps({"device": "DOOR", "id": 1, "action": "OPEN", "data": {}}).encode("utf-8")
        )
        self.assertEqual(
            log_door_open,
            {"device": "DOOR", "id": 1, "action": "OPEN", "success": True, "data": {}},
        )
        self.assertEqual(device.door_state, "OPEN")

        log_door_close = device.handle_command(
            json.dumps({"device": "DOOR", "id": 1, "action": "CLOSE", "data": {}}).encode("utf-8")
        )
        self.assertEqual(
            log_door_close,
            {"device": "DOOR", "id": 1, "action": "CLOSE", "success": True, "data": {}},
        )
        self.assertEqual(device.door_state, "CLOSE")

    def test_invalid_commands_are_rejected_fail_closed_and_preserve_state(self):
        cfg = fake_esp32.build_contract_config(fake_esp32.load_contract())
        device = fake_esp32.VirtualEsp32State(cfg)
        device.handle_command(b'{"device":"LIGHT","id":1,"action":"ON","data":{}}')
        device.handle_command(b'{"device":"DOOR","id":1,"action":"OPEN","data":{}}')

        # 1. Invalid JSON -> UNKNOWN / INVALID_JSON
        self.assertEqual(
            device.handle_command(b"not-json"),
            {"device": "UNKNOWN", "id": 0, "action": "INVALID_JSON", "success": False, "data": {}},
        )

        # 2. Missing action -> MISSING_FIELD
        self.assertEqual(
            device.handle_command(b'{"device":"LIGHT","id":1}'),
            {"device": "LIGHT", "id": 1, "action": "MISSING_FIELD", "success": False, "data": {}},
        )

        # 3. DOOR CLOSED (state word, not command) -> rejected, door stays OPEN
        self.assertEqual(
            device.handle_command(b'{"device":"DOOR","id":1,"action":"CLOSED","data":{}}'),
            {"device": "DOOR", "id": 1, "action": "CLOSED", "success": False, "data": {}},
        )
        self.assertEqual(device.door_state, "OPEN")

        # 4. Wrong hardware id -> rejected, light stays ON
        self.assertEqual(
            device.handle_command(b'{"device":"LIGHT","id":99,"action":"OFF","data":{}}'),
            {"device": "LIGHT", "id": 99, "action": "OFF", "success": False, "data": {}},
        )
        self.assertEqual(device.light_state, "ON")

        # 5. Oversized command (> 160 bytes) -> rejected fail-closed
        oversized = json.dumps(
            {"device": "LIGHT", "id": 1, "action": "OFF", "data": {"pad": "x" * 150}}
        ).encode("utf-8")
        self.assertGreater(len(oversized), 160)
        self.assertEqual(
            device.handle_command(oversized),
            {"device": "UNKNOWN", "id": 0, "action": "INVALID_JSON", "success": False, "data": {}},
        )
        self.assertEqual(device.light_state, "ON")

    def test_connect_broker_respects_will_retain_false_on_wire(self):
        contract = fake_esp32.load_contract()
        cfg = fake_esp32.build_contract_config(contract)

        with LocalMqttTestBroker() as broker:
            from contextlib import ExitStack

            with ExitStack() as stack:
                sock = fake_esp32.connect_broker(
                    stack,
                    broker.host,
                    broker.port,
                    "FakeESP32_UnitTest",
                    timeout=3.0,
                    will=cfg["will"],
                    keep_alive=cfg["keep_alive"],
                )
                fake_esp32.send_packet(sock, 0xE0, b"", 3.0)

        self.assertEqual(len(broker.connects), 1)
        recorded = broker.connects[0]
        self.assertEqual(recorded.client_id, "FakeESP32_UnitTest")
        self.assertTrue(recorded.has_will)
        self.assertEqual(recorded.will_topic, "smarthome/logs")
        self.assertFalse(recorded.will_retain)
        self.assertEqual(
            json.loads(recorded.will_payload.decode("utf-8")),
            {"device": "SYSTEM", "id": 0, "action": "OFFLINE", "success": True, "data": {}},
        )

    def test_rejects_reserved_real_esp32_client_id(self):
        with self.assertRaises(ValueError):
            fake_esp32.validate_client_id("ESP32_SmartHome_Core", "ESP32_SmartHome_Core")

    def test_rejected_command_echo_never_exceeds_logs_max_bytes(self):
        cfg = fake_esp32.build_contract_config(fake_esp32.load_contract())
        device = fake_esp32.VirtualEsp32State(cfg)
        # 159-byte valid JSON with heavy backslash/quote escaping that expands on re-serialization
        # or long device + action that would exceed 192 bytes when "success":false is added.
        long_action = "A" * 120
        cmd = json.dumps(
            {"device": "X" * 30, "id": 1, "action": long_action}, separators=(",", ":")
        ).encode("utf-8")
        # Construct an exact <=160B command whose naive error echo > 192B via escaped quotes
        quoted_action = '"' * 45
        cmd_quoted = (
            '{"device":"LIGHT","id":1,"action":"' + '\\"' * 45 + '"}'
        ).encode("utf-8")
        self.assertLessEqual(len(cmd_quoted), cfg["cmd_max_bytes"])
        # Even stronger: test when logs_max_bytes is tight (e.g. 90) or normal 192 with unicode/quotes
        tight_cfg = {**cfg, "logs_max_bytes": 96}
        tight_device = fake_esp32.VirtualEsp32State(tight_cfg)
        log_entry = tight_device.handle_command(
            json.dumps({"device": "LIGHT", "id": 1, "action": "B" * 80, "data": {}}).encode("utf-8")
        )
        encoded = fake_esp32.encode_json(log_entry)
        self.assertLessEqual(len(encoded), tight_cfg["logs_max_bytes"])
        self.assertFalse(log_entry["success"])

        # Also verify normal 192-byte ceiling on quoted_action command
        log_normal = device.handle_command(cmd_quoted)
        self.assertLessEqual(len(fake_esp32.encode_json(log_normal)), cfg["logs_max_bytes"])
        self.assertFalse(log_normal["success"])

    def test_simulate_door_jam_drops_door_replies_while_light_keeps_working(self):
        cfg = fake_esp32.build_contract_config(fake_esp32.load_contract())
        device = fake_esp32.VirtualEsp32State(cfg, simulate_door_jam=True)

        # DOOR command intentionally returns None (no smarthome/logs ack -> 4s watchdog JAMMED)
        self.assertIsNone(
            device.handle_command(b'{"device":"DOOR","id":1,"action":"OPEN","data":{}}')
        )
        # LIGHT continues working normally
        self.assertEqual(
            device.handle_command(b'{"device":"LIGHT","id":1,"action":"ON","data":{}}'),
            {"device": "LIGHT", "id": 1, "action": "ON", "success": True, "data": {}},
        )

    def test_send_ping_request_is_non_blocking_so_publish_arriving_before_pingresp_does_not_crash(self):
        cfg = fake_esp32.build_contract_config(fake_esp32.load_contract())
        with LocalMqttTestBroker() as broker:
            from contextlib import ExitStack

            with ExitStack() as stack:
                sock = fake_esp32.connect_broker(
                    stack, broker.host, broker.port, "FakeESP32_PingRace", timeout=3.0
                )
                fake_esp32.subscribe_topic(sock, cfg["cmd_topic"], 3.0)
                # Send non-blocking PINGREQ; broker returns PINGRESP (0xD0) which parse_publish ignores cleanly
                fake_esp32.send_ping_request(sock, 3.0)
                header, body = fake_esp32.read_packet(sock, 3.0)
                self.assertEqual(header, 0xD0)
                self.assertIsNone(fake_esp32.parse_publish(header, body))
                fake_esp32.send_packet(sock, 0xE0, b"", 3.0)


if __name__ == "__main__":
    unittest.main()
