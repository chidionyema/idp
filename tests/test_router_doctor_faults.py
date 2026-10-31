"""The router doctor's failure-mode registry must be operational, not documentary.

Every registered fault names a detector, a bounded remedy, the primitives that remedy must never
use, and the falsifier that proves it. The forbidden primitives are enforced by the primitives
themselves, so a remedy that reaches for one is refused at the moment it would run.

The cooldown is per fault: a fault healed again inside 10 minutes escalates instead of repeating
(a repeat every 120 s is what turned one false-positive check into a router restart loop), and an
unrelated fault stays independently remediable.
"""

from __future__ import annotations

import ast
import importlib.util
import inspect
import json
import os
import pathlib

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PATH = os.path.join(ROOT, "platform", "estate", "libexec", "router-doctor.py")


def _doctor():
    spec = importlib.util.spec_from_file_location("router_doctor_faults", PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _fault(d, fault_id):
    for fault in d.FAULTS:
        if fault.id == fault_id:
            return fault
    raise AssertionError("no fault %r in the registry" % fault_id)


def _calls_in(source, function_name):
    """The names called inside one function of the doctor source."""
    tree = ast.parse(source)
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name == function_name:
            calls = set()
            for inner in ast.walk(node):
                if isinstance(inner, ast.Call) and isinstance(inner.func, ast.Name):
                    calls.add(inner.func.id)
            return calls
    raise AssertionError("no function %r in the doctor source" % function_name)


# --------------------------------------------------------------------------------------
# the registry itself
# --------------------------------------------------------------------------------------


def test_every_registered_fault_names_a_detector_a_remedy_and_a_falsifier():
    d = _doctor()
    assert d.FAULTS
    for fault in d.FAULTS:
        assert callable(fault.check), fault.id
        assert fault.remedy is not None or fault.resolve is not None, fault.id
        assert fault.forbidden, fault.id
        assert fault.uses, fault.id
        assert fault.falsifier, fault.id
        assert fault.fix or fault.resolve, fault.id


def test_the_falsifier_named_by_every_fault_exists_in_this_file():
    d = _doctor()
    with open(__file__, encoding="utf-8") as fh:
        body = fh.read()
    for fault in d.FAULTS:
        assert "def %s(" % fault.falsifier in body, fault.id


def test_the_known_router_faults_are_all_registered():
    d = _doctor()
    ids = {f.id for f in d.FAULTS}
    assert {
        "launchd",
        "liveliness",
        "oauth-patch",
        "lanes",
        "settings",
        "bypass",
        "max-token",
        "e2e",
    } <= ids


def test_no_fault_forbids_nothing():
    d = _doctor()
    for fault in d.FAULTS:
        assert fault.forbidden, "%s forbids nothing" % fault.id


def test_the_restage_primitive_is_forbidden_for_every_fault_that_is_not_a_render_fault():
    d = _doctor()
    for fault in d.FAULTS:
        if fault.uses == d.RESTAGE:
            assert d.RESTAGE not in fault.forbidden, fault.id
        else:
            assert d.RESTAGE in fault.forbidden, fault.id


def test_the_kickstart_primitive_is_forbidden_for_the_render_faults():
    d = _doctor()
    for fault in d.FAULTS:
        if fault.uses == d.RESTAGE:
            assert d.KICKSTART in fault.forbidden, fault.id


def test_the_e2e_fault_depends_on_the_faults_that_make_its_measurement_meaningful():
    d = _doctor()
    e2e = _fault(d, "e2e")
    assert "liveliness" in e2e.depends
    assert "lanes" in e2e.depends
    assert "max-token" in e2e.depends


# --------------------------------------------------------------------------------------
# the forbidden primitives are enforced, not documented
# --------------------------------------------------------------------------------------


def test_the_restage_primitive_refuses_to_run_when_the_fault_forbids_it():
    d = _doctor()
    with d.forbidden_primitives((d.RESTAGE,)):
        with pytest.raises(d.Fix):
            d.reinstall("because the router is serving")


def test_the_restage_primitive_runs_when_the_fault_allows_it():
    d = _doctor()
    d.install_source = lambda: pathlib.Path("/tmp/fake-install-source")
    d.sh = lambda *a, **k: (0, "ok")
    with d.forbidden_primitives(()):
        out = d.reinstall("allowed")
    assert "rc=0" in out


def test_the_kickstart_primitive_refuses_to_run_when_the_fault_forbids_it():
    d = _doctor()
    with d.forbidden_primitives((d.KICKSTART,)):
        with pytest.raises(d.Fix):
            d.kickstart("com.estate.litellm-front")


def test_the_launchd_fault_is_healed_by_a_kickstart_and_never_by_a_restage():
    d = _doctor()
    fault = _fault(d, "launchd")
    assert fault.uses == d.KICKSTART
    assert d.RESTAGE in fault.forbidden
    restaged = []
    d.reinstall = lambda *a, **k: restaged.append(a)
    d.launchd_status = lambda: [("com.estate.litellm-front", "not loaded")]
    d.kickstart = lambda label, timeout=20: (0, "")
    with d.forbidden_primitives(fault.forbidden):
        fault.remedy()
    assert restaged == []


def test_the_liveliness_fault_is_healed_by_a_kickstart_and_never_by_a_restage():
    d = _doctor()
    fault = _fault(d, "liveliness")
    assert fault.uses == d.KICKSTART
    assert d.RESTAGE in fault.forbidden
    restaged = []
    d.reinstall = lambda *a, **k: restaged.append(a)
    d.router_labels = lambda: ["com.estate.litellm-front"]
    d.kickstart = lambda label, timeout=20: (0, "")
    d.wait_live = lambda timeout=45: True
    with d.forbidden_primitives(fault.forbidden):
        fault.remedy()
    assert restaged == []


def test_the_oauth_patch_fault_is_healed_by_a_restage_and_never_by_a_kickstart():
    d = _doctor()
    fault = _fault(d, "oauth-patch")
    assert fault.uses == d.RESTAGE
    assert d.KICKSTART in fault.forbidden
    kicked = []
    d.kickstart = lambda label, timeout=20: kicked.append(label)
    d.install_source = lambda: pathlib.Path("/tmp/fake-install-source")
    d.sh = lambda *a, **k: (0, "ok")
    with d.forbidden_primitives(fault.forbidden):
        fault.remedy()
    assert kicked == []


def test_the_lanes_fault_is_healed_by_a_restage_and_never_by_a_kickstart():
    d = _doctor()
    fault = _fault(d, "lanes")
    assert fault.uses == d.RESTAGE
    assert d.KICKSTART in fault.forbidden
    kicked = []
    d.kickstart = lambda label, timeout=20: kicked.append(label)
    d.install_source = lambda: pathlib.Path("/tmp/fake-install-source")
    d.sh = lambda *a, **k: (0, "ok")
    with d.forbidden_primitives(fault.forbidden):
        fault.remedy()
    assert kicked == []


def test_the_settings_fault_is_healed_by_rewriting_the_file_and_never_by_a_restage():
    d = _doctor()
    fault = _fault(d, "settings")
    assert fault.uses == d.REWRITE
    assert d.RESTAGE in fault.forbidden
    restaged = []
    d.reinstall = lambda *a, **k: restaged.append(a)
    with d.forbidden_primitives(fault.forbidden):
        try:
            fault.remedy()
        except d.Fix:
            pass
    assert restaged == []


def test_the_bypass_fault_is_healed_by_removing_the_bypass_and_never_by_a_restage():
    d = _doctor()
    fault = _fault(d, "bypass")
    assert fault.uses == d.REMOVE
    assert d.RESTAGE in fault.forbidden
    restaged = []
    d.reinstall = lambda *a, **k: restaged.append(a)
    d.STAGE = pathlib.Path("/tmp/nonexistent-stage-for-test")
    d.sh = lambda *a, **k: (1, "")
    with d.forbidden_primitives(fault.forbidden):
        fault.remedy()
    assert restaged == []


def test_the_token_fault_is_healed_by_refreshing_the_login_and_never_by_a_restage():
    d = _doctor()
    fault = _fault(d, "max-token")
    assert fault.uses == d.REFRESH
    assert d.RESTAGE in fault.forbidden
    restaged = []
    d.reinstall = lambda *a, **k: restaged.append(a)
    d.sh = lambda *a, **k: (0, "ok")
    d.claude_config_dir = lambda: pathlib.Path("/tmp/fake-cc-dir")
    with d.forbidden_primitives(fault.forbidden):
        fault.remedy()
    assert restaged == []


def test_the_e2e_fault_dispatches_to_the_cause_specific_remedy_and_never_to_a_generic_one():
    d = _doctor()
    fault = _fault(d, "e2e")
    d.check_e2e.last = '{"error":{"message":"x-api-key header is required"}}'
    remedy, fix = fault.plan()
    assert remedy is d.heal_patch
    assert "clean_headers" in fix
    d.check_e2e.last = '{"error":{"message":"something nobody has seen"}}'
    remedy, fix = fault.plan()
    assert remedy is None
    assert "E2E_CAUSES" in fix


def test_an_e2e_remedy_is_checked_against_the_fault_that_owns_it():
    """The e2e fault may not forbid the restage that the oauth-patch fault needs."""
    d = _doctor()
    e2e = _fault(d, "e2e")
    patch = _fault(d, "oauth-patch")
    assert d.forbidden_for(e2e, patch.remedy) == patch.forbidden
    assert d.RESTAGE not in d.forbidden_for(e2e, patch.remedy)


# --------------------------------------------------------------------------------------
# the per-fault cooldown
# --------------------------------------------------------------------------------------


def _state_file(d, tmp_path, monkeypatch):
    path = tmp_path / "router-doctor.state.json"
    monkeypatch.setattr(d, "STATE_FILE", path)
    return path


def _run(d, monkeypatch, tmp_path, faults, owners=None):
    """Run the doctor over a synthetic registry, with everything real stubbed out."""
    monkeypatch.setattr(d, "FAULTS", faults)
    monkeypatch.setattr(d, "FAULT_BY_REMEDY", owners or {})
    monkeypatch.setattr(d, "MODE", "heal")
    monkeypatch.setattr(d, "HEAL", True)
    monkeypatch.setattr(d, "LAST", tmp_path / "last")
    monkeypatch.setattr(d, "ALERTS", tmp_path / "alerts" / "inbox.jsonl")
    monkeypatch.setattr(d, "OUT", [])
    return d.main()


def test_the_heal_state_is_persisted_per_fault(tmp_path, monkeypatch):
    d = _doctor()
    path = _state_file(d, tmp_path, monkeypatch)
    state = d.load_state()
    entry = d.fault_entry(state, "lanes")
    entry["last_heal"] = 1234.0
    entry["heals"] = 1
    d.save_state(state)
    again = d.load_state()
    assert again["faults"]["lanes"]["last_heal"] == 1234.0
    assert again["faults"]["lanes"]["heals"] == 1
    assert json.loads(path.read_text())["faults"]["lanes"]["heals"] == 1


def test_a_failed_heal_attempt_is_also_recorded(tmp_path, monkeypatch):
    """A remedy that raises Fix every 120 s is the restart loop under another name."""
    d = _doctor()
    _state_file(d, tmp_path, monkeypatch)
    attempts = []

    def failing():
        return False, "still broken"

    def remedy():
        attempts.append(1)
        raise d.Fix("the bounded remedy did not clear it")

    fault = d.Fault(id="lanes", check=failing, remedy=remedy, forbidden=(d.RESTAGE,))
    _run(d, monkeypatch, tmp_path, (fault,), {remedy: fault})
    assert len(attempts) == 1
    state = d.load_state()
    assert state["faults"]["lanes"]["heals"] == 1
    assert state["faults"]["lanes"]["last_attempt"] > 0
    # the second run must escalate, not repeat the failing remedy
    _run(d, monkeypatch, tmp_path, (fault,), {remedy: fault})
    assert len(attempts) == 1
    assert "ESCALATED" in "\n".join(d.OUT)


def test_a_repeated_heal_inside_the_cooldown_escalates_instead_of_repeating(
    tmp_path, monkeypatch
):
    d = _doctor()
    _state_file(d, tmp_path, monkeypatch)
    healed = []

    def failing():
        return False, "still broken"

    def remedy():
        healed.append(1)
        return "did something"

    fault = d.Fault(id="lanes", check=failing, remedy=remedy, forbidden=(d.RESTAGE,))
    _run(d, monkeypatch, tmp_path, (fault,), {remedy: fault})
    assert len(healed) == 1
    first = "\n".join(d.OUT)
    assert "HEALED" in first or "FIX:" in first

    # the second run, inside the cooldown, must escalate and not heal again
    _run(d, monkeypatch, tmp_path, (fault,), {remedy: fault})
    assert len(healed) == 1
    assert "ESCALATED" in "\n".join(d.OUT)


def test_a_repeat_after_the_cooldown_heals_again(tmp_path, monkeypatch):
    d = _doctor()
    _state_file(d, tmp_path, monkeypatch)
    healed = []

    def failing():
        return False, "still broken"

    def remedy():
        healed.append(1)
        return "did something"

    fault = d.Fault(id="lanes", check=failing, remedy=remedy, forbidden=(d.RESTAGE,))
    _run(d, monkeypatch, tmp_path, (fault,), {remedy: fault})
    state = d.load_state()
    state["faults"]["lanes"]["last_attempt"] -= d.COOLDOWN_S + 1
    d.save_state(state)
    _run(d, monkeypatch, tmp_path, (fault,), {remedy: fault})
    assert len(healed) == 2


def test_an_unrelated_fault_stays_independently_remediable_inside_a_cooldown(
    tmp_path, monkeypatch
):
    d = _doctor()
    _state_file(d, tmp_path, monkeypatch)
    healed = []

    def failing():
        return False, "still broken"

    def remedy_a():
        healed.append("a")
        return "did a"

    def remedy_b():
        healed.append("b")
        return "did b"

    fault_a = d.Fault(
        id="lanes", check=failing, remedy=remedy_a, forbidden=(d.RESTAGE,)
    )
    fault_b = d.Fault(
        id="settings", check=failing, remedy=remedy_b, forbidden=(d.RESTAGE,)
    )
    owners = {remedy_a: fault_a, remedy_b: fault_b}
    _run(d, monkeypatch, tmp_path, (fault_a, fault_b), owners)
    assert healed == ["a", "b"]
    # the second run: both are inside their own cooldown, neither heals again
    healed.clear()
    _run(d, monkeypatch, tmp_path, (fault_a, fault_b), owners)
    assert healed == []


# --------------------------------------------------------------------------------------
# the run: every check runs, dependents are skipped only after a prerequisite failed
# --------------------------------------------------------------------------------------


def test_every_check_runs_even_when_an_earlier_one_fails(tmp_path, monkeypatch):
    d = _doctor()
    _state_file(d, tmp_path, monkeypatch)
    ran = []

    def bad():
        ran.append("bad")
        return False, "broken"

    def good():
        ran.append("good")
        return True, "fine"

    fault_bad = d.Fault(
        id="first", check=bad, remedy=lambda: "x", forbidden=(d.RESTAGE,)
    )
    fault_good = d.Fault(
        id="second", check=good, remedy=lambda: "x", forbidden=(d.RESTAGE,)
    )
    monkeypatch.setattr(d, "MODE", "diagnose")
    monkeypatch.setattr(d, "HEAL", False)
    monkeypatch.setattr(d, "LAST", tmp_path / "last")
    monkeypatch.setattr(d, "ALERTS", tmp_path / "alerts" / "inbox.jsonl")
    monkeypatch.setattr(d, "OUT", [])
    monkeypatch.setattr(d, "FAULTS", (fault_bad, fault_good))
    monkeypatch.setattr(d, "FAULT_BY_REMEDY", {})

    assert d.main() == 1
    assert ran == ["bad", "good"]


def test_a_dependent_check_is_skipped_only_after_its_prerequisite_failed(
    tmp_path, monkeypatch
):
    d = _doctor()
    _state_file(d, tmp_path, monkeypatch)
    ran = []

    def bad():
        ran.append("bad")
        return False, "broken"

    def dependent():
        ran.append("dependent")
        return True, "fine"

    fault_bad = d.Fault(
        id="first", check=bad, remedy=lambda: "x", forbidden=(d.RESTAGE,)
    )
    fault_dep = d.Fault(
        id="second",
        check=dependent,
        remedy=lambda: "x",
        forbidden=(d.RESTAGE,),
        depends=("first",),
    )
    monkeypatch.setattr(d, "MODE", "diagnose")
    monkeypatch.setattr(d, "HEAL", False)
    monkeypatch.setattr(d, "LAST", tmp_path / "last")
    monkeypatch.setattr(d, "ALERTS", tmp_path / "alerts" / "inbox.jsonl")
    monkeypatch.setattr(d, "OUT", [])
    monkeypatch.setattr(d, "FAULTS", (fault_bad, fault_dep))
    monkeypatch.setattr(d, "FAULT_BY_REMEDY", {})

    d.main()
    assert ran == ["bad"]


def test_a_check_that_raises_is_a_fault_and_not_a_crash(tmp_path, monkeypatch):
    d = _doctor()
    _state_file(d, tmp_path, monkeypatch)

    def raising():
        raise RuntimeError("boom")

    fault = d.Fault(
        id="launchd", check=raising, remedy=lambda: "x", forbidden=(d.RESTAGE,)
    )
    monkeypatch.setattr(d, "MODE", "diagnose")
    monkeypatch.setattr(d, "HEAL", False)
    monkeypatch.setattr(d, "LAST", tmp_path / "last")
    monkeypatch.setattr(d, "ALERTS", tmp_path / "alerts" / "inbox.jsonl")
    monkeypatch.setattr(d, "OUT", [])
    monkeypatch.setattr(d, "FAULTS", (fault,))
    monkeypatch.setattr(d, "FAULT_BY_REMEDY", {})

    assert d.main() == 1
    assert "boom" in "\n".join(d.OUT)


def test_an_unknown_fault_never_reaches_the_generic_restage(tmp_path, monkeypatch):
    """An unknown failure must fail loudly, not restart the router every 120 seconds."""
    d = _doctor()
    _state_file(d, tmp_path, monkeypatch)
    restaged = []
    d.reinstall = lambda *a, **k: restaged.append(a)

    def failing():
        return False, "unrecognised failure"

    fault = d.Fault(
        id="e2e",
        check=failing,
        resolve=lambda: (None, "unrecognised failure"),
        forbidden=(d.RESTAGE,),
    )
    _run(d, monkeypatch, tmp_path, (fault,))
    assert restaged == []


def test_the_registry_declares_no_generic_restage_remedy():
    """No fault may name a remedy that is the generic reinstall."""
    d = _doctor()
    for fault in d.FAULTS:
        assert fault.remedy is not d.reinstall or fault.uses == d.RESTAGE


def test_the_doctor_source_has_no_generic_install_in_a_launchd_or_liveliness_remedy():
    with open(PATH, encoding="utf-8") as fh:
        source = fh.read()
    assert "reinstall" not in _calls_in(source, "heal_launchd")
    assert "reinstall" not in _calls_in(source, "heal_live")


def test_the_state_file_lives_next_to_the_other_estate_state():
    d = _doctor()
    assert d.STATE_FILE.name == "router-doctor.state.json"
    assert d.STATE_FILE.parent == d.HOME / ".estate"
    assert inspect.signature(d.load_state).parameters == {}
