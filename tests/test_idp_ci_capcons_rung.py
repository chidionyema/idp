"""bin/idp-ci fast runs the capability-conservation test before a push (idp#9266).

#9265 withdrew two workflows and passed every pre-push rung; the opened PR then failed lane-tests on
test_no_capability_leaves_without_an_entry. The rung below is lifted out of bin/idp-ci and run
against a stub interpreter that passes or fails, so it is proved able to refuse.
"""

import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
IDP_CI = ROOT / "bin" / "idp-ci"
BASH = shutil.which("bash") or "/bin/bash"


def rung() -> str:
    text = IDP_CI.read_text()
    start = text.index("# 1c.7 capcons")
    end = text.index("# 1c.4 legion")
    return text[start:end]


def run_rung(tmp_path, rc: int, out: str):
    stub = tmp_path / "py"
    stub.write_text(f"#!/bin/sh\necho '{out}'\nexit {rc}\n")
    stub.chmod(0o755)
    script = f'say(){{ echo "$*"; }}; fail=0; IDP="{ROOT}"; MPY="{stub}"\n{rung()}\necho "fail=$fail"\n'
    return subprocess.run(
        [BASH, "-c", script], capture_output=True, text=True, check=False
    ).stdout


def test_a_passing_conservation_test_is_a_passing_rung(tmp_path):
    out = run_rung(tmp_path, 0, "3 passed in 0.13s")
    assert "ok    capcons  3 passed" in out and "fail=0" in out


def test_a_failing_conservation_test_refuses_the_push(tmp_path):
    out = run_rung(tmp_path, 1, "1 failed")
    assert "FAIL  capcons" in out and "capability-retirements.json" in out
    assert "fail=1" in out


def test_the_rung_names_the_real_test_and_is_not_path_scoped():
    text = rung()
    assert "tests/test_capabilities_are_conserved.py" in text
    # Unconditional: a removal is a property of the diff against the base, never of a path filter.
    assert "if [ -n" not in text.split("cap=$(")[0]
    assert (ROOT / "tests" / "test_capabilities_are_conserved.py").exists()
