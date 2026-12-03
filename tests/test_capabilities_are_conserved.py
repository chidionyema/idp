"""No capability leaves the estate without a recorded reason (idp#9140).

Law (founder, 2026-12-03): no historical capability may disappear because a model, framework,
repository, provider or agent implementation changes. Duplicates may be consolidated, but their
function is conserved.

Measured before this test: of 1293 capabilities ever in catalog/estate-capability-registry.json,
19 had gone with no record, 9 of them deleted inside commits about something else (#7741, a regex
test fix, deleted the Greenlane land workflow). The registry is the estate's own map of what it
can do, so conservation is a set equation over it:

    removed(base -> head) = registry(base) - registry(head)
    removed(base -> head)  must be a subset of  ids(capability-retirements.json at head)
    ids(retirements at base) must be a subset of ids(retirements at head)    (append-only)

    python3 tests/test_capabilities_are_conserved.py --optimus   # capabilities.lost
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
REGISTRY = "catalog/estate-capability-registry.json"
LEDGER = "catalog/capability-retirements.json"
STATUSES = {"retired", "consolidated", "reindexed", "lost"}


def _git(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(  # noqa: S603
        ["git", *args],  # noqa: S607
        cwd=REPO,
        capture_output=True,
        text=True,
        check=False,
    )


def _base() -> str:
    """The commit this change is measured from. A base that cannot be named fails closed."""
    for cand in (os.environ.get("IDP_CI_BASE", ""),):
        if (
            cand
            and _git("rev-parse", "-q", "--verify", cand + "^{commit}").returncode == 0
        ):
            return cand
    mb = _git("merge-base", "HEAD", "origin/main")
    if mb.returncode == 0 and mb.stdout.strip():
        base = mb.stdout.strip()
        if base != _git("rev-parse", "HEAD").stdout.strip():
            return base
    parent = _git("rev-parse", "-q", "--verify", "HEAD~1^{commit}")
    assert parent.returncode == 0, "BLIND: no base to measure conservation from"
    return parent.stdout.strip()


def _ids_at(rev: str, path: str, key: str) -> set[str]:
    shown = _git("show", f"{rev}:{path}")
    if shown.returncode != 0:
        return set()  # the file did not exist at that revision
    return {r["id"] for r in json.loads(shown.stdout)[key]}


def _ledger() -> list[dict]:
    return json.loads((REPO / LEDGER).read_text())["entries"]


def _registry_ids() -> set[str]:
    return {r["id"] for r in json.loads((REPO / REGISTRY).read_text())["records"]}


def test_no_capability_leaves_without_an_entry():
    base = _base()
    removed = _ids_at(base, REGISTRY, "records") - _registry_ids()
    recorded = {e["id"] for e in _ledger()}
    missing = sorted(removed - recorded)
    assert not missing, (
        f"{len(missing)} capability(ies) removed since {base[:9]} with no entry in {LEDGER}: "
        f"{missing[:10]}. Record each one (retired / consolidated with its successor / lost), "
        "or restore it."
    )


def test_the_ledger_is_append_only():
    base = _base()
    before = _ids_at(base, LEDGER, "entries")
    gone = sorted(before - {e["id"] for e in _ledger()})
    assert not gone, f"entries deleted from {LEDGER}: {gone}"


def test_every_entry_is_complete_and_honest():
    live = _registry_ids()
    for e in _ledger():
        assert e.get("status") in STATUSES, e
        assert (e.get("reason") or "").strip(), e
        assert e.get("removed_by"), e
        if e["status"] == "consolidated":
            assert e.get("successor") in live, f"{e['id']}: successor is not live: {e}"
        if e["status"] != "lost":
            # A capability cannot be both live and retired; a recovered one leaves 'lost'.
            assert e["id"] not in live, f"{e['id']} is live but recorded {e['status']}"


def lost() -> int:
    return sum(
        1 for e in _ledger() if e["status"] == "lost" and e["id"] not in _registry_ids()
    )


if __name__ == "__main__" and "--optimus" in sys.argv:
    print(f"optimus.capabilities.lost {lost()}")
