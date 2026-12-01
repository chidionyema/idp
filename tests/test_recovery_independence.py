"""Recovery must not share fate with what it recovers (founder, 2026-11-20 and 2026-11-30).

The invariant, for every recovery path r of a target t:

    t is not in deps*(r)   and   deps*(r) does not meet Frozen(t)

deps*(r) is everything r needs in order to run; Frozen(t) is what the estate locks while t
is down. A path that breaks either clause is a cycle: the condition needing recovery
disables the recovery. This file measures three shapes of that cycle from the repo alone:

  dof-exit     the DoF refusal names one exit (a recovery permit), and the exit's code,
               or the founder key it verifies against, is missing from main or sits in
               immutableWhileRed, so it can only be added while nothing is frozen.
  witness      a clock that grades the estate's scheduled clocks is itself triggered only
               by the scheduler it grades, so a scheduler outage silences its own witness.
  same-host    a schedule.yml row runs on one host and records its failures and missed
               ticks only on that host, so the host's death erases the evidence.

python3 tests/test_recovery_independence.py --optimus prints
optimus.recovery.same_fate_paths=<n>; --list prints each finding.
"""

from __future__ import annotations

import json
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
DOF_EXIT_CODE = "bin/dof-gate"
DOF_EXIT_MARK = "--permit-request"
FOUNDER_KEY = "catalog/founder-passkey.json"
WITNESSES = (".github/workflows/estate-homes-drill.yml",)
OFF_SCHEDULER_TRIGGERS = {"repository_dispatch", "workflow_run", "push"}


def dof_exit_findings(root: Path) -> list[str]:
    reg = json.loads((root / "catalog" / "dof-registry.json").read_text())
    frozen = set(reg.get("immutableWhileRed") or [])
    out = []
    gate = root / DOF_EXIT_CODE
    if not gate.exists() or DOF_EXIT_MARK not in gate.read_text():
        where = "frozen while red" if DOF_EXIT_CODE in frozen else "absent"
        out.append(
            f"dof-exit: {DOF_EXIT_CODE} has no {DOF_EXIT_MARK} on main ({where})"
        )
    if not (root / FOUNDER_KEY).exists():
        out.append(f"dof-exit: {FOUNDER_KEY} absent, so no permit can verify")
    return out


def _triggers(workflow: dict) -> set[str]:
    on = workflow.get(True, workflow.get("on")) or {}
    if isinstance(on, str):
        return {on}
    return set(on if isinstance(on, (dict, list)) else [])


def _paced(root: Path) -> set[str]:
    """Workflows a pacemaker re-runs when they miss: only when the pacemaker has a home
    outside GitHub's scheduler (a Cloudflare Worker that knocks it) and the workflow is one
    of the obligations Chronos grades for it (legions/estate-clocks.json)."""
    worker = root / "platform" / "pacemaker" / "worker.js"
    reg = root / "legions" / "estate-clocks.json"
    if not worker.exists() or not reg.exists():
        return set()
    data = json.loads(reg.read_text())
    homes = set((data.get("pacemaker") or {}).get("homes") or {})
    if "cloudflare" not in homes:
        return set()
    return {
        f".github/workflows/{o['workflow']}"
        for o in data.get("obligations") or []
        if o.get("workflow")
    }


def witness_findings(root: Path, witnesses=WITNESSES) -> list[str]:
    out = []
    paced = _paced(root)
    for rel in witnesses:
        wf = yaml.safe_load((root / rel).read_text()) or {}
        trig = _triggers(wf)
        if rel in paced:
            continue
        if "schedule" in trig and not trig & OFF_SCHEDULER_TRIGGERS:
            out.append(
                f"witness: {rel} grades scheduled clocks but only the same scheduler wakes it"
            )
    return out


def _witnessed_off_host(root: Path) -> set[str]:
    """schedule.yml rows Chronos grades from off their host: an active `state-ref` obligation
    names the row, so its silence is a MISSED verdict elsewhere, not a loss on the host."""
    reg = root / "legions" / "estate-clocks.json"
    if not reg.exists():
        return set()
    return {
        o["row"]
        for o in json.loads(reg.read_text()).get("obligations") or []
        if o.get("kind") == "state-ref"
        and o.get("state", "active") == "active"
        and o.get("row")
    }


def same_host_findings(root: Path) -> list[str]:
    spec = yaml.safe_load((root / "scheduler" / "schedule.yml").read_text()) or {}
    rows = spec.get("jobs") or {}
    witnessed = _witnessed_off_host(root)
    return [
        f"same-host: {label} runs on {row.get('runs_on', 'mac')} and logs its misses there"
        for label, row in sorted(rows.items())
        if row.get("runs_on", "mac") == "mac" and label not in witnessed
    ]


def findings(root: Path = ROOT) -> list[str]:
    return dof_exit_findings(root) + witness_findings(root) + same_host_findings(root)


# -- falsifiers: each rule fires on its known-bad shape and stays quiet on the good one --


def _tree(tmp: Path, *, gate: str, key: bool, frozen: list[str], on: dict, rows: dict):
    (tmp / "bin").mkdir()
    (tmp / "catalog").mkdir()
    (tmp / "scheduler").mkdir()
    (tmp / ".github" / "workflows").mkdir(parents=True)
    (tmp / DOF_EXIT_CODE).write_text(gate)
    (tmp / "catalog" / "dof-registry.json").write_text(
        json.dumps({"immutableWhileRed": frozen})
    )
    if key:
        (tmp / FOUNDER_KEY).write_text("{}")
    (tmp / WITNESSES[0]).write_text(yaml.safe_dump({"on": on, "jobs": {}}))
    (tmp / "scheduler" / "schedule.yml").write_text(yaml.safe_dump({"jobs": rows}))
    return tmp


def test_frozen_exit_with_no_key_is_two_findings(tmp_path):
    root = _tree(
        tmp_path,
        gate="refuse()",
        key=False,
        frozen=[DOF_EXIT_CODE],
        on={"schedule": [{"cron": "17,47 * * * *"}]},
        rows={},
    )
    got = dof_exit_findings(root)
    assert len(got) == 2 and "frozen while red" in got[0]


def test_exit_on_main_with_key_is_clean(tmp_path):
    root = _tree(
        tmp_path,
        gate=f"if '{DOF_EXIT_MARK}' in argv: permit()",
        key=True,
        frozen=[DOF_EXIT_CODE],
        on={"schedule": [{"cron": "*/15 * * * *"}], "repository_dispatch": {}},
        rows={},
    )
    assert dof_exit_findings(root) == []
    assert witness_findings(root) == []


def test_witness_woken_only_by_its_own_scheduler_fires(tmp_path):
    root = _tree(
        tmp_path,
        gate="",
        key=True,
        frozen=[],
        on={"schedule": [{"cron": "17,47 * * * *"}], "workflow_dispatch": {}},
        rows={},
    )
    assert len(witness_findings(root)) == 1


def test_a_witness_paced_from_cloudflare_is_cured_only_with_a_worker(tmp_path):
    root = _tree(
        tmp_path,
        gate="",
        key=True,
        frozen=[],
        on={"schedule": [{"cron": "17,47 * * * *"}]},
        rows={},
    )
    (root / "legions").mkdir()
    reg = {
        "pacemaker": {"homes": {"github-cron": 90, "cloudflare": 30}},
        "obligations": [{"id": "drill", "workflow": "estate-homes-drill.yml"}],
    }
    (root / "legions" / "estate-clocks.json").write_text(json.dumps(reg))
    assert len(witness_findings(root)) == 1  # declared, but no Worker knocks it
    (root / "platform" / "pacemaker").mkdir(parents=True)
    (root / "platform" / "pacemaker" / "worker.js").write_text("// knock")
    assert witness_findings(root) == []


def test_mac_rows_are_same_host_cluster_rows_are_not(tmp_path):
    root = _tree(
        tmp_path,
        gate="",
        key=True,
        frozen=[],
        on={"push": {}},
        rows={
            "a": {"runs_on": "mac"},
            "b": {},
            "c": {"runs_on": "cluster"},
            "d": {"runs_on": "retire"},
        },
    )
    assert [f.split()[1] for f in same_host_findings(root)] == ["a", "b"]


def test_a_mac_row_graded_off_host_by_a_state_ref_is_not_same_host(tmp_path):
    root = _tree(
        tmp_path,
        gate="",
        key=True,
        frozen=[],
        on={"push": {}},
        rows={"r": {"runs_on": "mac"}},
    )
    (root / "legions").mkdir()
    ob = {"id": "x", "kind": "state-ref", "row": "r", "state": "active"}
    (root / "legions" / "estate-clocks.json").write_text(
        json.dumps({"obligations": [ob]})
    )
    assert same_host_findings(root) == []


# The ratchet: a change may cure same-fate paths, never add one. Lower this with every cure.
SAME_FATE_CEILING = 43


def test_no_change_adds_a_same_fate_path():
    found = findings()
    assert len(found) <= SAME_FATE_CEILING, "\n".join(found)


if __name__ == "__main__":
    import sys

    found = findings()
    if "--list" in sys.argv:
        print("\n".join(found))
    print(f"optimus.recovery.same_fate_paths={len(found)}")
