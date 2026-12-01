"""idp#7771: nothing is built without a consumer, and the unconsumed estate may only shrink.

The founder's economic principle (2026-11-30, maximum extractive efficiency): every capability is
an asset with a cost, and an asset nothing consumes is a freeloader. Measured at 064bf0a in
catalog/estate-capability-registry.json: 1251 records, 806 with no consumer. The ceiling is that
count: it may only fall, so a new capability lands with a consumer, or it replaces one that had none.

Cost, metric and proof are not ratcheted here: bin/capability-index fills them only from the live
store (estate.db intent tickets), which no CI runner has, so in this committed snapshot they are
empty on all 1251 records at 064bf0a and on every new one by construction. A ceiling on them would
measure nothing and refuse every new tool; the live half is judged where it is written.
"""

# tests-for: always

import json
from pathlib import Path

REGISTRY = (
    Path(__file__).resolve().parents[1] / "catalog" / "estate-capability-registry.json"
)
CEILING = {"no_consumer": 806}


def _counts():
    records = json.loads(REGISTRY.read_text())["records"]
    return {"no_consumer": sum(1 for r in records if not r.get("consumers"))}


def test_freeloading_capabilities_only_ever_fall():
    over = {k: v for k, v in _counts().items() if v > CEILING[k]}
    assert not over, (
        f"capabilities without yield evidence rose above the ratchet: {over}"
    )
