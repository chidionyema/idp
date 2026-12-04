"""A founder approval survives a refresh that merges main in (idp#9221).

The node tests in platform/founder-passkey/freeze-check.test.mjs build a real git history; this runs
them where the repository's tests run.
"""

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_the_freeze_check_node_tests_pass():
    done = subprocess.run(
        ["node", "--test", "platform/founder-passkey/freeze-check.test.mjs"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=90,
    )
    assert done.returncode == 0, done.stdout[-1500:] + done.stderr[-500:]
    assert "F6b a refresh that merges main in" in done.stdout
