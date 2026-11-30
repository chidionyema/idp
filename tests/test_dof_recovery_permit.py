"""Falsifiers for the DoF recovery permit: a cross-gate deadlock breaks itself, and nothing else does.

2026-11-30 (#8856, #8876): the estate-doors lock refused the security-scan fix every candidate needed,
and security-scan refused the doors repair. Only the founder could break it. A permit breaks exactly
that class without a human, because bin/dof-gate re-reads the CI evidence the permit points to.
"""

import importlib.machinery
import importlib.util
import json
from pathlib import Path

_loader = importlib.machinery.SourceFileLoader(
    "dof_gate_permit", str(Path(__file__).resolve().parents[1] / "bin" / "dof-gate")
)
_spec = importlib.util.spec_from_loader("dof_gate_permit", _loader)
gate = importlib.util.module_from_spec(_spec)
_loader.exec_module(gate)

BASE, TREE, FULL, SCOPED = "b" * 40, "t" * 40, "f" * 40, "s" * 40
REQUIRED = ["security-scan", "fast-gate / fast-gate", "claim-gate"]
CFG = {"app": "estate-agents", "requiredChecks": REQUIRED}


def run(name, conclusion="success", rid=1):
    return {"id": rid, "name": name, "status": "completed", "conclusion": conclusion}


def permit(app="estate-agents", base=BASE, tree=TREE, conclusion="success"):
    claim = {"base": base, "tree": tree, "full": FULL, "scoped": SCOPED}
    return {
        "id": 9,
        "app": {"slug": app},
        "status": "completed",
        "conclusion": conclusion,
        "output": {"text": json.dumps(claim)},
    }


def evidence(full_runs, scoped_runs, full_tree=TREE, parent=BASE):
    table = {
        FULL: {"tree": full_tree, "parent": parent, "changed": [], "runs": full_runs},
        SCOPED: {
            "tree": "x" * 40,
            "parent": parent,
            "changed": [],
            "runs": scoped_runs,
        },
    }
    return lambda sha: table.get(sha)


GREEN = [run(n) for n in REQUIRED]
SCOPED_RED = [
    run("security-scan", "failure"),
    run("fast-gate / fast-gate"),
    run("claim-gate"),
]


def test_todays_deadlock_resolves_with_no_human():
    ok, why = gate.verify_permit(CFG, BASE, TREE, permit(), evidence(GREEN, SCOPED_RED))
    assert ok, why
    assert "security-scan" in why


def test_github_actions_can_never_issue_a_permit():
    # Any workflow, including one a candidate supplies, can act as github-actions.
    cfg = {**CFG, "app": "github-actions"}
    ok, why = gate.verify_permit(
        cfg, BASE, TREE, permit(app="github-actions"), evidence(GREEN, SCOPED_RED)
    )
    assert not ok and "untrusted app" in why


def test_a_permit_from_another_app_is_ignored():
    ok, why = gate.verify_permit(
        CFG, BASE, TREE, permit(app="someone-else"), evidence(GREEN, SCOPED_RED)
    )
    assert not ok and "untrusted app" in why


def test_a_permit_for_another_tree_or_base_admits_nothing():
    assert not gate.verify_permit(
        CFG, BASE, "o" * 40, permit(), evidence(GREEN, SCOPED_RED)
    )[0]
    assert not gate.verify_permit(
        CFG, "o" * 40, TREE, permit(), evidence(GREEN, SCOPED_RED)
    )[0]


def test_the_issuer_is_not_trusted_a_red_full_candidate_is_refused():
    full = [
        run("security-scan"),
        run("fast-gate / fast-gate", "failure"),
        run("claim-gate"),
    ]
    ok, why = gate.verify_permit(CFG, BASE, TREE, permit(), evidence(full, SCOPED_RED))
    assert not ok and "not green" in why


def test_a_missing_required_check_is_not_green():
    ok, why = gate.verify_permit(
        CFG, BASE, TREE, permit(), evidence(GREEN[:2], SCOPED_RED)
    )
    assert not ok and "not green" in why


def test_passengers_are_refused_the_scoped_repair_must_be_red_without_them():
    # If the in-scope repair alone is already green, the out-of-scope files cure nothing: refuse.
    ok, why = gate.verify_permit(CFG, BASE, TREE, permit(), evidence(GREEN, GREEN))
    assert not ok and "no cycle witness" in why


def test_full_candidate_must_be_this_tree_on_this_base():
    assert not gate.verify_permit(
        CFG, BASE, TREE, permit(), evidence(GREEN, SCOPED_RED, full_tree="o" * 40)
    )[0]
    assert not gate.verify_permit(
        CFG, BASE, TREE, permit(), evidence(GREEN, SCOPED_RED, parent="o" * 40)
    )[0]


def test_a_failed_or_unfinished_permit_admits_nothing():
    assert not gate.verify_permit(
        CFG, BASE, TREE, permit(conclusion="failure"), evidence(GREEN, SCOPED_RED)
    )[0]


def test_unreadable_evidence_admits_nothing():
    ok, _ = gate.verify_permit(CFG, BASE, TREE, permit(), lambda sha: None)
    assert not ok


def test_only_repair_scope_refusals_are_eligible_never_frozen_or_blind():
    stray = {
        "admitted": False,
        "reason": "files outside estate-doors repairScope",
        "required_trailer": "Genesis-Resolves: estate-doors",
    }
    frozen = {
        "admitted": False,
        "reason": "the gate is immutable while a critical service is down",
        "required_trailer": "Genesis-Resolves: estate-doors",
    }
    blind = {
        "admitted": False,
        "reason": "files outside x repairScope",
        "required_trailer": None,
    }
    assert gate.permit_eligible([stray])
    assert not gate.permit_eligible([stray, frozen])
    assert not gate.permit_eligible([blind])
    assert not gate.permit_eligible([{"admitted": True, "reason": "L0"}])


def test_the_registry_names_a_trusted_app_and_every_required_check():
    reg = json.loads(
        (
            Path(__file__).resolve().parents[1] / "catalog" / "dof-registry.json"
        ).read_text()
    )
    cfg = (reg.get("control") or {}).get("recoveryPermit")
    if cfg is None:
        # Inert until the founder seals the registry block: with no issuer named, the gate
        # admits nothing new (recovery_permit returns "not eligible").
        return
    assert cfg["app"] and cfg["app"] != "github-actions"
    assert (
        "security-scan" in cfg["requiredChecks"]
        and "dof-gate" not in cfg["requiredChecks"]
    )
