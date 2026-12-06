"""Fail-closed wiring regression tests for the shared IDP fast gate.

These are structural falsifiers, not substitutes for real runner execution,
BDD proof evaluation or the estate's protected Greenlane admission.
"""

from __future__ import annotations

import unittest
from pathlib import Path

import yaml

WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/fast-gate.yml"
TOOLS = "      - uses: ./.github/actions/estate-tools\n"
GATE = "      - name: fast gate (all actors, fail closed)\n"
GH_ENV_BINDING = "          GH_TOKEN: ${{ github.token }}\n"
PYTHON_DEPS = "      - name: install Python gate dependencies\n"
COMMAND = "        run: IDP_CI_FAST=1 IDP_CI_BASE=$(git merge-base origin/main HEAD) bin/idp-ci"


def require_valid_gate(source: str) -> None:
    assert (
        "    permissions:\n      contents: read\n      pull-requests: read\n" in source
    ), "fast gate must use minimum read-only token permissions"
    assert "steps.actor.outputs.bot" not in source and "bot exemption" not in source, (
        "bot/agent authors must not receive a synthetic green check"
    )
    assert PYTHON_DEPS in source, (
        "Python gate dependencies must execute as a separate step"
    )
    assert (
        "      - name: prove fast-gate wiring with falsifying contract tests\n"
        in source
    ), "the workflow must actually execute its fail-closed structural falsifiers"
    tools = source.find(TOOLS)
    gate = source.find(GATE)
    command = source.find(COMMAND)
    assert 0 <= tools < gate < command, "pinned estate tools must run before bin/idp-ci"
    assert GATE + "        env:\n" + GH_ENV_BINDING in source, (
        "GH_TOKEN must be bound to the actual fast-gate step"
    )
    assert "      - name: python-strict (estate standard, one copy)\n" in source, (
        "the independent Python strict verifier must remain in the job"
    )


class FastGateWiringTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.source = WORKFLOW.read_text()

    def test_current_workflow(self) -> None:
        require_valid_gate(self.source)

    def test_negative_missing_pinned_tool(self) -> None:
        with self.assertRaises(AssertionError):
            require_valid_gate(self.source.replace(TOOLS, "", 1))

    def test_negative_tool_installed_after_gate(self) -> None:
        with self.assertRaises(AssertionError):
            require_valid_gate(
                self.source.replace(TOOLS, "", 1).replace(
                    COMMAND, COMMAND + "\n" + TOOLS.rstrip("\n"), 1
                )
            )

    def test_negative_missing_token(self) -> None:
        with self.assertRaises(AssertionError):
            require_valid_gate(self.source.replace(GH_ENV_BINDING, "", 1))

    def test_negative_bot_skip(self) -> None:
        with self.assertRaises(AssertionError):
            require_valid_gate(
                self.source.replace(
                    GATE, GATE + "        if: steps.actor.outputs.bot != '1'\n", 1
                )
            )

    def test_negative_unscoped_permissions(self) -> None:
        with self.assertRaises(AssertionError):
            require_valid_gate(
                self.source.replace(
                    "      pull-requests: read", "      pull-requests: write", 1
                )
            )

    def test_negative_missing_python_dependencies(self) -> None:
        with self.assertRaises(AssertionError):
            require_valid_gate(self.source.replace(PYTHON_DEPS, "", 1))


# Discover actual callers so retired workflows do not break unrelated releases.
# Retain explicit required callers to fail closed if any loses its gate.
CALLER_REFERENCE = "uses: ./.github/workflows/fast-gate.yml"
REQUIRED_CALLERS = {"ci.yml", "build-multiarch.yml", "submit-gate.yml"}
CALLERS = tuple(
    path for path in sorted(WORKFLOW.parent.glob("*.y*ml"))
    if path.name in REQUIRED_CALLERS or any(
        line.strip() == CALLER_REFERENCE for line in path.read_text().splitlines()
    )
)


def caller_permission_scope(source: str) -> tuple[dict, dict]:
    """Resolve the effective explicit permissions using GitHub's job override semantics."""
    workflow = yaml.load(source, Loader=yaml.BaseLoader)
    assert isinstance(workflow, dict) and isinstance(workflow.get("jobs"), dict)
    callers = [
        job for job in workflow["jobs"].values()
        if isinstance(job, dict) and job.get("uses") == "./.github/workflows/fast-gate.yml"
    ]
    assert len(callers) == 1, "expected one fast-gate reusable invocation"
    job = callers[0]
    return workflow, job if "permissions" in job else workflow


def require_caller_pr_read(source: str) -> None:
    """A reusable workflow cannot elevate the calling job's GITHUB_TOKEN."""
    _, scope = caller_permission_scope(source)
    assert scope.get("permissions") == {"contents": "read", "pull-requests": "read"}, (
        "fast-gate caller must explicitly grant only contents and pull-requests read"
    )


class FastGateCallerPermissionTests(unittest.TestCase):
    def test_required_callers_exist(self) -> None:
        self.assertTrue(REQUIRED_CALLERS <= {path.name for path in CALLERS})

    def test_all_real_callers_grant_pr_read(self) -> None:
        for path in CALLERS:
            with self.subTest(caller=path.name):
                require_caller_pr_read(path.read_text())

    def test_all_callers_fail_without_pr_read(self) -> None:
        for path in CALLERS:
            with self.subTest(caller=path.name):
                workflow, scope = caller_permission_scope(path.read_text())
                del scope["permissions"]["pull-requests"]
                with self.assertRaises(AssertionError):
                    require_caller_pr_read(yaml.safe_dump(workflow))

    def test_all_callers_fail_if_pr_read_is_write(self) -> None:
        for path in CALLERS:
            with self.subTest(caller=path.name):
                workflow, scope = caller_permission_scope(path.read_text())
                scope["permissions"]["pull-requests"] = "write"
                with self.assertRaises(AssertionError):
                    require_caller_pr_read(yaml.safe_dump(workflow))

    def test_job_override_cannot_inherit_missing_permission(self) -> None:
        source = """
permissions:
  contents: read
  pull-requests: read
jobs:
  gate:
    permissions:
      contents: read
    uses: ./.github/workflows/fast-gate.yml
"""
        with self.assertRaises(AssertionError):
            require_caller_pr_read(source)


if __name__ == "__main__":
    unittest.main()
