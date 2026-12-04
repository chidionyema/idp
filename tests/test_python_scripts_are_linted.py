"""Every Python script is linted, including the ones with no `.py` suffix (idp#9125).

`ruff check .` discovers files by extension, so the estate's extensionless Python tools in bin/
and scripts/ (357 of them, measured 2026-12-03) were never linted by any gate. A merge left
bin/claim-gate with two byte-identical `def renewer` blocks -- the first one dead -- and nothing
saw it. This test runs the pyproject rule set plus F811 (a redefined name) over every tracked
file whose shebang names python, so the class is caught where it starts.

    python3 tests/test_python_scripts_are_linted.py --optimus
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
RULES = "E9,F63,F7,F82,F811"


def python_scripts() -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "bin/", "scripts/"],
        cwd=REPO,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    found = []
    for rel in out:
        path = REPO / rel
        if path.suffix or "Dockerfile" in path.name or not path.is_file():
            continue
        try:
            first = path.open("rb").readline()
        except OSError:
            continue
        if first.startswith(b"#!") and b"python" in first:
            found.append(rel)
    return found


def violations() -> list[str]:
    ruff = shutil.which("ruff")
    if ruff is None:
        pytest.skip("ruff is not installed")
    scripts = python_scripts()
    r = subprocess.run(
        [ruff, "check", "--isolated", "--select", RULES, "--output-format", "concise"]
        + scripts,
        cwd=REPO,
        capture_output=True,
        text=True,
    )
    return [
        line
        for line in r.stdout.splitlines()
        if line and not line.startswith(("Found", "[", "All checks passed"))
    ]


def test_there_are_extensionless_python_scripts_to_lint():
    # If discovery breaks, the real test below would pass by grading nothing.
    assert len(python_scripts()) > 100


def test_no_extensionless_python_script_breaks_the_rule_set():
    bad = violations()
    assert bad == [], "\n".join(bad)


if __name__ == "__main__" and "--optimus" in sys.argv:
    print(f"optimus.lint.unlinted_script_violations {len(violations())}")
