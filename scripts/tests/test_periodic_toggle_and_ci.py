import json
from pathlib import Path
import subprocess
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import periodic_toggle  # noqa: E402
from tests.mqtt_test_broker import LocalMqttTestBroker  # noqa: E402


class PeriodicToggleContractV2Tests(unittest.TestCase):
    def test_rejects_reserved_esp32_client_id(self):
        res = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "periodic_toggle.py"),
                "--client-id",
                "ESP32_SmartHome_Core",
                "--count",
                "1",
            ],
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("ESP32_SmartHome_Core", res.stderr)

    def test_rejects_non_positive_device_ids(self):
        for flag in ("--light-id", "--door-id"):
            res = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "periodic_toggle.py"), flag, "0", "--count", "1"],
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res.returncode, 2, f"{flag} 0 must fail argparse validation: {res.stderr}")
            self.assertIn("positive", res.stderr.lower())

    def test_emits_two_alternating_v2_ticks_non_retained_over_tcp(self):
        with LocalMqttTestBroker() as broker:
            res = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPTS_DIR / "periodic_toggle.py"),
                    "--host",
                    broker.host,
                    "--port",
                    str(broker.port),
                    "--interval",
                    "0.05",
                    "--count",
                    "2",
                ],
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res.returncode, 0, f"STDERR:\n{res.stderr}")

        self.assertEqual(len(broker.publishes), 4)
        expected = [
            {"device": "LIGHT", "id": 1, "action": "ON", "data": {}},
            {"device": "DOOR", "id": 1, "action": "OPEN", "data": {}},
            {"device": "LIGHT", "id": 1, "action": "OFF", "data": {}},
            {"device": "DOOR", "id": 1, "action": "CLOSE", "data": {}},
        ]
        for (topic, raw_payload, retain), exp in zip(broker.publishes, expected):
            self.assertEqual(topic, "smarthome/cmd")
            self.assertFalse(retain)
            self.assertLessEqual(len(raw_payload), 160)
            self.assertEqual(json.loads(raw_payload.decode("utf-8")), exp)


class CiAndToolingInvariantTests(unittest.TestCase):
    def test_mobile_ci_uses_pnpm_and_runs_contract_lint_typecheck_and_tests(self):
        ci_text = (REPO_ROOT / ".github" / "workflows" / "mobile-ci.yml").read_text(encoding="utf-8")
        pkg = json.loads((REPO_ROOT / "mobile" / "package.json").read_text(encoding="utf-8"))
        pnpm_ver = pkg["packageManager"].split("@", 1)[1]
        self.assertIn("pnpm/action-setup", ci_text)
        self.assertIn(f'version: "{pnpm_ver}"', ci_text)
        self.assertNotIn("node-version: 20", ci_text)
        self.assertIn("node-version: 22", ci_text)
        self.assertIn("pnpm install --frozen-lockfile", ci_text)
        self.assertNotIn("npm ci", ci_text)
        self.assertIn("checkpoint1", ci_text)
        self.assertIn("validate:contract", ci_text)
        self.assertIn("tsc --noEmit", ci_text)
        self.assertIn("pnpm test", ci_text)

    def test_mobile_cd_uses_pnpm_monorepo_install(self):
        cd_text = (REPO_ROOT / ".github" / "workflows" / "mobile-cd.yml").read_text(encoding="utf-8")
        pkg = json.loads((REPO_ROOT / "mobile" / "package.json").read_text(encoding="utf-8"))
        pnpm_ver = pkg["packageManager"].split("@", 1)[1]
        self.assertIn("pnpm/action-setup", cd_text)
        self.assertIn(f'version: "{pnpm_ver}"', cd_text)
        self.assertNotIn("node-version: 20", cd_text)
        self.assertIn("node-version: 22", cd_text)
        self.assertIn("pnpm install --frozen-lockfile", cd_text)
        self.assertNotIn("npm ci", cd_text)

    def test_repo_ci_covers_scripts_server_and_firmware(self):
        repo_ci = REPO_ROOT / ".github" / "workflows" / "repo-ci.yml"
        self.assertTrue(repo_ci.exists(), ".github/workflows/repo-ci.yml must exist")
        text = repo_ci.read_text(encoding="utf-8")
        self.assertIn("scripts/tests", text)
        self.assertIn("server", text)
        self.assertIn("pio run", text)
        self.assertIn("pio test -e native", text)

    def test_husky_pre_commit_and_turbo_config_match_pnpm_contract_guard(self):
        pre_commit = (REPO_ROOT / "mobile" / ".husky" / "pre-commit").read_text(encoding="utf-8")
        self.assertIn("pnpm", pre_commit)
        self.assertNotIn("npm run", pre_commit)
        self.assertIn("validate:contract", pre_commit)

        turbo = json.loads((REPO_ROOT / "mobile" / "turbo.json").read_text(encoding="utf-8"))
        self.assertIs(turbo["tasks"]["validate:contract"].get("cache"), False)


if __name__ == "__main__":
    unittest.main()
