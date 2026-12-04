"""A host without the pinned ruff hands its commit to the gate that has it (idp#8719).

2026-11-28 and again 2026-12-04: an agent on a host with ruff 0.16.9 finished tested work and
could not create the commit: .githooks/pre-commit ran bin/idp-ci --fix, which refused every ruff
but 0.15.18, so the submit door built for exactly this host (idp#8304) never received the work.
Verification is not removed, it is placed where the pin is: submit-gate runs fast-gate.yml, which
installs ruff==0.15.18 and grades the exact commit before anything is promoted. These falsifiers
pin both halves: the host defers (named, never a pass), and the cloud gate it defers to holds.
"""

from __future__ import annotations

import importlib.util
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
UGLY = "def add(a,b):\n    return a+b\n"


def fake_ruff(tmp_path: Path, version: str) -> Path:
    bindir = tmp_path / "fakebin"
    bindir.mkdir()
    ruff = bindir / "ruff"
    ruff.write_text(
        f'#!/bin/sh\n[ "$1" = --version ] && echo "ruff {version}" && exit 0\nexit 1\n'
    )
    ruff.chmod(0o755)
    return bindir


def test_commit_repair_defers_on_an_unpinned_ruff_and_touches_nothing(tmp_path):
    rel = f"tests/.defer_probe_{tmp_path.name[-8:].replace('-', '')}.py"
    f = ROOT / rel
    f.write_text(UGLY)
    try:
        bindir = fake_ruff(tmp_path, "0.16.9")
        r = subprocess.run(
            ["bash", str(ROOT / "bin" / "idp-ci"), "--fix"],
            cwd=ROOT,
            env={"IDP_CI_FIX_FILES": rel, "PATH": f"{bindir}:/usr/bin:/bin"},
            capture_output=True,
            text=True,
            check=False,
        )
        assert r.returncode == 0, r.stdout + r.stderr
        assert "DEFER  ruff-format" in r.stderr and "0.16.9" in r.stderr
        assert "fixed  ruff" not in r.stdout
        assert f.read_text() == UGLY  # nothing was reformatted by the wrong ruff
    finally:
        f.unlink()


def _preflight_fixture():
    spec = importlib.util.spec_from_file_location(
        "lane_preflight_fixture", ROOT / "tests" / "test_lane_preflight.py"
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _judge(tmp_path, target: str):
    lp = _preflight_fixture()
    work = lp._repo(tmp_path, pin="0.0.1")  # a pin no host has
    lp._lane(work, {"tests/test_fmt.py": lp.FORMATTED})
    return subprocess.run(
        ["bash", str(lp.PREFLIGHT), "HEAD"],
        cwd=work,
        env={**lp.ENV, "LANE_PREFLIGHT_TARGET": target},
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def test_the_submit_door_defers_the_rule_this_host_cannot_judge(tmp_path):
    proc = _judge(tmp_path, "refs/heads/submit/x")
    said = proc.stdout + proc.stderr
    assert proc.returncode == 0, said
    assert (
        "DEFER lane-preflight ruff format" in said
        and "deferred to submit-gate: ruff" in said
    )


def test_any_other_ref_is_still_refused_blind(tmp_path):
    for target in ("refs/heads/lane/x", ""):
        proc = _judge(tmp_path / target.replace("/", "_"), target)
        said = proc.stdout + proc.stderr
        assert proc.returncode == 2, said
        assert "BLIND" in said and "DEFER" not in said


def test_the_hook_tells_the_preflight_where_the_push_goes():
    hook = (ROOT / ".githooks" / "pre-push").read_text()
    assert 'LANE_PREFLIGHT_TARGET="$remote_ref" bash "$pf" "$local_sha"' in hook


def test_the_gate_the_host_defers_to_has_the_pin_and_blocks_promotion():
    fast = (ROOT / ".github" / "workflows" / "fast-gate.yml").read_text()
    assert "ruff==0.15.18" in fast and "IDP_CI_FAST=1" in fast and "bin/idp-ci" in fast
    door = (ROOT / ".github" / "workflows" / "submit-gate.yml").read_text()
    assert "uses: ./.github/workflows/fast-gate.yml" in door
    assert "needs: [gate, parity, rehearse]" in door  # promote waits for fast-gate
    assert os.access(ROOT / "bin" / "idp-ci", os.R_OK)
