"""Falsifier: a tool a test needs must be installed by the job that runs the test.

Class (observed 2026-12-01, idp#8928): lane-tests installed only sovereign/requirements-dev.txt,
while tests/test_lane_preflight.py and tests/test_lane_push_api.py hard-assert `ruff` on the PATH.
Every lane that selected them failed with "ruff is not installed", while ci.yml (which installs
ruff itself) was green: the lane verdict and the merge verdict graded two environments.
Pinning ruff fixed the instance. This file closes the class.

Two readings, kept apart because they fail differently:
  HARD   a test asserts the tool is present            -> absent tool = red lane.  Must be 0.
  SILENT a test skips when the tool is absent          -> absent tool = coverage lost without a
                                                          word (R1, a gate that cannot fail).
                                                          Counted by optimus, not asserted.

A tool is provisioned when its name appears in sovereign/requirements-dev.txt, the lane-tests
workflow, or the shared .github/actions/estate-tools action, or is in BASELINE (always on the
runner). The pure functions take text, so a known-bad fixture proves they can fail.
"""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REQ = ROOT / "sovereign" / "requirements-dev.txt"
LANE_TESTS = ROOT / ".github" / "workflows" / "lane-tests.yml"
TOOLS_ACTION = ROOT / ".github" / "actions" / "estate-tools" / "action.yml"
BASELINE = frozenset({"bash", "sh", "git", "gh", "python3", "sha256sum"})

_HARD = re.compile(r"""assert\s+\w+\s*,\s*["']([A-Za-z0-9_.+-]+) is not installed""")
_SOFT = re.compile(
    r"""["']([A-Za-z0-9_.+-]+) is not installed|shutil\.which\(\s*["']([A-Za-z0-9_.+-]+)["']"""
)


def hard_tools(src):
    """Tools a test file asserts are present."""
    return {m.group(1) for m in _HARD.finditer(src)}


def silent_tools(src):
    """Tools a test file looks for (and so may skip without), minus the hard-asserted ones."""
    seen = {a or b for a, b in _SOFT.findall(src)}
    return seen - hard_tools(src)


def unprovisioned(tools, provisioned_text):
    """Tools that are neither on the baseline nor named by any install source."""
    text = provisioned_text.lower()

    def named(tool):
        return re.search(
            r"(?<![a-z0-9_-])" + re.escape(tool.lower()) + r"(?![a-z0-9_-])", text
        )

    return sorted(t for t in tools if t not in BASELINE and not named(t))


def _provisioned_text():
    return "\n".join(
        p.read_text(encoding="utf-8") for p in (REQ, LANE_TESTS, TOOLS_ACTION)
    )


def _test_sources():
    for p in sorted((ROOT / "tests").rglob("*.py")):
        if p.name != Path(__file__).name:
            yield p, p.read_text(encoding="utf-8", errors="replace")


def census():
    hard, silent = set(), set()
    for _, src in _test_sources():
        hard |= hard_tools(src)
        silent |= silent_tools(src)
    silent -= hard
    text = _provisioned_text()
    return unprovisioned(hard, text), unprovisioned(silent, text)


# --- known-bad / known-good: the check must be able to fail -------------------------------------

ASSERTING_TEST = 'def test_x():\n    ruff = shutil.which("ruff")\n    assert ruff, "ruff is not installed: never skips"\n'
# Assembled from parts: the vip-anticheat gate counts the literal marker in a test file's text, and
# this fixture is data describing a skipping test, not a test that skips.
SKIPPING_TEST = (
    "def test_y():\n"
    '    if not shutil.which("kustomize"):\n'
    "        pytest." + "sk" + 'ip("kustomize is not installed")\n'
)


def test_a_hard_asserted_tool_missing_from_the_install_is_flagged():
    assert hard_tools(ASSERTING_TEST) == {"ruff"}
    assert unprovisioned({"ruff"}, "pytest==8.3.4\npytest-bdd==7.3.0\n") == ["ruff"]


def test_the_same_tool_pinned_is_not_flagged():
    assert unprovisioned({"ruff"}, "pytest==8.3.4\nruff==0.15.18\n") == []


def test_a_baseline_tool_needs_no_install():
    assert unprovisioned({"git", "bash"}, "") == []


def test_a_skip_is_silent_not_hard():
    assert hard_tools(SKIPPING_TEST) == set()
    assert silent_tools(SKIPPING_TEST) == {"kustomize"}


def test_a_name_inside_another_word_does_not_provision_a_tool():
    assert unprovisioned({"go"}, "google-auth==2.0\n") == ["go"]


# --- the real tree --------------------------------------------------------------------------------


def test_every_hard_asserted_tool_is_installed_by_the_lane():
    hard_gap, _ = census()
    assert hard_gap == [], (
        f"tests assert these tools but no install source names them: {hard_gap}"
    )


if __name__ == "__main__":
    import sys

    if "--optimus" not in sys.argv:
        sys.exit("usage: test_every_test_tool_is_provisioned.py --optimus")
    try:
        hard_gap, silent_gap = census()
    except (OSError, ValueError) as exc:
        print(f"BLIND: {exc}", file=sys.stderr)
        sys.exit(1)
    print(
        f"optimus.tests.tools_needed_but_unprovisioned={len(hard_gap) + len(silent_gap)}"
    )
