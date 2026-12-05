"""CI binding for the concierge edge responder's node tests (idp#9220).

platform/concierge-edge/test/mum.test.ts landed with the responder and no workflow, idp-ci step or
tests/ wrapper ran it: tests/test_every_test_file_has_a_runner.py found it unbound and turned main's
lane-tests red for every lane after it. A test that never runs is a declared capability, not an
operating one. CI already runs tests/*.py, so this runs the node file and holds its counts. A run
that executes nothing reads as every test failing, never as zero.

    python3 tests/test_concierge_edge_node.py --optimus   ->  optimus.concierge_edge.node_tests_failing <n>
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / "platform" / "concierge-edge"
SUITE = PACKAGE / "test" / "mum.test.ts"
# The six tests the file holds today. Raising this number is how a new test becomes required.
REQUIRED = 6


def _run() -> tuple[int, int]:
    out = subprocess.run(  # noqa: S603
        ["node", "--experimental-strip-types", "--test", str(SUITE)],  # noqa: S607
        capture_output=True,
        text=True,
        timeout=90,
        check=False,
        cwd=PACKAGE,
    ).stdout
    passed = re.search(r"^# pass (\d+)$", out, re.M)
    failed = re.search(r"^# fail (\d+)$", out, re.M)
    return (
        int(passed.group(1)) if passed else 0,
        int(failed.group(1)) if failed else REQUIRED,
    )


def test_the_concierge_edge_tests_all_pass() -> None:
    passed, failed = _run()
    assert failed == 0, f"{failed} concierge-edge test(s) failed"
    assert passed >= REQUIRED, f"only {passed} of {REQUIRED} concierge-edge tests ran"


if __name__ == "__main__" and "--optimus" in sys.argv:
    p, f = _run()
    print(f"optimus.concierge_edge.node_tests_failing {max(f, REQUIRED - p)}")
