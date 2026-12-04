"""The seal gate's node tests run under pytest so the estate's suite carries them (idp#9141)."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_seal_gate_node_suite():
    r = subprocess.run(
        ["node", "--test", str(ROOT / "tests/idp_seal_gate.test.mjs")],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert r.returncode == 0, r.stdout + r.stderr
