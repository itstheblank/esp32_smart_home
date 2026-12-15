"""Phase 5C — Task C1: SERVER_SECURITY_PROFILE switch + hardened auth default (E1).

Covers (plans/phase-5-security-hardening.md Task C1):
- `SERVER_SECURITY_PROFILE` resolves to `hardened` (default) or `legacy`,
  case/space-insensitive; any other value fails fast with a clear ValueError.
- `validate_startup_security` exits non-zero with a stderr message when the
  hardened profile runs without a non-empty SERVER_AUTH_TOKEN (mirrors the
  EMQX entrypoint fail-fast pattern); legacy keeps the old empty-token
  behaviour.
- The real `python main.py` entrypoint refuses to start in that state
  (subprocess-level fail-fast).
- The profile is injected into ApiController via DI (`security_profile`
  class attribute), whose construction-time default stays `legacy` so unit
  tests that build handlers without main.py keep today's explicit,
  open-GET behaviour.
"""

import importlib
import os
import subprocess
import sys
from pathlib import Path

import pytest

from controllers.api_controller import ApiController
from main import validate_startup_security

SERVER_DIR = Path(__file__).resolve().parents[1]

# Env keys this module flips during reload-based tests; all are snapshotted
# and restored so the ambient environment never leaks between tests.
PROFILE_ENV_KEYS = (
    "SERVER_SECURITY_PROFILE",
    "SERVER_AUTH_TOKEN",
    "ALLOW_PRIVATE_WEBHOOK_TARGETS",
)


@pytest.fixture
def config_factory():
    """Reloads server/config.py under a controlled env; restores afterwards."""
    import config as config_module

    baseline = {key: os.environ.get(key) for key in PROFILE_ENV_KEYS}

    def _reload(**values):
        for key in PROFILE_ENV_KEYS:
            os.environ.pop(key, None)
        for key, value in values.items():
            if value is not None:
                os.environ[key] = value
        return importlib.reload(config_module)

    yield _reload

    for key in PROFILE_ENV_KEYS:
        saved = baseline.get(key)
        if saved is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = saved
    importlib.reload(config_module)


class TestProfileResolution:
    def test_default_profile_is_hardened(self, config_factory):
        cfg = config_factory()
        assert cfg.Config.SECURITY_PROFILE == "hardened"

    def test_legacy_env_override(self, config_factory):
        cfg = config_factory(SERVER_SECURITY_PROFILE="legacy")
        assert cfg.Config.SECURITY_PROFILE == "legacy"

    def test_profile_value_is_normalized(self, config_factory):
        cfg = config_factory(SERVER_SECURITY_PROFILE="  Hardened ")
        assert cfg.Config.SECURITY_PROFILE == "hardened"

    def test_invalid_profile_fails_fast(self, config_factory):
        with pytest.raises(ValueError, match="SERVER_SECURITY_PROFILE"):
            config_factory(SERVER_SECURITY_PROFILE="yolo")

    def test_allowed_profiles_constant(self):
        from config import ALLOWED_SECURITY_PROFILES

        assert tuple(ALLOWED_SECURITY_PROFILES) == ("hardened", "legacy")


class TestHardenedRequiresToken:
    def test_hardened_without_token_exits_non_zero_with_message(self, capsys):
        with pytest.raises(SystemExit) as excinfo:
            validate_startup_security("hardened", "")
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "SERVER_AUTH_TOKEN" in stderr
        assert "SERVER_SECURITY_PROFILE" in stderr

    def test_hardened_with_whitespace_only_token_exits(self, capsys):
        with pytest.raises(SystemExit):
            validate_startup_security("hardened", "   ")

    def test_hardened_with_token_passes(self, capsys):
        validate_startup_security("hardened", "some-secret-token")
        assert "SERVER_AUTH_TOKEN" not in capsys.readouterr().err

    def test_legacy_allows_empty_token(self, capsys):
        # Old behaviour: the classroom deployment starts with no token at all.
        validate_startup_security("legacy", "")
        assert capsys.readouterr().err == ""

    def test_legacy_with_token_also_passes(self):
        validate_startup_security("legacy", "some-secret-token")


class TestAllowPrivateWebhookTargets:
    """Phase 5D — Task D1: lab escape hatch for private webhook targets
    (ALLOW_PRIVATE_WEBHOOK_TARGETS), parsed like MQTT_TLS_INSECURE."""

    def test_default_is_false(self, config_factory):
        cfg = config_factory()
        assert cfg.Config.ALLOW_PRIVATE_WEBHOOK_TARGETS is False

    @pytest.mark.parametrize("raw", ["1", "true", "True", "yes", " YES "])
    def test_truthy_env_values_enable(self, config_factory, raw):
        cfg = config_factory(ALLOW_PRIVATE_WEBHOOK_TARGETS=raw)
        assert cfg.Config.ALLOW_PRIVATE_WEBHOOK_TARGETS is True

    @pytest.mark.parametrize("raw", ["0", "false", "", "  ", "no", "bogus"])
    def test_other_env_values_disable(self, config_factory, raw):
        cfg = config_factory(ALLOW_PRIVATE_WEBHOOK_TARGETS=raw)
        assert cfg.Config.ALLOW_PRIVATE_WEBHOOK_TARGETS is False

    def test_env_absent_uses_default(self, config_factory):
        cfg = config_factory(ALLOW_PRIVATE_WEBHOOK_TARGETS=None)
        assert cfg.Config.ALLOW_PRIVATE_WEBHOOK_TARGETS is False


class TestHardenedRejectsPrivateWebhookTargets:
    """Phase 5D — Task D1: the private-target escape hatch is legacy-only;
    the hardened profile must fail fast (exit non-zero) when it is enabled."""

    def test_hardened_with_flag_exits_non_zero_with_message(self, capsys):
        with pytest.raises(SystemExit) as excinfo:
            validate_startup_security(
                "hardened", "token", "", allow_private_webhook_targets=True
            )
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "ALLOW_PRIVATE_WEBHOOK_TARGETS" in stderr
        assert "SERVER_SECURITY_PROFILE" in stderr

    def test_hardened_without_flag_still_passes(self, capsys):
        validate_startup_security("hardened", "token", "", allow_private_webhook_targets=False)
        assert "ALLOW_PRIVATE_WEBHOOK_TARGETS" not in capsys.readouterr().err

    def test_legacy_profile_may_enable_flag(self, capsys):
        validate_startup_security("legacy", "", "", allow_private_webhook_targets=True)
        assert capsys.readouterr().err == ""

    def test_flag_defaults_off_for_existing_callers(self, capsys):
        validate_startup_security("hardened", "token")
        assert "ALLOW_PRIVATE_WEBHOOK_TARGETS" not in capsys.readouterr().err


class TestHardenedRejectsWildcardCorsAnywhere:
    """Finding N1: a "*" entry anywhere in the comma-separated
    CORS_ALLOWED_ORIGINS list must be rejected in hardened mode, not only an
    exact whole-string "*". Wildcard CORS with Bearer auth lets any website
    read authenticated API responses, including via a mixed allowlist."""

    @pytest.mark.parametrize(
        "cors_value",
        [
            "*",
            " * ",
            "*,http://a.example",
            "http://a.example,*",
            "http://a.example, * ,http://b.example",
            "http://a.example,*,",
        ],
    )
    def test_wildcard_entry_anywhere_is_rejected(self, capsys, cors_value):
        with pytest.raises(SystemExit) as excinfo:
            validate_startup_security("hardened", "token", cors_value)
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "CORS_ALLOWED_ORIGINS" in stderr
        assert "SERVER_SECURITY_PROFILE" in stderr

    @pytest.mark.parametrize(
        "cors_value",
        [
            "http://a.example",
            "http://a.example,http://b.example",
            "",
        ],
    )
    def test_explicit_allowlists_still_pass(self, capsys, cors_value):
        validate_startup_security("hardened", "token", cors_value)
        assert "CORS_ALLOWED_ORIGINS" not in capsys.readouterr().err

    def test_legacy_still_allows_wildcard_in_list(self, capsys):
        # The legacy escape hatch keeps the old permissive behaviour.
        validate_startup_security("legacy", "", "http://a.example,*")
        assert capsys.readouterr().err == ""


class TestHardenedMqttTlsGuard:
    """Phase E1 — Task E1: once the web server authenticates to the broker
    (MQTT_USERNAME/MQTT_PASSWORD), the hardened profile must refuse to start
    without MQTT_TLS_CA (credentials would cross the wire in plaintext), and
    must never start with MQTT_TLS_INSECURE=true (verification disabled)."""

    # -- insecure TLS is legacy-only -------------------------------------------

    @pytest.mark.parametrize("raw", [True, "1", "yes"])
    def test_hardened_with_insecure_tls_exits_non_zero_with_message(self, capsys, raw):
        with pytest.raises(SystemExit) as excinfo:
            validate_startup_security(
                "hardened", "token", "",
                mqtt_tls_insecure=raw,
            )
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "MQTT_TLS_INSECURE" in stderr
        assert "SERVER_SECURITY_PROFILE" in stderr

    def test_hardened_with_insecure_off_passes(self, capsys):
        validate_startup_security(
            "hardened", "token", "", mqtt_tls_insecure=False
        )
        assert "MQTT_TLS_INSECURE" not in capsys.readouterr().err

    def test_hardened_insecure_flag_defaults_off_for_existing_callers(self, capsys):
        validate_startup_security("hardened", "token")
        assert "MQTT_TLS_INSECURE" not in capsys.readouterr().err

    # -- credentials require a CA ----------------------------------------------

    def test_hardened_username_without_ca_exits_non_zero_with_message(self, capsys):
        with pytest.raises(SystemExit) as excinfo:
            validate_startup_security(
                "hardened", "token", "", mqtt_username="server"
            )
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "MQTT_TLS_CA" in stderr
        assert "MQTT_USERNAME" in stderr

    def test_hardened_password_without_ca_exits_non_zero_with_message(self, capsys):
        with pytest.raises(SystemExit) as excinfo:
            validate_startup_security(
                "hardened", "token", "", mqtt_password="pw"
            )
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "MQTT_TLS_CA" in stderr

    def test_hardened_credentials_with_ca_pass(self, tmp_path, capsys):
        ca = tmp_path / "ca.crt"
        ca.write_text("CERT", encoding="utf-8")
        validate_startup_security(
            "hardened", "token", "",
            mqtt_username="server", mqtt_password="pw", mqtt_tls_ca=str(ca),
        )
        assert "MQTT_TLS_CA" not in capsys.readouterr().err

    def test_hardened_anonymous_without_ca_still_passes(self, capsys):
        # No credentials configured -> nothing is leaked over plaintext.
        validate_startup_security("hardened", "token", "")
        assert capsys.readouterr().err == ""

    def test_hardened_whitespace_only_credentials_count_as_absent(self, capsys):
        validate_startup_security(
            "hardened", "token", "", mqtt_username="  ", mqtt_password=""
        )
        assert capsys.readouterr().err == ""

    def test_legacy_keeps_plaintext_credential_escape_hatch(self, capsys):
        validate_startup_security(
            "legacy", "", "", mqtt_username="server", mqtt_password="pw"
        )
        assert capsys.readouterr().err == ""

    def test_legacy_keeps_insecure_tls_escape_hatch(self, capsys):
        validate_startup_security("legacy", "", "", mqtt_tls_insecure=True)
        assert capsys.readouterr().err == ""


class TestMqttTlsCaPathValidation:
    """Phase E review L1: a non-empty MQTT_TLS_CA must point at an existing,
    readable file. validate_startup_security fails fast with a clear stderr
    message (SystemExit 1) instead of letting paho raise a raw
    FileNotFoundError/IsADirectoryError traceback at MqttService setup."""

    def test_missing_ca_file_exits_non_zero_with_message(self, tmp_path, capsys):
        missing = tmp_path / "nope.crt"
        with pytest.raises(SystemExit) as excinfo:
            validate_startup_security(
                "hardened", "token", "",
                mqtt_username="server", mqtt_tls_ca=str(missing),
            )
        assert excinfo.value.code != 0
        stderr = capsys.readouterr().err
        assert "MQTT_TLS_CA" in stderr
        assert str(missing) in stderr
        assert "SERVER_SECURITY_PROFILE" in stderr or "gen-certs.sh" in stderr

    def test_directory_as_ca_file_exits_non_zero(self, tmp_path, capsys):
        # IsADirectoryError guard: a Docker bind-mount directory placeholder
        # must produce the clean message, not a traceback.
        with pytest.raises(SystemExit) as excinfo:
            validate_startup_security(
                "hardened", "token", "", mqtt_tls_ca=str(tmp_path)
            )
        assert excinfo.value.code != 0
        assert "MQTT_TLS_CA" in capsys.readouterr().err

    def test_existing_readable_ca_file_passes(self, tmp_path, capsys):
        ca = tmp_path / "ca.crt"
        ca.write_text("CERT", encoding="utf-8")
        validate_startup_security(
            "hardened", "token", "",
            mqtt_username="server", mqtt_tls_ca=str(ca),
        )
        assert "MQTT_TLS_CA" not in capsys.readouterr().err

    def test_whitespace_only_ca_counts_as_unset(self, tmp_path, capsys):
        validate_startup_security("hardened", "token", "", mqtt_tls_ca="   ")
        assert capsys.readouterr().err == ""

    def test_legacy_profile_also_rejects_broken_ca_path(self, tmp_path, capsys):
        # A typo'd CA path breaks the broker link in EVERY profile (paho
        # tracebacks); the legacy hatch only excuses *unset* TLS, not a
        # broken configuration.
        with pytest.raises(SystemExit) as excinfo:
            validate_startup_security(
                "legacy", "", "", mqtt_tls_ca=str(tmp_path / "gone.crt")
            )
        assert excinfo.value.code != 0
        assert "MQTT_TLS_CA" in capsys.readouterr().err

    def test_legacy_with_unset_ca_still_passes(self, capsys):
        validate_startup_security("legacy", "", "", mqtt_tls_ca="")
        assert capsys.readouterr().err == ""

    def test_main_py_refuses_broken_mqtt_tls_ca_path_without_traceback(self, tmp_path):
        """The real entrypoint must exit non-zero with a clear SECURITY
        message — never a raw FileNotFoundError traceback from paho."""
        env = dict(os.environ)
        env["SERVER_SECURITY_PROFILE"] = "legacy"
        env["MQTT_TLS_CA"] = str(tmp_path / "does-not-exist.crt")
        env["EVENT_DB_FILE"] = str(tmp_path / "events.db")
        env["WEB_PORT"] = "0"
        proc = subprocess.run(
            [sys.executable, "main.py"],
            cwd=str(SERVER_DIR),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert proc.returncode != 0
        assert "MQTT_TLS_CA" in proc.stderr
        assert str(tmp_path / "does-not-exist.crt") in proc.stderr
        assert "Traceback" not in proc.stderr, (
            "a broken MQTT_TLS_CA must fail fast with a clean message, "
            "not a paho FileNotFoundError traceback"
        )


class TestEntrypointFailFast:
    def test_main_py_refuses_hardened_start_without_token(self, tmp_path):
        """The real entrypoint must exit non-zero before binding any port."""
        env = dict(os.environ)
        env["SERVER_SECURITY_PROFILE"] = "hardened"
        env["SERVER_AUTH_TOKEN"] = ""
        proc = subprocess.run(
            [sys.executable, "main.py"],
            cwd=str(SERVER_DIR),
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert proc.returncode != 0, "hardened without token must not start"
        assert "SERVER_AUTH_TOKEN" in proc.stderr

    def test_main_py_refuses_hardened_with_private_webhook_flag(self, tmp_path):
        """ALLOW_PRIVATE_WEBHOOK_TARGETS=1 is legacy-only: hardened must fail fast."""
        env = dict(os.environ)
        env["SERVER_SECURITY_PROFILE"] = "hardened"
        env["SERVER_AUTH_TOKEN"] = "test-token"
        env["ALLOW_PRIVATE_WEBHOOK_TARGETS"] = "1"
        env["EVENT_DB_FILE"] = str(tmp_path / "events.db")
        env["WEB_PORT"] = "0"
        try:
            proc = subprocess.run(
                [sys.executable, "main.py"],
                cwd=str(SERVER_DIR),
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
        except subprocess.TimeoutExpired:
            pytest.fail(
                "main.py started serving instead of failing fast on "
                "ALLOW_PRIVATE_WEBHOOK_TARGETS under the hardened profile"
            )
        assert proc.returncode != 0, "hardened with private-webhook flag must not start"
        assert "ALLOW_PRIVATE_WEBHOOK_TARGETS" in proc.stderr


class TestProfileDependencyInjection:
    def test_controller_default_profile_is_legacy(self):
        # Handlers constructed directly (unit tests, no main.py) keep the
        # explicit legacy behaviour instead of silently hardening.
        assert ApiController.security_profile == "legacy"

    def test_config_carries_profile_for_di(self, config_factory):
        cfg = config_factory(SERVER_SECURITY_PROFILE="legacy")
        assert cfg.Config.SECURITY_PROFILE == "legacy"
        assert hasattr(cfg.Config, "SERVER_AUTH_TOKEN")
