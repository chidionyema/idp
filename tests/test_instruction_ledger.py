"""The law of instruction conservation (founder, 2026-12-01), with a real day as its test case.

TODAY is the founder's own instruction sequence of 2026-11-30, as issued in one session: twelve
instructions, reports delivered, branches pushed, nothing independently verified operating. The
law says every one of them is still outstanding; a ledger that loses any is broken.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location(
    "instruction_ledger",
    ROOT / "platform" / "estate" / "governance" / "instruction_ledger.py",
)
L = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(L)

TODAY = [
    (
        "I-01",
        "2026-11-30T17:43:00Z",
        "How did previous session work go; tell us where the estate is",
    ),
    (
        "I-02",
        "2026-11-30T17:45:00Z",
        "Reconcile Chronos: calendar, registry, FLOW, KARMA vs execution",
    ),
    ("I-03", "2026-11-30T17:51:00Z", "I need to see action, less talking"),
    ("I-04", "2026-11-30T17:53:00Z", "All requests should be Telegram only"),
    (
        "I-05",
        "2026-11-30T18:08:00Z",
        "Focus on Chronos #7799 and the private Argon candidates",
    ),
    (
        "I-06",
        "2026-11-30T18:09:00Z",
        "No one has the authority to turn it off; eliminate that loophole",
    ),
    (
        "I-07",
        "2026-11-30T18:16:00Z",
        "Recoverability must be independent; account for all your work",
    ),
    (
        "I-08",
        "2026-11-30T18:18:00Z",
        "Solve it how an antibiotic would, Chronos obligations tied in",
    ),
    (
        "I-09",
        "2026-11-30T18:32:00Z",
        "No failure: arrest at root (red PR on the founder's phone)",
    ),
    (
        "I-10",
        "2026-11-30T18:48:00Z",
        "Nothing fails more than once: class and root cause eliminated",
    ),
    (
        "I-11",
        "2026-11-30T18:54:00Z",
        "Option 3: only the Greenlane opens pull requests",
    ),
    (
        "I-12",
        "2026-11-30T20:26:00Z",
        "Time is first class: every state bound in seconds, SLA 300 s",
    ),
]
SUPERSEDES = [("I-11", "I-09")]  # the decision narrowed the earlier arrest to identity


def seed(path: Path) -> None:
    for iid, at, text in TODAY:
        body = {
            "text": text,
            "issuer": "founder",
            "surface": "chat",
            "authority": "founder",
        }
        L.append(str(path), "issued", iid, "founder-intake", body, at=at)


@pytest.fixture
def led(tmp_path):
    p = tmp_path / "instructions.jsonl"
    seed(p)
    return p


def test_a_day_of_instructions_is_conserved(led):
    out = {r["id"] for r in L.outstanding(L.read(str(led)))}
    assert out == {iid for iid, _, _ in TODAY}


def test_the_chain_holds_and_an_edit_breaks_it(led):
    events = L.read(str(led))
    assert L.verify(events) is None
    edited = [dict(e) for e in events]
    edited[4] = {**edited[4], "body": {**edited[4]["body"], "text": "softened"}}
    assert L.verify(edited) == 4


def test_a_deleted_line_breaks_the_chain(led):
    events = L.read(str(led))
    assert L.verify(events[:3] + events[4:]) == 3


def test_nothing_is_appended_to_a_broken_ledger(led):
    lines = led.read_text().splitlines()
    i = next(n for n, line in enumerate(lines) if "Telegram" in line)
    lines[i] = lines[i].replace("Telegram", "Slack")
    led.write_text("\n".join(lines) + "\n")
    with pytest.raises(L.Refused, match="broken at seq"):
        L.append(str(led), "intent", "I-01", "a", {"intent": "x"})


def test_an_instruction_text_is_never_rewritten(led):
    with pytest.raises(L.Refused, match="already issued"):
        L.append(
            str(led),
            "issued",
            "I-04",
            "agent",
            {
                "text": "chat is fine",
                "issuer": "founder",
                "surface": "chat",
                "authority": "founder",
            },
        )


def test_fulfilment_needs_independent_passing_evidence(led):
    ev = {
        "cmd": "pytest t",
        "exit": 0,
        "output_sha256": "ab" * 32,
        "verifier": "claude-x",
    }
    e = L.append(str(led), "evidence", "I-12", "claude-x", ev)
    with pytest.raises(L.Refused, match="independently"):
        L.append(str(led), "fulfilled", "I-12", "claude-x", {"evidence": e["seq"]})
    red = L.append(
        str(led),
        "evidence",
        "I-12",
        "greenlane",
        {**ev, "exit": 1, "verifier": "greenlane"},
    )
    with pytest.raises(L.Refused, match="failed"):
        L.append(str(led), "fulfilled", "I-12", "claude-x", {"evidence": red["seq"]})
    ok = L.append(
        str(led), "evidence", "I-12", "greenlane", {**ev, "verifier": "greenlane"}
    )
    L.append(str(led), "fulfilled", "I-12", "claude-x", {"evidence": ok["seq"]})
    assert "I-12" not in {r["id"] for r in L.outstanding(L.read(str(led)))}


def test_only_the_founder_withdraws_and_supersession_names_its_successor(led):
    with pytest.raises(L.Refused, match="founder"):
        L.append(str(led), "withdrawn", "I-03", "agent", {"authority": "agent"})
    for new, old in SUPERSEDES:
        L.append(
            str(led),
            "relation",
            new,
            "founder-intake",
            {"rel": "supersedes", "other": old},
        )
        L.append(str(led), "superseded", old, "founder-intake", {"by": new})
    assert L.project(L.read(str(led)))["I-09"]["state"] == "superseded"


def test_a_terminal_instruction_takes_no_further_transition(led):
    L.append(str(led), "withdrawn", "I-03", "founder", {"authority": "founder"})
    with pytest.raises(L.Refused, match="terminal"):
        L.append(str(led), "intent", "I-03", "agent", {"intent": "revive"})


def test_an_obligation_is_bound_by_the_300s_sla(led):
    with pytest.raises(L.Refused, match="deadline_s"):
        L.append(
            str(led), "obligation", "I-02", "a", {"obligation": "o", "deadline_s": 3600}
        )
    L.append(
        str(led),
        "obligation",
        "I-02",
        "a",
        {"obligation": "reconcile", "deadline_s": 300},
    )


def test_no_event_for_an_instruction_never_issued(led):
    with pytest.raises(L.Refused, match="never issued"):
        L.append(str(led), "intent", "I-99", "a", {"intent": "x"})


def test_founder_intake_appends_the_issued_event(tmp_path, monkeypatch):
    monkeypatch.setenv("ESTATE_GOVERNANCE_HOME", str(tmp_path))
    spec = importlib.util.spec_from_file_location(
        "estate_gov.founder_intake",
        ROOT / "platform" / "estate" / "governance" / "founder_intake.py",
        submodule_search_locations=None,
    )
    import sys

    sys.path.insert(0, str(ROOT / "platform" / "estate"))
    try:
        from governance import founder_intake  # type: ignore[import-not-found]
    finally:
        sys.path.pop(0)
    rec = founder_intake.intake("never ship red. prove it.", publish_to_memory=False)
    events = L.read(str(tmp_path / "instructions.jsonl"))
    assert [e["kind"] for e in events] == ["issued"] and events[0]["id"] == rec["id"]
    assert events[0]["body"]["text"] == "never ship red. prove it."
    assert spec is not None


def conservation_breaks() -> int:
    """Rules the ledger fails on today's test case: 0 when the law holds."""
    import tempfile

    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "i.jsonl"
        seed(p)
        events = L.read(str(p))
        breaks = int(len(L.outstanding(events)) != len(TODAY))
        breaks += int(L.verify(events) is not None)
        tampered = [dict(e) for e in events]
        tampered[0] = {**tampered[0], "at": "1970-01-01T00:00:00Z"}
        breaks += int(L.verify(tampered) is None)
        return breaks


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(f"optimus.instructions.conservation_breaks={conservation_breaks()}")
    if "--outstanding" in sys.argv:
        print(json.dumps([r["id"] for r in L.outstanding(L.read(L.default_path()))]))


# -- reconciliation (founder, 2026-12-01): the ledger is binding only while it is reconciled --

NOW = L._ts("2026-12-01T02:05:00Z")


def _dims(found, iid=None):
    return sorted({f["dimension"] for f in found if iid is None or f["id"] == iid})


def test_a_day_with_no_intent_and_no_obligation_is_two_findings_each(led):
    found = L.reconcile(L.read(str(led)), NOW)
    for iid, _, _ in TODAY:
        assert _dims(found, iid) == ["intent", "obligation"], iid
    assert any(
        f["dimension"] == "economic" and "UNMEASURED" in f["action"] for f in found
    )


def test_an_uncaptured_ingress_prompt_is_an_instruction_finding(led):
    ingress = [{"id": "prompt-20261201T020300Z-abc123", "ts": "2026-12-01T02:03:00Z"}]
    found = L.reconcile(L.read(str(led)), NOW, ingress)
    assert [f["id"] for f in found if f["dimension"] == "instruction"] == [
        ingress[0]["id"]
    ]


def test_a_missed_deadline_is_execution_and_failing_evidence_is_reality(led):
    p = str(led)
    L.append(
        p,
        "intent",
        "I-12",
        "otto",
        {"intent": "time-bound every state"},
        at="2026-12-01T02:00:00Z",
    )
    L.append(
        p,
        "obligation",
        "I-12",
        "otto",
        {"obligation": "bound", "deadline_s": 60},
        at="2026-12-01T02:00:00Z",
    )
    assert _dims(L.reconcile(L.read(p), NOW), "I-12") == ["execution"]
    ev = {
        "cmd": "pytest t",
        "exit": 1,
        "output_sha256": "cd" * 32,
        "verifier": "greenlane",
    }
    L.append(p, "evidence", "I-12", "greenlane", ev, at="2026-12-01T02:04:00Z")
    assert _dims(L.reconcile(L.read(p), NOW), "I-12") == ["reality"]


def test_degraded_fulfilment_is_a_temporal_finding(led):
    p = str(led)
    ev = {
        "cmd": "pytest t",
        "exit": 0,
        "output_sha256": "ef" * 32,
        "verifier": "greenlane",
    }
    e = L.append(p, "evidence", "I-11", "greenlane", ev, at="2026-11-30T19:00:00Z")
    L.append(
        p,
        "fulfilled",
        "I-11",
        "claude-x",
        {"evidence": e["seq"]},
        at="2026-11-30T19:00:01Z",
    )
    assert _dims(L.reconcile(L.read(p), NOW), "I-11") == ["temporal"]


def test_a_tampered_ledger_is_one_constitutional_finding(led):
    events = [dict(e) for e in L.read(str(led))]
    events[1] = {**events[1], "actor": "someone-else"}
    found = L.reconcile(events, NOW)
    assert [f["dimension"] for f in found] == ["constitutional"]


def test_the_snapshot_chronos_supervises(led):
    snap = L.snapshot(str(led), NOW)
    assert snap["reconciledAt"] == "2026-12-01T02:05:00Z" and snap["chain"] == "intact"
    assert snap["by_state"]["outstanding"] == 12 and snap["tip"] == L.tip(str(led))


def _clocks():
    from importlib.machinery import SourceFileLoader

    loader = SourceFileLoader(
        "idp_estate_clocks", str(ROOT / "bin" / "idp-estate-clocks")
    )
    spec = importlib.util.spec_from_loader("idp_estate_clocks", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def test_chronos_supervises_the_reconciler_from_off_its_host():
    import datetime as dt

    C = _clocks()
    reg = json.loads((ROOT / "legions" / "estate-clocks.json").read_text())
    ob = next(o for o in reg["obligations"] if o["id"] == "instruction-reconcile")
    now = dt.datetime(2026, 12, 1, 2, 5, tzinfo=dt.timezone.utc)

    def at(stamp, chain="intact"):
        return lambda ref, file: {"reconciledAt": stamp, "chain": chain}

    def grade(read):
        return C._grade_state_ref(ob, {}, now, ob["max_age_minutes"], read=read)

    assert grade(at("2026-12-01T02:04:00Z"))["verdict"] == C.OK
    assert grade(at("2026-12-01T01:58:00Z"))["verdict"] == C.MISSED  # stalled 7 min
    assert grade(at("2026-12-01T02:04:30Z", "broken at 3"))["verdict"] == C.MISSED

    def dead(ref, file):
        raise RuntimeError("couldn't find remote ref")

    assert grade(dead)["verdict"] == C.MISSED  # never published
