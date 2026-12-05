"""RFCE tranche 1 (idp#7771, #8188, #7452): the incident loop is held to its own contract.

The founder's review of platform/estate/libexec/incident-loop.py found that the prevention machinery
could let an observation escape custody, let one sensor's failure hide the others, accept prose as
evidence, be switched off by policy, and settle without learning. Each case below is one of those
defects, proved closed on the real module.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "incident_loop_rfce", ROOT / "platform/estate/libexec/incident-loop.py"
)
assert SPEC and SPEC.loader
loop = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(loop)


def _incident(title: str) -> dict:
    return {
        "id": loop.fingerprint("ci", "chidionyema/idp", title),
        "source": "ci",
        "repo": "chidionyema/idp",
        "severity": "critical",
        "blast": "main",
        "title": title,
        "url": "",
        "detail": {},
    }


def _tick_with(monkeypatch, tmp_path, sensed_ci, *, identity=None, max_new=1):
    db = tmp_path / "incidents.db"
    policy = loop.load_policy(ROOT / "catalog/incident-policy.json")
    policy["sense"] = {
        **policy["sense"],
        "max_new_per_tick": max_new,
        "verify_per_tick": 0,
        "recover_per_tick": 0,
    }
    original_open = loop.open_ledger
    monkeypatch.setattr(loop, "open_ledger", lambda: original_open(db))
    monkeypatch.setattr(loop, "sense_ci", sensed_ci)
    monkeypatch.setattr(loop, "sense_identity", identity or (lambda repo, policy: []))
    monkeypatch.setattr(loop, "sense_doors", lambda policy: [])
    monkeypatch.setattr(loop.clock_guard, "commit", lambda: {"state": "ok"})
    monkeypatch.setattr(loop, "raise_ticket", lambda conn, p, row: 1)
    monkeypatch.setattr(loop, "dispatch_incident", lambda conn, p, row: ("", ""))
    result = loop.tick(policy, "chidionyema/idp")
    conn = original_open(db)
    try:
        held = [r["id"] for r in loop.list_incidents(conn, state="open", limit=100)]
    finally:
        conn.close()
    return result, held


def test_every_observation_is_in_custody_before_any_cap(monkeypatch, tmp_path):
    five = [_incident(f"red run {n}") for n in range(5)]
    result, held = _tick_with(
        monkeypatch, tmp_path, lambda repo, policy: five, max_new=1
    )
    assert sorted(held) == sorted(i["id"] for i in five), (
        "a capped observation was dropped"
    )
    assert result["throttled"] == 4


def test_one_failing_sensor_does_not_hide_the_others(monkeypatch, tmp_path):
    def broken(repo, policy):
        raise loop.LoopError("gh is down")

    seen = [_incident("identity drift")]
    result, held = _tick_with(
        monkeypatch, tmp_path, broken, identity=lambda repo, policy: seen
    )
    assert held == [seen[0]["id"]], "the identity sensor was skipped because CI failed"
    assert result["sensor_failures"] == 1


def _closed_class(falsifier: str) -> dict:
    return {
        "class": "rfce-probe",
        "instances": ["idp#9126"],
        "gap": "g",
        "compensating_action": "c",
        "falsifier": falsifier,
        "status": "closed",
        "recurrence_checks": ["2026-12-04"],
    }


def _verify(tmp_path, monkeypatch, cls: dict, *, ticket: int = 9126, policy_off=False):
    ledger = tmp_path / "issue-classes.json"
    ledger.write_text(json.dumps({"classes": [cls]}), encoding="utf-8")
    settlement = {"class_ledger": str(ledger)}
    if policy_off:
        settlement["require_ca_chain"] = False
    row = {
        "id": "inc-1",
        "source": "ticket",
        "repo": "chidionyema/idp",
        "ticket": ticket,
        "detail": json.dumps({}),
    }
    return loop.verify_ca1_ca5_elimination(
        {"settlement": settlement}, row, "issue closed"
    )


def test_prose_is_not_a_falsifier(tmp_path, monkeypatch):
    ok, why = _verify(tmp_path, monkeypatch, _closed_class("we checked it by hand"))
    assert not ok and why.startswith("CA_FALSIFIER_NOT_EXECUTABLE"), why


def test_a_falsifier_that_fails_when_run_refuses_settlement(tmp_path, monkeypatch):
    monkeypatch.setattr(
        loop,
        "prove_falsifier",
        lambda settlement, repo, path: (False, "0" * 64, "1 failed"),
    )
    ok, why = _verify(tmp_path, monkeypatch, _closed_class("tests/test_clock_guard.py"))
    assert not ok and why.startswith("CA_FALSIFIER_FAILED"), why


def test_a_passing_falsifier_settles_with_its_receipt(tmp_path, monkeypatch):
    monkeypatch.setattr(
        loop, "prove_falsifier", lambda settlement, repo, path: (True, "ab" * 32, "ok")
    )
    ok, why = _verify(
        tmp_path, monkeypatch, _closed_class("see tests/test_clock_guard.py")
    )
    assert ok and "receipt abababababab" in why, why


def test_policy_cannot_switch_the_chain_off(tmp_path, monkeypatch):
    ok, why = _verify(tmp_path, monkeypatch, _closed_class("no test"), policy_off=True)
    assert not ok, (
        "require_ca_chain=false settled an incident with no executable falsifier"
    )


@pytest.mark.parametrize(
    ("instance", "ticket", "matches"),
    [
        ("idp#9126 credential race", 9126, True),
        ("idp#91 unrelated", 9126, False),
        ("#912", 91, False),
    ],
)
def test_a_class_maps_to_an_occurrence_exactly(instance, ticket, matches):
    assert loop._names_exactly(instance, f"#{ticket}") is matches


def test_a_lesson_that_does_not_propagate_is_recorded_as_debt():
    source = (ROOT / "platform/estate/libexec/incident-loop.py").read_text()
    assert 'event=f"lesson-propagation-debt: {propagated}"' in source
    assert "write_lesson(policy, lesson)\n    return finalize" not in source


def test_the_ci_receipt_binds_a_green_main_run_and_the_falsifier_blob(monkeypatch):
    calls = []

    def gh(args, timeout=45):
        calls.append(args[1])
        if "workflows/ci.yml/runs" in args[1]:
            return 0, "4242\t" + "c" * 40 + "\n", ""
        return (
            (0, "b" * 40 + "\n", "")
            if "tests/test_present.py" in args[1]
            else (1, "", "404")
        )

    monkeypatch.setattr(loop, "run_gh", gh)
    ok, receipt, detail = loop.ci_falsifier_receipt(
        "chidionyema/idp", "tests/test_present.py"
    )
    assert ok and len(receipt) == 64 and "ci run 4242" in detail
    assert "ref=" + "c" * 40 in calls[1], (
        "the blob must be read at the green commit itself"
    )
    ok, _, detail = loop.ci_falsifier_receipt("chidionyema/idp", "tests/test_absent.py")
    assert not ok and "is not in green main" in detail


@pytest.mark.parametrize(
    ("initial", "source", "complete", "verified", "after", "expected", "calls"),
    [
        ("open", "door", True, True, "closed", "SETTLED", 1),
        ("open", "door", True, False, "verified", "CLOSURE_PENDING", 1),
        ("open", "door", True, False, "open", "CORRECTION_REQUIRED", 1),
        ("open", "ci", False, True, "closed", "EVIDENCE_UNKNOWN", 0),
        ("open", "ci", True, True, "closed", "SETTLED", 1),
        ("closed", "ci", False, False, "closed", "SETTLED", 0),
        ("verified", "door", True, False, "verified", "CLOSURE_PENDING", 0),
    ],
)
def test_mandatory_deterministic_predispatch(
    monkeypatch, initial, source, complete, verified, after, expected, calls
):
    row = {"id": "i", "state": initial, "source": source}
    checked = []

    def verify(conn, policy, incident):
        checked.append(incident["id"])
        return verified

    monkeypatch.setattr(loop, "verify_incident", verify)
    monkeypatch.setattr(loop, "get_incident", lambda conn, ident: {"state": after})
    assert (
        loop.deterministic_pre_dispatch(None, {}, row, ci_complete=complete)
        == expected
    )
    assert len(checked) == calls


def test_missing_custody_cannot_dispatch_after_verification(monkeypatch):
    monkeypatch.setattr(loop, "verify_incident", lambda *args: False)
    monkeypatch.setattr(loop, "get_incident", lambda *args: None)
    with pytest.raises(loop.LoopError, match="custody disappeared"):
        loop.deterministic_pre_dispatch(
            None, {}, {"id": "i", "state": "open", "source": "door"}, ci_complete=True
        )
