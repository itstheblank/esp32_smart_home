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
