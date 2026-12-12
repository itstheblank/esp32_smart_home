"""Unit and real-TCP integration tests for scripts/stress_fuzz_runner.py."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from tests.mqtt_test_broker import LocalMqttTestBroker  # noqa: E402
import stress_fuzz_runner  # noqa: E402


class StressFuzzRunnerTests(unittest.TestCase):
    def test_fuzz_corpus_covers_malformed_json_xss_oversized_and_protocol_boundaries(self):
        cmd_vectors = stress_fuzz_runner.build_command_fuzz_vectors()
        log_vectors = stress_fuzz_runner.build_log_fuzz_vectors()

        self.assertGreaterEqual(len(cmd_vectors), 8)
        self.assertGreaterEqual(len(log_vectors), 6)

        cmd_names = {v["name"] for v in cmd_vectors}
        self.assertIn("oversized_161b", cmd_names)
        self.assertIn("invalid_json_truncated", cmd_names)
        self.assertIn("door_state_word_closed", cmd_names)
        self.assertIn("wrong_device_id", cmd_names)

        log_names = {v["name"] for v in log_vectors}
        self.assertIn("rfid_xss_tag", log_names)
        self.assertIn("oversized_log_200b", log_names)
        self.assertIn("truncated_json_log", log_names)

        # Verify byte-boundary vectors really exceed contract limits
        oversized_cmd = next(v for v in cmd_vectors if v["name"] == "oversized_161b")
        self.assertGreater(len(oversized_cmd["payload"]), 160)
        oversized_log = next(v for v in log_vectors if v["name"] == "oversized_log_200b")
        self.assertGreater(len(oversized_log["payload"]), 192)

    def test_runs_core_stress_and_fuzz_scenarios_against_real_tcp_broker_and_writes_json_report(self):
        with LocalMqttTestBroker() as broker, tempfile.TemporaryDirectory() as tmpdir:
            report_path = Path(tmpdir) / "stress_report.json"
            rc = stress_fuzz_runner.main(
                [
                    "--host",
                    broker.host,
                    "--port",
                    str(broker.port),
                    "--scenario",
                    "telemetry_flood,multi_client,malformed_fuzz,contract_bounds,toast_audio_burst",
                    "--flood-count",
                    "40",
                    "--flood-rate",
                    "400",
                    "--clients",
                    "5",
                    "--spawn-sim",
                    "--json-out",
                    str(report_path),
                    "--timeout",
                    "3.0",
                ]
            )
            self.assertEqual(rc, 0)
            self.assertTrue(report_path.exists())

            report = json.loads(report_path.read_text(encoding="utf-8"))
            self.assertEqual(report["contractVersion"], "2.0.0")
            self.assertEqual(report["summary"]["failed"], 0)
            self.assertEqual(report["summary"]["total"], 5)

            by_id = {r["id"]: r for r in report["results"]}
            self.assertEqual(by_id["ST-01"]["status"], "PASS")
            self.assertGreaterEqual(by_id["ST-01"]["metrics"]["messagesSent"], 40)
            self.assertGreater(by_id["ST-01"]["metrics"]["malformedInjected"], 0)

            self.assertEqual(by_id["ST-03"]["status"], "PASS")
            self.assertEqual(by_id["ST-03"]["metrics"]["clientsConnected"], 5)
            self.assertEqual(by_id["ST-03"]["metrics"]["clientsReceivedBroadcast"], 5)

            self.assertEqual(by_id["SEC-01"]["status"], "PASS")
            self.assertEqual(by_id["SEC-01"]["metrics"]["maxReplyBytes"], min(by_id["SEC-01"]["metrics"]["maxReplyBytes"], 192))
            self.assertEqual(by_id["SEC-01"]["metrics"]["retainedObserved"], 0)

            self.assertEqual(by_id["SEC-02"]["status"], "PASS")
            self.assertEqual(by_id["ST-08"]["status"], "PASS")

    def test_door_jam_probe_verifies_zero_door_replies_while_light_stays_responsive(self):
        with LocalMqttTestBroker() as broker:
            rc = stress_fuzz_runner.main(
                [
                    "--host",
                    broker.host,
                    "--port",
                    str(broker.port),
                    "--scenario",
                    "door_jam_probe",
                    "--jam-wait-sec",
                    "0.4",
                    "--spawn-sim",
                    "--timeout",
                    "3.0",
                ]
            )
            self.assertEqual(rc, 0)

    def test_client_id_never_uses_reserved_esp32_identity(self):
        generated = {stress_fuzz_runner.make_client_id("stress") for _ in range(20)}
        self.assertEqual(len(generated), 20)
        self.assertNotIn("ESP32_SmartHome_Core", generated)


if __name__ == "__main__":
    unittest.main()
