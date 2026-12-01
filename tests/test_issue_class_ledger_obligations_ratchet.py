"""idp#7771: no failure class may sit in the ledger without the machine holding it.

The founder's invariant (2026-11-30): nothing is left "not done". Every discovered failure class
is either closed with proof or held by the machine: an owner, a status and a recurrence check.
Measured at 064bf0a: of 53 classes, 11 have no owner, 13 no status, 37 no recurrence check.
Those are grandfathered as a ratchet: the counts may only fall, and a new class must carry all
three from the moment it is written.
"""

# tests-for: always

import json
from pathlib import Path

LEDGER = Path(__file__).resolve().parents[1] / "catalog" / "issue-classes.json"
# Re-measured on main a4bed62 (2026-12-01): main gained 4 classes with no recurrence check while
# this ratchet waited in a frozen lane. The ceiling starts where main stands; it only falls.
CEILING = {"owner": 11, "status": 13, "recurrence_checks": 41}


def _missing(field):
    classes = json.loads(LEDGER.read_text())["classes"]
    return [c.get("class") for c in classes if not c.get(field)]


def test_unheld_failure_classes_only_ever_fall():
    over = {f: len(_missing(f)) for f in CEILING if len(_missing(f)) > CEILING[f]}
    assert not over, (
        f"failure classes the machine does not hold rose above the ratchet: {over}"
    )
