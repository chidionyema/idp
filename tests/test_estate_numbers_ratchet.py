"""idp#7771: the estate never again misses a number without saying why and who will measure it.

catalog/estate-numbers.json holds the headline numbers. Every entry names its sensor and an owner;
an entry the estate cannot measure yet carries the reason in `gap`; and the count of unmeasured
entries may only fall (5 at 2026-11-30: live hostnames, instructions per day, tokens, tool calls,
workflow runs).
"""

# tests-for: always

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NUMBERS = json.loads((ROOT / "catalog" / "estate-numbers.json").read_text())["numbers"]
UNMEASURED_CEILING = 5


def test_every_number_has_a_sensor_and_an_owner():
    bad = [
        n["id"]
        for n in NUMBERS
        if not n.get("sensor") or not n.get("owner") or not n.get("unit")
    ]
    assert not bad, bad


def test_an_unmeasured_number_says_why_and_the_count_only_falls():
    unmeasured = [n for n in NUMBERS if n.get("value") is None]
    assert all(n.get("gap") for n in unmeasured), [
        n["id"] for n in unmeasured if not n.get("gap")
    ]
    assert len(unmeasured) <= UNMEASURED_CEILING, [n["id"] for n in unmeasured]


def test_a_sensor_in_this_repo_exists():
    missing = [
        n["sensor"].split()[0]
        for n in NUMBERS
        if n["sensor"].startswith("bin/")
        and not (ROOT / n["sensor"].split()[0]).exists()
    ]
    assert not missing, missing
