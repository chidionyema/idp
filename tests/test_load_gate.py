"""The load gate, proven: it refuses a drowning box and admits a healthy one.

    pytest tests/test_load_gate.py

The gate decides whether this machine may run the estate's own jobs. It lived only as a
hand-installed file outside version control, so nothing in the repository could show what
it does, and nothing could prove it. These tests read the repository's bytes and pin the
behaviour the founder depends on:

  * a load above the threshold (12, one-minute average) refuses, with exit 75;
  * a load at or below the threshold admits;
  * the swap floor is kept: free swap under 500MB refuses even on a quiet box;
  * a box that cannot be measured is admitted, because a missing reading must never
    disable the fleet;
  * the threshold is overridable by the environment, and the default is 12;
  * the bytes in the repository are the bytes that run on the machine.

Every measurement here is deterministic: the gate resolves sysctl through PATH, so the
test puts a shim ahead of the real one and the host's own load never enters the verdict.
"""

from __future__ import annotations

import hashlib
import os
import subprocess
from pathlib import Path

import pytest

IDP = Path(__file__).resolve().parent.parent
GATE = IDP / "bin" / "load-gate"
INSTALLED = Path(os.path.expanduser("~/.estate/bin/load-gate"))

REFUSED = 75  # EX_TEMPFAIL: skipped, not failed


def _shim(tmp_path: Path, load: str | None, swap_free: str | None) -> Path:
    """A sysctl that answers what this test says, ahead of the real one on PATH."""
    d = tmp_path / "shim"
    d.mkdir(exist_ok=True)
    s = d / "sysctl"
    if load is None:
        load_case = "  vm.loadavg) exit 1 ;;"
    else:
        load_case = '  vm.loadavg) echo "{ %s 1.00 1.00 }" ;;' % load
    if swap_free is None:
        swap_case = "  vm.swapusage) exit 1 ;;"
    else:
        swap_case = (
            '  vm.swapusage) echo "total = 3072.00M  used = 1200.00M  free = %sM" ;;'
            % swap_free
        )
    s.write_text(
        "#!/bin/sh\n"
        'case "$2" in\n'
        "%s\n"
        "%s\n"
        "  *) exit 1 ;;\n"
        "esac\n" % (load_case, swap_case)
    )
    s.chmod(0o755)
    return d


def _run(tmp_path: Path, load: str | None, swap_free: str | None = "1872.00", **env):
    d = _shim(tmp_path, load, swap_free)
    e = dict(os.environ)
    e["PATH"] = str(d) + os.pathsep + e.get("PATH", "")
    e["ESTATE_LOAD_GATE_LOG"] = str(tmp_path / "load-gate.log")
    e.update(env)
    return subprocess.run(
        [str(GATE)], capture_output=True, text=True, env=e, timeout=30, check=False
    )


def _log(tmp_path: Path) -> str:
    p = tmp_path / "load-gate.log"
    return p.read_text() if p.is_file() else ""


def test_the_gate_refuses_a_drowning_box(tmp_path):
    """The one thing the gate exists for: load above 12 means no."""
    proc = _run(tmp_path, "20.00")
    assert proc.returncode == REFUSED
    log = _log(tmp_path)
    assert "skip" in log
    assert "load=20.00 > 12" in log


def test_the_gate_admits_a_healthy_box(tmp_path):
    proc = _run(tmp_path, "5.00")
    assert proc.returncode == 0
    assert "skip" not in _log(tmp_path)


def test_the_default_threshold_is_twelve(tmp_path):
    """Twelve is allowed; above twelve is not. The threshold is not a suggestion."""
    assert _run(tmp_path, "12.00").returncode == 0
    assert _run(tmp_path, "12.01").returncode == REFUSED


def test_the_threshold_is_overridable(tmp_path):
    """An operator can move the line, but only by saying so in the environment."""
    proc = _run(tmp_path, "20.00", ESTATE_LOAD_MAX="100")
    assert proc.returncode == 0


def test_the_swap_floor_is_kept(tmp_path):
    """Free swap under 500MB refuses, even on a quiet box."""
    proc = _run(tmp_path, "5.00", swap_free="100.00")
    assert proc.returncode == REFUSED
    assert "swap free=100.00MB < 500MB" in _log(tmp_path)


def test_a_box_that_cannot_be_measured_is_admitted(tmp_path):
    """No reading is not a drowning box: a missing measurement must not disable the fleet."""
    proc = _run(tmp_path, None)
    assert proc.returncode == 0
    assert "no load reading, allowing" in _log(tmp_path)


def test_the_gate_in_the_repository_is_the_gate_that_runs():
    """No drift: what is reviewed is what runs, byte for byte."""
    if not INSTALLED.is_file():
        pytest.skip("no installed gate on this machine")
    assert (
        hashlib.sha256(GATE.read_bytes()).hexdigest()
        == hashlib.sha256(INSTALLED.read_bytes()).hexdigest()
    )
