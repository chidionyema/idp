"""A hung test must fail by name at a bound, not eat the 25-minute lane-tests job (idp#8905, #8821).

lane-tests installed pytest-timeout but set no bound, so the plugin never fired. Lanes that commit
catalog/estate-capability-registry.json selected eight registry readers, one of them stalled, and the
job was cancelled at 25 minutes with no failing test named and no verdict. The bound is one line in
pyproject.toml; this file reads that line the way pytest does and proves the reader rejects a file
without it.

    python3 tests/test_lane_tests_timeout_bound.py --optimus
prints `optimus.ci.lane_tests_unbounded_hang=<0|1>` for the pyproject.toml beside this file.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CEILING_S = (
    600  # the job is 25 minutes; several hangs must fit inside it, each one named
)


def bound_of(pyproject_text: str) -> int | None:
    """The per-test bound pytest will apply, in seconds, or None when a hang is unbounded.

    Read line by line, not with tomllib: the measure runs under whatever python3 the runner has.
    """
    in_section = False
    for line in pyproject_text.splitlines():
        stripped = line.split("#", 1)[0].strip()
        if stripped.startswith("["):
            in_section = stripped == "[tool.pytest.ini_options]"
            continue
        match = re.fullmatch(r"timeout\s*=\s*(\S+)", stripped)
        if in_section and match:
            try:
                value = int(float(match.group(1).strip("\"'")))
            except ValueError:
                return None
            return value if value > 0 else None
    return None


def unbounded(pyproject_text: str) -> int:
    bound = bound_of(pyproject_text)
    return 0 if bound is not None and bound <= CEILING_S else 1


def test_a_pyproject_without_a_bound_is_unbounded():
    assert unbounded('[tool.pytest.ini_options]\naddopts = "-q"\n') == 1


def test_a_zero_or_unreadable_bound_is_unbounded():
    assert unbounded("[tool.pytest.ini_options]\ntimeout = 0\n") == 1
    assert unbounded('[tool.pytest.ini_options]\ntimeout = "soon"\n') == 1


def test_a_bound_longer_than_the_job_can_hold_is_unbounded():
    assert unbounded(f"[tool.pytest.ini_options]\ntimeout = {CEILING_S + 1}\n") == 1


def test_a_real_bound_is_bounded():
    assert unbounded("[tool.pytest.ini_options]\ntimeout = 300\n") == 0


def test_the_repository_bounds_a_hung_test():
    assert unbounded((ROOT / "pyproject.toml").read_text(encoding="utf-8")) == 0


if __name__ == "__main__" and "--optimus" in sys.argv:
    text = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    print(f"optimus.ci.lane_tests_unbounded_hang={unbounded(text)}")
