"""bin/debug-packs --check runs where pull requests are graded (idp#9137).

The validator existed and no CI job ran it, so main carried packs with a status it refuses
('active', DBG-043/044) and every lane that copied the shape inherited the violation. Here it is
a test in tests/, which the PR path runs (bin/idp-ci pr-tests rung, idp#9130).
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def test_every_debug_pack_meets_the_validators_contract():
    done = subprocess.run(  # noqa: S603
        [sys.executable, str(REPO / "bin/debug-packs"), "--check"],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert done.returncode == 0, done.stdout + done.stderr
