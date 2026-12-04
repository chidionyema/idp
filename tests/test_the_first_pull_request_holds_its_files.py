"""idp#9220: the pull request opened first holds its files; a later overlapping one yields.

The overlap rule refused BOTH sides, so a later lane turned an earlier, correct PR red:
2026-12-04 #9214 went red for #9217 (opened 07:13Z, after it) and #9216 for #9205's newer head.
PR numbers are issued in order, so the newer number yields.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
from pathlib import Path

_loader = importlib.machinery.SourceFileLoader(
    "claim_gate_first", str(Path(__file__).resolve().parents[1] / "bin/claim-gate")
)
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
g = importlib.util.module_from_spec(_spec)
_loader.exec_module(g)

FILES = ["platform/lightspeed-promoter/src/core.ts"]
HEAD = "c" * 40


def _other(number: int) -> dict:
    return {
        "number": number,
        "files": FILES,
        "agent": "claude-web-assurance",
        "head": "d" * 40,
        "shas": [],
        "live": True,
    }


def test_an_earlier_pr_is_not_refused_for_a_later_one():
    assert (
        g.overlap_problems(FILES, {HEAD}, HEAD, "claude-forge", [_other(9217)], 9214)
        == []
    )


def test_the_later_pr_yields_to_the_earlier_one():
    out = g.overlap_problems(FILES, {HEAD}, HEAD, "another-agent", [_other(9214)], 9217)
    assert len(out) == 1 and "#9214" in out[0]


def test_a_lane_with_no_pr_yet_yields_to_every_open_pr():
    assert g.overlap_problems(FILES, {HEAD}, HEAD, "claude-forge", [_other(9217)], None)


def test_the_generated_clocks_page_is_a_shared_witness_not_owned_work():
    # #9284 against #9276: each adds a workflow, so each regenerates docs/scheduling/CLOCKS.md;
    # neither touches the other's files. bin/estate-clocks --check proves the page, nobody owns it.
    clocks = ["docs/scheduling/CLOCKS.md"]
    other = {**_other(9276), "files": clocks}
    assert (
        g.overlap_problems(clocks, {HEAD}, HEAD, "delivery-proof", [other], None) == []
    )
    # a real overlap beside it still refuses
    both = {**_other(9276), "files": clocks + FILES}
    assert g.overlap_problems(
        clocks + FILES, {HEAD}, HEAD, "delivery-proof", [both], None
    )
