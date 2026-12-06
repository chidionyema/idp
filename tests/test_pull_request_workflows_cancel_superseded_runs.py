"""Controls in the workflows (idp#9221): queue cuts, lanes only through the door, draft PRs.

2026-12-04: 118-171 runs queued behind nine concurrent ones, 41 of them zombies from September, and
every new push to a lane queued another full run for a head that no longer existed. The cuts are
structural, so this holds them: a pull request's newer head cancels its older run, in every workflow
that a pull request can trigger, unless the workflow is a named state writer that must finish.
The same file holds the ruleset that lets only the submit door (and workflows) move a lane branch,
and the door opening lane pull requests as drafts.
"""

from __future__ import annotations

import json
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = sorted((ROOT / ".github/workflows").glob("*.yml"))

# State writers triggered by a pull request AND by a schedule or a dispatch: they share one group
# with those runs, and cancelling a half-written state commit is worse than the queue behind it.
SERIAL_WRITERS = {
    "estate-escrow.yml",
    "estate-inventory.yml",
    "estate-state.yml",
    "estate-watch.yml",
    "feature-request-enable.yml",
    "name-drift.yml",
    "registry-snapshot.yml",
}

ESTATE_APP = 4740261
GITHUB_ACTIONS = 15368


def _triggers(doc: dict) -> set[str]:
    on = doc.get(True, doc.get("on"))  # YAML 1.1 reads a bare `on` as True
    if isinstance(on, str):
        return {on}
    return set(on or ())


def _pull_request_workflows() -> list[tuple[Path, dict]]:
    out = []
    for path in WORKFLOWS:
        doc = yaml.safe_load(path.read_text(encoding="utf-8"))
        if "pull_request" in _triggers(doc):
            out.append((path, doc))
    return out


def uncancelled(serial: set[str] = SERIAL_WRITERS) -> list[str]:
    """Pull-request workflows whose newer head does not cancel the older run."""
    refused = []
    for path, doc in _pull_request_workflows():
        if path.name in serial:
            continue
        concurrency = doc.get("concurrency")
        if not isinstance(concurrency, dict):
            refused.append(f"{path.name}: no concurrency group")
        elif concurrency.get("cancel-in-progress") in (None, False):
            refused.append(
                f"{path.name}: cancel-in-progress is {concurrency.get('cancel-in-progress')}"
            )
    return refused


def test_every_pull_request_workflow_cancels_its_superseded_run():
    refused = uncancelled()
    assert refused == [], "a newer head must cancel the older run:\n" + "\n".join(
        refused
    )


def main(argv: list[str]) -> int:
    """--optimus prints the count; --allow-none is the falsifier (no exceptions: it must refuse)."""
    refused = uncancelled(set() if "--allow-none" in argv else SERIAL_WRITERS)
    if "--optimus" in argv:
        print(
            f"optimus.ci.pull_request_workflows_that_queue_superseded_runs {len(refused)}"
        )
        return 0
    for line in refused:
        print(f"REFUSE  {line}")
    verdict = "ok" if not refused else "FAIL"
    print(f"{verdict}    queue-cuts  {len(refused)} workflow(s) queue superseded runs")
    return 1 if refused else 0


def test_the_serial_writer_exceptions_are_real_and_still_serial():
    names = {path.name: doc for path, doc in _pull_request_workflows()}
    stale = sorted(n for n in SERIAL_WRITERS if n not in names)
    assert stale == [], (
        f"exception for a workflow that no longer runs on pull requests: {stale}"
    )
    cancelling = sorted(
        n
        for n in SERIAL_WRITERS
        if (names[n].get("concurrency") or {}).get("cancel-in-progress") is not False
    )
    assert cancelling == [], (
        f"already cancels; drop it from SERIAL_WRITERS: {cancelling}"
    )


def test_a_main_push_replaces_the_older_multiarch_build():
    doc = yaml.safe_load(
        (ROOT / ".github/workflows/build-multiarch.yml").read_text(encoding="utf-8")
    )
    concurrency = doc["concurrency"]
    assert "github.sha" not in concurrency["group"], (
        "a group per sha queues one 90-minute build per push"
    )
    assert "github.ref" in concurrency["group"]
    assert concurrency["cancel-in-progress"] == "${{ github.event_name == 'pull_request' }}"
    # Main's active publication is preserved; pending supersession must conserve changes.
    script = next(s["run"] for s in doc["jobs"]["discover"]["steps"] if s.get("id") == "find")
    assert "git merge-base --is-ancestor" in script
    assert 'candidate_blob" = "$workflow_blob"' in script
    assert '-f status=success' in script
    assert 'base=""' in script
    assert 'base="$candidate"' in script
    assert 'push) base="$CI_BEFORE"' not in script


def test_lane_branches_move_only_through_the_door():
    rules = json.loads(
        (ROOT / "platform/github/ruleset.idp.lanes-door-only.json").read_text(
            encoding="utf-8"
        )
    )
    assert rules["enforcement"] == "active"
    assert rules["conditions"]["ref_name"]["include"] == ["refs/heads/lane/**"]
    assert {r["type"] for r in rules["rules"]} == {"creation", "update", "deletion"}
    assert {a["actor_id"] for a in rules["bypass_actors"]} == {
        ESTATE_APP,
        GITHUB_ACTIONS,
    }
    assert all(
        a["bypass_mode"] == "always" and a["actor_type"] == "Integration"
        for a in rules["bypass_actors"]
    )


def test_the_ruleset_is_applied_from_the_sealed_file_not_by_an_agent():
    applier = (ROOT / ".github/workflows/rulesets-apply.yml").read_text(
        encoding="utf-8"
    )
    doc = yaml.safe_load(applier)
    # dispatch only: a push trigger on a permission the App installation lacks left main red
    assert set(doc[True]) == {"workflow_dispatch"}
    assert "platform/github/ruleset.idp.lanes-door-only.json" in applier
    assert "permission-administration: write" in applier


def test_the_door_opens_lane_pull_requests_as_drafts():
    gate = (ROOT / ".github/workflows/submit-gate.yml").read_text(encoding="utf-8")
    assert "-F draft=true" in gate


if __name__ == "__main__":
    import sys

    sys.exit(main(sys.argv[1:]))
