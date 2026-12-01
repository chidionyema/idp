"""Every reader of a claim comment parses the claim bin/claim-open now writes (idp#8835).

A claim may carry model=, instruction=, plan= and foresight= between agent= and paths=. The gate is
not the only reader: the broker, the fleet view, the focus register behind the memory hook, the
work-status table and work-discover each carry their own pattern, and one that cannot parse a bound
claim reports the agent as having NO claim -- which for the memory hook means refusing every edit.
The patterns are read out of each file's source (no import, no copy), so this cannot pass by
grading something other than what ships.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
LEGACY = "CLAIM agent=a paths=bin/x,tests/y heartbeat=2026-12-01T09:00:00Z"
BOUND = (
    "CLAIM agent=a model=opus instruction=INS-00004 plan="
    + "d" * 64
    + " foresight="
    + "f" * 64
    + " paths=bin/x,tests/y heartbeat=2026-12-01T09:00:00Z"
)
READERS = [
    "bin/claim-gate",
    "bin/claim-open",
    "platform/estate/context/claims.py",
    "backstage/plugins/fleetview-backend/src/fleetview_backend/claims.py",
    "platform/estate/memory/focus.py",
    "bin/estate-work-status",
    "platform/estate/libexec/work-discover.py",
]


def _claim_patterns(rel: str) -> list[re.Pattern[str]]:
    """The re.compile(...) calls in the file whose pattern starts a CLAIM line."""
    tree = ast.parse((ROOT / rel).read_text())
    found = []
    for node in ast.walk(tree):
        if not (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "compile"
            and node.args
        ):
            continue
        try:
            text = ast.literal_eval(node.args[0])
        except ValueError:
            continue
        if isinstance(text, str) and re.match(r"\^?CLAIM\\s\+agent=", text):
            flags = re.M | (re.I if "IGNORECASE" in ast.dump(node) else 0)
            found.append(re.compile(text, flags))
    return found


@pytest.mark.parametrize("rel", READERS)
def test_a_reader_parses_both_shapes(rel):
    patterns = _claim_patterns(rel)
    assert patterns, f"{rel} has no CLAIM pattern left to grade"
    for pattern in patterns:
        legacy, bound = pattern.search(LEGACY), pattern.search(BOUND)
        assert legacy, f"{rel} no longer parses the legacy claim"
        assert bound, (
            f"{rel} cannot parse a bound claim: it would report the claim as absent"
        )
        assert (
            "bin/x,tests/y" in bound.groups()
            or bound.groupdict().get("paths") == "bin/x,tests/y"
        )


@pytest.mark.xfail(
    strict=True,
    reason="greenlane/github.py is under five live claims (#8759 first); the one-line pattern "
    "change is requested there. XPASS fails this test the day it lands, so the marker goes with it.",
)
def test_the_greenlane_reads_a_bound_claim():
    patterns = _claim_patterns("greenlane/github.py")
    assert patterns and all(p.search(BOUND) for p in patterns)
