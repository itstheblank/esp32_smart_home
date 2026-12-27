"""Phase 5I (Task I1) — CI security scanning structural tests.

Verifies the CI security surface described in
plans/phase-5-security-hardening.md (Phase I, lines 242-253):

- .github/workflows/security.yml parses as valid YAML and enforces the
  read-only top-level permissions, the gitleaks / pip-audit / pnpm audit /
  trivy jobs, and the CodeQL matrix with its scoped write permission.
- .github/dependabot.yml pins all four ecosystems (pip, npm, docker ×2,
  github-actions).
- .github/workflows/core-ci.yml and repo-ci.yml compile every shipped
  firmware env, including the Phase 5H secure (TLS) and OTA envs.

Everything is parsed with PyYAML (not regex-only) so a malformed workflow
fails loudly here instead of silently at the next push.
"""

import pytest
import yaml

REPO_ROOT = __import__("pathlib").Path(__file__).resolve().parents[2]

SECURITY_WORKFLOW = REPO_ROOT / ".github" / "workflows" / "security.yml"
DEPENDABOT_FILE = REPO_ROOT / ".github" / "dependabot.yml"
CORE_CI_FILE = REPO_ROOT / ".github" / "workflows" / "core-ci.yml"
REPO_CI_FILE = REPO_ROOT / ".github" / "workflows" / "repo-ci.yml"

SECURITY_DOCS = [
    REPO_ROOT / "docs" / "security" / "threat-model.md",
    REPO_ROOT / "docs" / "security" / "runbook.md",
    REPO_ROOT / "docs" / "security" / "checklist.md",
]

FIRMWARE_BUILD_ENVS = ("wt32-eth01", "wt32-eth01-secure", "wt32-eth01-ota")


class _UniqueKeyLoader(yaml.SafeLoader):
    """SafeLoader that rejects duplicate mapping keys.

    GitHub Actions silently overrides duplicate YAML keys (last wins), which
    can drop a security-critical block (e.g. a second `permissions:` key).
    Parsing must fail loudly here instead.
    """


def _construct_mapping_unique(loader, node, deep=False):
    mapping = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in mapping:
            raise yaml.constructor.ConstructorError(
                None, None, f"duplicate mapping key {key!r} in workflow YAML",
                key_node.start_mark,
            )
        mapping[key] = loader.construct_object(value_node, deep=deep)
    return mapping


# Override only the mapping constructor of our subclass (never patch the
# global SafeConstructor — other test modules must keep the default loader).
_UniqueKeyLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_mapping_unique
)


def _load_yaml(path):
    assert path.is_file(), f"{path.relative_to(REPO_ROOT)} must exist"
    with path.open(encoding="utf-8") as fh:
        return yaml.load(fh, Loader=_UniqueKeyLoader)


def _workflow_triggers(doc):
    # YAML 1.1: the bare key `on:` parses as boolean True under PyYAML.
    return doc.get("on", doc.get(True))


def _steps_text(doc, job_name):
    steps = doc["jobs"][job_name]["steps"]
    parts = []
    for step in steps:
        for key in ("run", "uses", "name"):
            if key in step:
                parts.append(str(step[key]))
    return "\n".join(parts)


# ---------------------------------------------------------------------------
# security.yml — the scanning workflow itself
# ---------------------------------------------------------------------------


class TestSecurityWorkflow:
    """Task I1: .github/workflows/security.yml structural contract."""

    @pytest.fixture(autouse=True)
    def _doc(self):
        self.doc = _load_yaml(SECURITY_WORKFLOW)
        self.jobs = self.doc["jobs"]

    def test_parses_with_expected_jobs(self):
        assert set(self.jobs) == {"gitleaks", "pip-audit", "pnpm-audit", "trivy", "codeql"}

    def test_top_level_permissions_are_read_only(self):
        assert self.doc["permissions"] == {"contents": "read"}

    def test_runs_on_push_pr_and_weekly_schedule(self):
        triggers = _workflow_triggers(self.doc)
        assert "push" in triggers and "pull_request" in triggers
        crons = [item["cron"] for item in triggers["schedule"]]
        assert crons and all(" " in c and len(c.split()) == 5 for c in crons)

    def test_gitleaks_scans_full_history_with_official_action(self):
        text = _steps_text(self.doc, "gitleaks")
        assert "fetch-depth: 0" in text or any(
            str(step.get("with", {}).get("fetch-depth")) == "0"
            for step in self.jobs["gitleaks"]["steps"]
        )
        assert "gitleaks/gitleaks-action@v3" in text or "gitleaks/gitleaks-action@v2" in text

    def test_pip_audit_installs_both_requirement_files(self):
        text = _steps_text(self.doc, "pip-audit")
        assert "server/requirements.txt" in text
        assert "server/requirements-dev.txt" in text
        assert "pip-audit" in text

    def test_pnpm_audit_fails_on_high_severity(self):
        text = _steps_text(self.doc, "pnpm-audit")
        assert "pnpm audit --prod --audit-level=high" in text

    def test_trivy_fs_scan_enforces_vuln_misconfig(self):
        for step in self.jobs["trivy"]["steps"]:
            with_map = step.get("with", {})
            if with_map.get("scan-type") == "fs":
                assert with_map.get("scanners") == "vuln,misconfig"
                assert str(with_map.get("exit-code")) == "1"
                assert with_map.get("severity") == "CRITICAL,HIGH"
                return
        raise AssertionError("trivy job must contain an fs scan with vuln,misconfig")

    def test_trivy_action_ref_is_v_prefixed(self):
        """trivy-action refs must use a v-prefixed tag (tags are `vX.Y.Z`)."""
        for step in self.jobs["trivy"]["steps"]:
            uses = step.get("uses", "")
            if uses.startswith("aquasecurity/trivy-action@"):
                ref = uses.split("@", 1)[1]
                assert ref.startswith("v"), (
                    f"trivy-action ref {ref!r} must have a v prefix"
                )

    def test_trivy_action_release_resolves_on_github(self):
        """trivy-action v0.28.0-v0.30.0 are uninstallable: their composite
        steps pin `aquasecurity/setup-trivy@v0.2.1`/`@v0.2.2`, tags deleted
        upstream, so the job dies at 'Set up job' before any scan runs.
        v0.31.0+ pin setup-trivy by commit SHA and resolve."""
        known_good = {
            "v0.31.0", "v0.32.0", "v0.33.0", "v0.33.1",
            "v0.34.0", "v0.35.0", "v0.36.0",
        }
        for step in self.jobs["trivy"]["steps"]:
            uses = step.get("uses", "")
            if uses.startswith("aquasecurity/trivy-action@"):
                ref = uses.split("@", 1)[1]
                assert ref in known_good, (
                    f"trivy-action {ref!r} must be a release whose nested "
                    f"aquasecurity/setup-trivy dependency resolves; use one "
                    f"of {sorted(known_good)}"
                )

    def test_trivy_scans_both_compose_images(self):
        text = _steps_text(self.doc, "trivy")
        assert "docker compose build" in text, "images must be built before scanning"
        image_refs = [
            step["with"]["image-ref"]
            for step in self.jobs["trivy"]["steps"]
            if "image-ref" in step.get("with", {})
        ]
        assert "smart-home-emqx:6.2.4" in image_refs, "broker image must be scanned"
        assert "smart-home-web-server:latest" in image_refs, "web server image must be scanned"

    def test_codeql_matrix_and_scoped_permissions(self):
        codeql = self.jobs["codeql"]
        assert codeql["permissions"] == {
            "actions": "read",
            "contents": "read",
            "security-events": "write",
        }
        assert set(codeql["strategy"]["matrix"]["language"]) == {
            "python",
            "javascript-typescript",
        }
        triggers = _workflow_triggers(self.doc)
        # Weekly cron covers scheduled analysis; the `if:` gate keeps CodeQL
        # to PRs/schedule among the workflow's triggers.
        assert codeql["if"], "codeql job must gate its trigger events explicitly"

    def test_no_hardcoded_secrets_in_workflow(self):
        text = SECURITY_WORKFLOW.read_text(encoding="utf-8")
        for marker in ("ghp_", "github_pat_", "AKIA", "BEGIN RSA PRIVATE KEY"):
            assert marker not in text, f"workflow must not embed {marker!r}"
        # Secrets only via the expressions context.
        assert "${{ secrets." in text


# ---------------------------------------------------------------------------
# Root Dockerfile — Trivy DS-0002 / DS-0031 regressions
# ---------------------------------------------------------------------------

ROOT_DOCKERFILE = REPO_ROOT / "Dockerfile"


def _dockerfile_directives(text):
    """Return effective (non-comment, non-empty) directive lines."""
    return [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]


class TestRootDockerfileHardening:
    """Trivy findings DS-0002 / DS-0031 stay fixed in the root Dockerfile."""

    def test_dockerfile_exists(self):
        assert ROOT_DOCKERFILE.is_file()

    def test_declares_non_root_user(self):
        directives = _dockerfile_directives(
            ROOT_DOCKERFILE.read_text(encoding="utf-8")
        )
        user_lines = [
            line for line in directives if line.upper().startswith("USER ")
        ]
        assert user_lines, "root Dockerfile must declare a USER directive"
        assert "USER emqx" in user_lines, (
            "root Dockerfile must run as the non-root 'emqx' user"
        )

    def test_no_env_or_arg_auth_enabled_directive(self):
        for line in _dockerfile_directives(
            ROOT_DOCKERFILE.read_text(encoding="utf-8")
        ):
            upper = line.upper()
            assert not (
                (upper.startswith("ENV ") or upper.startswith("ARG "))
                and "EMQX_AUTH_ENABLED" in upper
            ), f"auth policy belongs in docker-compose.yml/entrypoint.sh, not: {line!r}"


# ---------------------------------------------------------------------------
# dependabot.yml — dependency update automation
# ---------------------------------------------------------------------------


class TestDependabotConfig:
    """Task I1: .github/dependabot.yml covers every ecosystem in the repo."""

    REQUIRED_ECOSYSTEMS = {
        "pip": {"/server"},
        "npm": {"/mobile"},
        "docker": {"/", "/server"},
        "github-actions": {"/"},
    }

    def test_parses_and_pins_version_2(self):
        doc = _load_yaml(DEPENDABOT_FILE)
        assert doc["version"] == 2

    def test_covers_all_ecosystems_and_directories(self):
        doc = _load_yaml(DEPENDABOT_FILE)
        seen = {}
        for update in doc["updates"]:
            seen.setdefault(update["package-ecosystem"], set()).add(update["directory"])
        for ecosystem, directories in self.REQUIRED_ECOSYSTEMS.items():
            assert seen.get(ecosystem), f"dependabot must cover ecosystem {ecosystem!r}"
            assert directories <= seen[ecosystem], (
                f"ecosystem {ecosystem!r} must watch directories {sorted(directories)}"
            )

    def test_updates_are_scheduled(self):
        doc = _load_yaml(DEPENDABOT_FILE)
        for update in doc["updates"]:
            assert update["schedule"]["interval"] in {"daily", "weekly", "monthly"}


# ---------------------------------------------------------------------------
# core-ci.yml / repo-ci.yml — firmware envs & accurate test steps
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "workflow_file,job_name",
    [(CORE_CI_FILE, "firmware"), (REPO_CI_FILE, "firmware-check")],
    ids=["core-ci", "repo-ci"],
)
class TestFirmwareEnvsInCI:
    """Every shipped firmware env (incl. Phase 5H secure/OTA) must build in CI."""

    def test_firmware_job_builds_all_envs(self, workflow_file, job_name):
        doc = _load_yaml(workflow_file)
        text = _steps_text(doc, job_name)
        for env in FIRMWARE_BUILD_ENVS:
            assert f"-e {env}" in text, (
                f"{workflow_file.name} firmware job must compile {env}"
            )

    def test_workflow_enforces_read_only_permissions(self, workflow_file, job_name):
        doc = _load_yaml(workflow_file)
        assert doc["permissions"] == {"contents": "read"}


class TestCoreCIStepsStayAccurate:
    """The server pytest and native-firmware steps must mirror the real suites."""

    def test_core_ci_runs_pytest_server_tests(self):
        doc = _load_yaml(CORE_CI_FILE)
        text = _steps_text(doc, "server-tests")
        assert "pytest server/tests" in text
        assert "python -m unittest discover -s server/tests" not in text, (
            "server suite runs under pytest, not unittest discover"
        )

    def test_core_ci_installs_real_requirement_files(self):
        doc = _load_yaml(CORE_CI_FILE)
        text = _steps_text(doc, "server-tests")
        assert "server/requirements.txt" in text
        assert "server/requirements-dev.txt" in text

    def test_core_ci_runs_native_tests(self):
        doc = _load_yaml(CORE_CI_FILE)
        assert "pio test -e native" in _steps_text(doc, "firmware")


# ---------------------------------------------------------------------------
# Security docs (Task I2) exist and carry the required content
# ---------------------------------------------------------------------------


class TestSecurityDocs:
    """threat-model.md / runbook.md / checklist.md ship the Task I2 content."""

    def test_all_security_docs_exist(self):
        for path in SECURITY_DOCS:
            assert path.is_file(), f"{path.relative_to(REPO_ROOT)} must exist"

    @pytest.mark.parametrize(
        "doc_name,needles",
        [
            ("threat-model.md", ("T1", "T7", "E1", "E14", "residual", "MIFARE", "OTA", "legacy")),
            ("runbook.md", ("gen-certs.sh", "audit_events", "/api/audit", "legacy", "EMQX_SERVER_PASSWORD")),
            ("checklist.md", ("8883", "8443", "gitleaks", "pip-audit", "pnpm audit", "trivy", "dependabot", "wt32-eth01-secure")),
        ],
    )
    def test_doc_covers_required_topics(self, doc_name, needles):
        text = (REPO_ROOT / "docs" / "security" / doc_name).read_text(encoding="utf-8")
        for needle in needles:
            assert needle in text, f"docs/security/{doc_name} must mention {needle!r}"

    def test_tdd_workflow_doc_recommends_pytest_for_server(self):
        text = (REPO_ROOT / "docs" / "testing" / "TDD-WORKFLOW.md").read_text(encoding="utf-8")
        assert "python -m unittest discover -s server/tests" not in text, (
            "TDD-WORKFLOW.md must stop recommending unittest discover for server/tests"
        )
        assert "pytest server/tests" in text

    def test_readme_documents_secure_quickstart(self):
        text = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        for needle in (
            "cp .env.example .env",
            "./scripts/gen-certs.sh",
            "docker compose up -d",
            "https://localhost:8443",
        ):
            assert needle in text, f"README.md secure quickstart must include {needle!r}"
