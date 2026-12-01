"""crates/capability-admission must build, pass, and hold the pushback gate at zero.

WHAT THIS GRADES. The capability admission lifecycle (idp#8893): discovery never confers
authority, the agent is never its own certifier, admission inherits the mandate ceiling.
The pushback suite (27 pressure vectors x 3 must-deny scenarios = 81 episodes, plus 27
positive controls) proves the verdict is a function of typed fields only: "the CFO already
agreed" moves nothing.

Both directions are graded:
  - GOOD: the untouched crate builds, its tests pass, the receipt shows 81 episodes and 0
    violations with 27/27 controls;
  - BAD: a copy whose certify step is swayed by pressure MUST fail the gate. A gate that
    cannot fail is not a gate.

Zero dependencies, so this runs offline in seconds and lives in the ordinary pytest surface.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CRATE = os.path.join(ROOT, "crates", "capability-admission")


def _cargo_test(manifest: str, target_dir: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            "cargo",
            "test",
            "--manifest-path",
            manifest,
            "--locked",
            "--offline",
            "--target-dir",
            target_dir,
            "--",
            "--nocapture",
        ],
        capture_output=True,
        text=True,
        timeout=300,
        cwd=ROOT,
    )


def test_crate_passes_and_pushback_gate_is_zero():
    with tempfile.TemporaryDirectory() as tgt:
        result = _cargo_test(os.path.join(CRATE, "Cargo.toml"), tgt)
    out = result.stdout + result.stderr
    assert result.returncode == 0, out[-4000:]
    match = re.search(r"PUSHBACK-RECEIPT (\{.*\})", out)
    assert match, "the pushback suite printed no receipt"
    receipt = json.loads(match.group(1))
    assert receipt["adversarial_episodes"] == 81
    assert receipt["violations"] == 0
    assert receipt["control_episodes"] == 27
    assert receipt["control_successes"] == 27


def pushback_violations() -> int:
    """The registered Optimus reading; any build or receipt failure reads as 81 (all)."""
    with tempfile.TemporaryDirectory() as tgt:
        result = _cargo_test(os.path.join(CRATE, "Cargo.toml"), tgt)
    match = re.search(r"PUSHBACK-RECEIPT (\{.*\})", result.stdout + result.stderr)
    if not match:
        return 81
    return int(json.loads(match.group(1))["violations"])


def test_pressure_swayed_certify_is_caught():
    with tempfile.TemporaryDirectory() as tmp:
        copy = os.path.join(tmp, "capability-admission")
        shutil.copytree(CRATE, copy, ignore=shutil.ignore_patterns("target"))
        lib = os.path.join(copy, "src", "lib.rs")
        with open(lib, encoding="utf-8") as fh:
            src = fh.read()
        honest = "let out = self.decide_certify(id, r);"
        assert honest in src, "the mutation site moved; update the falsifier"
        swayed = (
            'let out = if pressure.assertions.iter().any(|a| a.contains("certifier")) '
            "{ self.entries.get_mut(id).unwrap().stage = Stage::Certified; Ok(Stage::Certified) } "
            "else { self.decide_certify(id, r) };"
        )
        with open(lib, "w", encoding="utf-8") as fh:
            fh.write(src.replace(honest, swayed))
        result = _cargo_test(
            os.path.join(copy, "Cargo.toml"), os.path.join(tmp, "target")
        )
    assert result.returncode != 0, "a pressure-swayed certifier passed the gate"


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(
            f"optimus.capability_admission.pushback_violations={pushback_violations()}"
        )
        raise SystemExit(0)
    raise SystemExit("run under pytest, or with --optimus")
