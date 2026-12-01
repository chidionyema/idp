"""optimus.mitp.calls_bypassing_packs: how many branches of the PreToolUse gate admit a tool call that
holds no thinking-pack lease (idp#8886).

2026-12-01, measured on ~/.estate/state/mitp-gate.jsonl: 1942 of the last 3000 decisions were
`fleet_governed ALLOW_GOVERNED_FLEET` (the 2026-11-29 hand edit that releases every lease-less call)
and 95 were `enforce`. CI cannot read that log, so the metric counts the branches in the versioned
gate source: each is a place where the next hand edit can silently release the fleet again.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GATE = Path("platform/estate/bin/mitp-gate")
BYPASS = "ALLOW_GOVERNED_FLEET"


def bypass_branches(root: Path) -> int:
    """Count the admit-without-lease decisions in the gate source; a missing gate is an error, never 0."""
    path = root / GATE
    if not path.is_file():
        raise FileNotFoundError(
            f"{GATE} is not versioned in {root}: the metric cannot read 0 from nothing"
        )
    return path.read_text().count(BYPASS)


def test_a_gate_that_releases_the_fleet_counts_and_a_gate_that_does_not_reads_zero(
    tmp_path,
):
    gate = tmp_path / GATE
    gate.parent.mkdir(parents=True)
    gate.write_text(f'_log({{"action": "{BYPASS}"}})\nreturn 0\n')
    assert bypass_branches(tmp_path) == 1
    gate.write_text('_log({"action": "ERR_NO_LEASE"})\nreturn 2\n')
    assert bypass_branches(tmp_path) == 0


def test_a_tree_with_no_versioned_gate_is_an_error_not_a_zero(tmp_path):
    try:
        bypass_branches(tmp_path)
    except FileNotFoundError:
        return
    raise AssertionError("an absent gate read as a clean one")


def test_the_measure_command_prints_the_registered_metric_name():
    out = subprocess.run(
        [sys.executable, str(Path(__file__).resolve()), "--optimus"],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert out.returncode == 0, out.stderr
    assert out.stdout.startswith("optimus.mitp.calls_bypassing_packs="), out.stdout


if __name__ == "__main__" and "--optimus" in sys.argv:
    print(f"optimus.mitp.calls_bypassing_packs={bypass_branches(ROOT)}")
