import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import golden_runner  # noqa: E402
from tests.mqtt_test_broker import LocalMqttTestBroker  # noqa: E402


class GoldenRunnerContractV2Tests(unittest.TestCase):
    def test_uses_contract_v2_topics_exclusively(self):
        self.assertEqual(golden_runner.TOPIC_CMD, "smarthome/cmd")
        self.assertEqual(golden_runner.TOPIC_LOGS, "smarthome/logs")
        self.assertFalse(hasattr(golden_runner, "CMD_TOPICS"))
        self.assertFalse(hasattr(golden_runner, "STATE_TOPICS"))

    def test_log_matches_validates_v2_fields_and_rejects_retained_logs(self):
        raw = json.dumps(
            {
                "device": "RFID_READER",
                "id": 1,
                "action": "RFID_TAG_DETECTED",
                "success": True,
                "data": {"tagId": "C44E0307", "tagLen": 4},
            }
        ).encode("utf-8")

        expect = {
            "device": "RFID_READER",
            "id": 1,
            "action": "RFID_TAG_DETECTED",
            "success": True,
            "data": {"tagId": "C44E0307", "tagLen": 4},
        }
        self.assertTrue(golden_runner.log_matches(("smarthome/logs", raw, False), expect))
        # Contract v2 §3: smarthome/logs must NEVER be retained
        self.assertFalse(golden_runner.log_matches(("smarthome/logs", raw, True), expect))
        # Wrong device/action fails closed
        self.assertFalse(
            golden_runner.log_matches(("smarthome/logs", raw, False), {**expect, "success": False})
        )
        # Non-JSON payload fails closed
        self.assertFalse(golden_runner.log_matches(("smarthome/logs", b"ON", False), expect))

    def test_full_sim_battery_and_record_trace_roundtrip_over_real_tcp(self):
        with LocalMqttTestBroker() as broker, tempfile.TemporaryDirectory() as tmpdir:
            trace_file = Path(tmpdir) / "golden_v2.json"

            # 1. Run full sim battery + record golden trace
            res = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPTS_DIR / "golden_runner.py"),
                    "--host",
                    broker.host,
                    "--port",
                    str(broker.port),
                    "--window",
                    "1.5",
                    "--record",
                    str(trace_file),
                ],
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(
                res.returncode,
                0,
                f"golden_runner sim battery failed (exit {res.returncode}):\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}",
            )
            self.assertTrue(trace_file.exists(), "golden trace file should be recorded")

            # Ensure zero publishes in the entire battery used retain=True or v1 topics
            for topic, _payload, retain in broker.publishes:
                self.assertIn(topic, ("smarthome/cmd", "smarthome/logs"))
                self.assertFalse(retain, f"Topic {topic} must never be published with retain=True")

            # 2. Replay the recorded golden trace via --trace
            trace_res = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPTS_DIR / "golden_runner.py"),
                    "--host",
                    broker.host,
                    "--port",
                    str(broker.port),
                    "--window",
                    "1.5",
                    "--trace",
                    str(trace_file),
                ],
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(
                trace_res.returncode,
                0,
                f"golden_runner --trace failed:\nSTDOUT:\n{trace_res.stdout}\nSTDERR:\n{trace_res.stderr}",
            )


if __name__ == "__main__":
    unittest.main()
