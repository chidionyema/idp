"""idp#7799: no Chronos clock goes dark until a person relaunches it.

Falsifiers for scheduler/estate_scheduler/breaker.py (no Dagster import) and for its
wiring in definitions.py. On the old breaker, three failures skipped every later tick
until a hand launch, and a skip left no record outside Dagster's tick history.
"""

from __future__ import annotations

import ast
import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PKG = ROOT / "scheduler" / "estate_scheduler"

_spec = importlib.util.spec_from_file_location("chronos_breaker", PKG / "breaker.py")
breaker = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(breaker)

HOUR = 3600
NOW = 1_800_000_000.0


def test_under_trip_always_runs():
    assert breaker.breaker_verdict([True, True, False], NOW - 1, NOW) is None
    assert breaker.breaker_verdict([], None, NOW) is None


def test_trip_holds_only_until_the_probe_is_due():
    held = breaker.breaker_verdict([True] * 3, NOW - 60, NOW)
    assert held and "half-open" in held
    assert breaker.breaker_verdict([True] * 3, NOW - HOUR, NOW) is None


def test_backoff_doubles_and_caps_at_a_day():
    assert [breaker.probe_wait_s(n) for n in (3, 4, 5, 6)] == [
        HOUR,
        2 * HOUR,
        4 * HOUR,
        8 * HOUR,
    ]
    assert breaker.probe_wait_s(50) == 24 * HOUR


def test_no_failure_count_keeps_a_clock_dark_past_a_day():
    for failures in range(3, 200):
        statuses = [True] * failures
        assert breaker.breaker_verdict(statuses, NOW - 24 * HOUR, NOW) is None


def test_crew539_fixed_row_recloses_without_a_person():
    """The fix lands after the trip: the next due probe runs, passes, and the breaker
    closes, because a success at the head ends the failure streak."""
    tripped = [True] * 3
    assert breaker.breaker_verdict(tripped, NOW - HOUR, NOW) is None
    after_probe = [False, *tripped]
    assert breaker.breaker_verdict(after_probe, NOW, NOW) is None


def test_a_skip_is_a_recorded_disposition(tmp_path):
    ledger = tmp_path / "run" / "scheduler-missed.jsonl"
    breaker.record_skip(ledger, "ai.estate.x", "on battery", now=NOW)
    breaker.record_skip(ledger, "ai.estate.y", "circuit half-open", now=NOW)
    rows = [json.loads(line) for line in ledger.read_text().splitlines()]
    assert [r["clock"] for r in rows] == ["ai.estate.x", "ai.estate.y"]
    assert all(r["disposition"] == "skipped" and r["at"].endswith("Z") for r in rows)


def _definitions_tree() -> ast.Module:
    return ast.parse((PKG / "definitions.py").read_text())


def test_every_skip_in_the_scheduler_goes_through_the_ledger():
    """A bare SkipReason(...) outside _skip is a tick that vanishes unrecorded."""
    tree = _definitions_tree()
    allowed = {"_skip", "load_gate"}
    offenders = []
    for fn in ast.walk(tree):
        if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if fn.name in allowed:
            continue
        for node in ast.walk(fn):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "SkipReason"
            ):
                offenders.append(f"{fn.name}:{node.lineno}")
    assert offenders == []


def test_no_clock_waits_for_a_hand_launch():
    src = (PKG / "definitions.py").read_text()
    assert "run it by hand to reset" not in src
    assert "circuit_open(" not in src
    assert "MISSED_LOG" in src


def dark_clock_shapes() -> int:
    """Ways a clock can stay dark until a person acts: the breaker held past the 24h
    cap for some failure count, or definitions.py still waits for a hand launch or
    skips without the ledger. 1 or more on main before idp#7799, 0 after."""
    src = (PKG / "definitions.py").read_text()
    shapes = sum(
        breaker.breaker_verdict([True] * n, NOW - 24 * HOUR, NOW) is not None
        for n in range(3, 200)
    )
    shapes += int("run it by hand to reset" in src or "circuit_open(" in src)
    shapes += int("MISSED_LOG" not in src)
    return shapes


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(f"optimus.chronos.clocks_dark_until_hand_launch={dark_clock_shapes()}")
