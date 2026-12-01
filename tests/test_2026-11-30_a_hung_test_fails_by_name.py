"""A hung test fails by name; it never hangs the lane (2026-11-30).

Measured: lane-tests runs 46441035397, 46442155277, 46432770104 and 46445242858 printed dots,
then nothing for 12-25 minutes until the job was cancelled, and the annotation step could only
say "no pytest summary line | 0 failing test(s)". bin/idp-tests-for now gives every selected test
a ceiling whenever pytest-timeout (pinned in sovereign/requirements-dev.txt) is installed.
"""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SELECTOR = (ROOT / "bin" / "idp-tests-for").read_text(encoding="utf-8")


def test_every_selected_test_gets_a_ceiling_before_pytest_runs():
    guard = SELECTOR.index("import pytest_timeout")
    ceiling = SELECTOR.index("--timeout=${TESTS_FOR_TIMEOUT_S:-180}")
    runs = [m.start() for m in re.finditer(r'"\$py" -m pytest -q \$workers', SELECTOR)]
    assert len(runs) == 2, "both the root and the sovereign invocation carry $workers"
    assert guard < ceiling < min(runs)
    assert "--timeout-method=thread" in SELECTOR, "the hung stack must land in the log"


def test_the_plugin_the_ceiling_needs_is_pinned_where_ci_installs_it():
    reqs = (ROOT / "sovereign" / "requirements-dev.txt").read_text(encoding="utf-8")
    assert re.search(r"^pytest-timeout==\d", reqs, re.M)
    wf = (ROOT / ".github" / "workflows" / "lane-tests.yml").read_text(encoding="utf-8")
    assert "sovereign/requirements-dev.txt" in wf and "bin/idp-tests-for" in wf
