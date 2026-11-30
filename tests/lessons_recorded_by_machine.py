"""Optimus measure: 1 when the Greenlane records a lane's lesson with no agent involved.

    python3 tests/lessons_recorded_by_machine.py
        -> optimus.greenlane.lessons_recorded_without_an_agent=<0|1>   (main 064bf0a0: 0, idp#6161: 1)

Founder, 2026-11-30: "i dont want anything risked in agents to forget". Runs the real round trip of
tests/test_greenlane_lessons.py against a throwaway bare origin: a lane whose first commit failed a
check and whose second fixed it lands, and exactly one lesson must appear on refs/greenlane/lessons;
replaying the landing must add nothing, and an all-green landing must still create the ref. Prints 0
on code without greenlane/lessons.py or when any step fails, and never needs a network or a secret.
"""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))


class _Chdir:
    """Just enough of the test fixture's monkeypatch for the two round-trip cases."""

    def chdir(self, path: Path) -> None:
        os.chdir(path)


def measure() -> int:
    try:
        import test_greenlane_lessons as cases  # noqa: PLC0415 - absent on main is a 0, not a crash
    except ImportError:
        return 0
    home = os.getcwd()
    try:
        for case in (
            cases.test_record_writes_the_ref_on_origin_once,
            cases.test_an_all_green_landing_still_creates_the_ref_once,
        ):
            with tempfile.TemporaryDirectory() as tmp:
                try:
                    case(Path(tmp), _Chdir())
                finally:
                    os.chdir(home)  # leave the temp dir before it is deleted
    except Exception:  # noqa: BLE001 - any failed step is a 0
        return 0
    return 1


if __name__ == "__main__":
    print(f"optimus.greenlane.lessons_recorded_without_an_agent={measure()}")
