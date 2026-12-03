"""CI binding for the Cloudflare token lease controller's node falsifiers (idp#9114, #9126).

tests/test_cf_token_conservation.mjs was written with the controller and no workflow ran it: a
falsifier that never runs is a declared capability, not an operating one. CI already runs
tests/*.py, so this runs the node file and holds its counts. A run that executes nothing reads as
every falsifier failing, never as zero.

    python3 tests/test_cf_token_lease_node.py --optimus   ->  optimus.cloudflare.token_lease_falsifiers_failing <n>
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SUITE = ROOT / "tests" / "test_cf_token_conservation.mjs"
# Ownership, atomic admission, two unknown-outcome cases, refused list, bounded timeout, plus the
# four original adversarial cases. Raising this number is how a new falsifier becomes required.
REQUIRED = 10


def _run() -> tuple[int, int]:
    out = subprocess.run(  # noqa: S603
        ["node", "--test", str(SUITE)],  # noqa: S607
        capture_output=True,
        text=True,
        timeout=90,
        check=False,
        cwd=ROOT,
    ).stdout
    passed = re.search(r"^# pass (\d+)$", out, re.M)
    failed = re.search(r"^# fail (\d+)$", out, re.M)
    return (
        int(passed.group(1)) if passed else 0,
        int(failed.group(1)) if failed else REQUIRED,
    )


def test_the_lease_controller_falsifiers_all_pass() -> None:
    passed, failed = _run()
    assert failed == 0, f"{failed} lease falsifier(s) failed"
    assert passed >= REQUIRED, f"only {passed} of {REQUIRED} lease falsifiers ran"


if __name__ == "__main__" and "--optimus" in sys.argv:
    p, f = _run()
    print(f"optimus.cloudflare.token_lease_falsifiers_failing {max(f, REQUIRED - p)}")
