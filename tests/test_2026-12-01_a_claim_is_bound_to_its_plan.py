"""A claim is bound to one founder instruction and one complete plan (idp#8835, #7909).

The claim line names the instruction and the digest of the plan, the comment renders the plan,
the commit trailers repeat both, and claim-gate reads the same line. The plan is the session's own
ledger replayed by plan.py, so the claim cannot say more (or less) than the agent declared.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import re
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
HB0, HB1 = "2026-12-01T09:00:00Z", "2026-12-01T09:15:00Z"
DIGEST = "d" * 64


def _load(name: str, rel: str):
    loader = importlib.machinery.SourceFileLoader(name, str(ROOT / rel))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


CO = _load("claim_open_bound", "bin/claim-open")
GATE = _load("claim_gate_bound", "bin/claim-gate")


def _ledger(tmp_path: Path, *, instruction="INS-00004", skip=()):
    plans = tmp_path / "plans"
    plans.mkdir()
    ev = [
        (
            "declare_plan",
            {
                "goal": "Bind every claim to one instruction and one complete plan",
                "subgoals": [{"id": "g1", "text": "validate the claim contract"}],
                "instruction_id": instruction,
                "prompt": "founder-a",
            },
        ),
        (
            "add_bdd",
            {"goal_id": "g1", "given": "a claim", "when": "opened", "then": "bound"},
        ),
        ("address_edgecases", {"goal_id": "g1", "edgecases": ["an incomplete plan"]}),
        ("address_2nd_order_effects", {"goal_id": "g1", "effects": ["one parser"]}),
    ]
    rows = [{"tool": t, "args": a} for t, a in ev if t not in skip]
    (plans / "s1.jsonl").write_text("\n".join(json.dumps(r) for r in rows) + "\n")
    return plans


def test_the_digest_is_a_pure_function_of_the_plan(tmp_path):
    plans = _ledger(tmp_path)
    one = CO.claim_plan("s1", "INS-00004", ledger_dir=plans)
    two = CO.claim_plan("s1", "INS-00004", ledger_dir=plans)
    assert one == two and re.fullmatch(r"[0-9a-f]{64}", one[1])


def test_another_instruction_is_refused_by_name(tmp_path):
    plans = _ledger(tmp_path, instruction="INS-00009")
    with pytest.raises(CO.ClaimPreconditionError, match="INS-00009.*not INS-00004"):
        CO.claim_plan("s1", "INS-00004", ledger_dir=plans)


@pytest.mark.parametrize(
    ("skip", "needle"),
    [
        (("add_bdd",), "BDD"),
        (("address_edgecases",), "edge cases"),
        (("address_2nd_order_effects",), "second-order"),
    ],
)
def test_each_missing_part_of_the_plan_is_named(tmp_path, skip, needle):
    plans = _ledger(tmp_path, skip=skip)
    with pytest.raises(CO.ClaimPreconditionError, match=needle):
        CO.claim_plan("s1", "INS-00004", ledger_dir=plans)


def test_no_plan_at_all_says_how_to_declare_one(tmp_path):
    plans = tmp_path / "plans"
    plans.mkdir()
    with pytest.raises(CO.ClaimPreconditionError, match="declare_plan"):
        CO.claim_plan("nobody", "INS-00004", ledger_dir=plans)


def test_the_bound_claim_line_is_the_one_the_gate_reads():
    plan = {
        "goal": "g" * 30,
        "subgoals": [{"id": "g1", "text": "t" * 20}],
        "bdd": {},
        "edgecases": {},
        "effects": {},
    }
    body = CO.claim_body(
        "me", "INS-00004", plan, DIGEST, ["bin/a", "bin/b"], HB0, "f" * 64
    )
    seen = GATE.CLAIM.search(body)
    assert seen and seen["agent"] == "me" and seen["paths"] == "bin/a,bin/b"
    assert f"instruction=INS-00004 plan={DIGEST} foresight={'f' * 64}" in seen["keys"]
    assert CO.CLAIM_LINE.search(body)["keys"] == seen["keys"], "one parser, two readers"


def test_a_renewal_keeps_the_binding_and_widens_the_paths_in_place():
    plan = {"goal": "g" * 30, "subgoals": [], "bdd": {}, "edgecases": {}, "effects": {}}
    first = CO.claim_body("me", "INS-00004", plan, DIGEST, ["bin/a"], HB0)
    action, cid, body = CO.plan_stamp([{"id": 7, "body": first}], "me", ["bin/b"], HB1)
    assert (action, cid) == ("edit", 7)
    kept = GATE.CLAIM.search(body)
    assert kept["paths"] == "bin/a,bin/b" and kept["hb"] == HB1
    assert f"instruction=INS-00004 plan={DIGEST}" in kept["keys"]


def test_a_changed_plan_replaces_the_binding_on_renewal():
    bound = {"instruction": "INS-00004", "plan": "e" * 64, "foresight": ""}
    old = f"CLAIM agent=me model=opus instruction=INS-00004 plan={DIGEST} paths=bin/a heartbeat={HB0}"
    _, _, body = CO.plan_stamp([{"id": 3, "body": old}], "me", [], HB1, bound)
    keys = GATE.CLAIM.search(body)["keys"]
    assert "model=opus" in keys and f"plan={'e' * 64}" in keys and DIGEST not in keys


def test_a_legacy_claim_still_renews_unbound():
    old = f"CLAIM agent=me paths=bin/a heartbeat={HB0}"
    _, _, body = CO.plan_stamp([{"id": 3, "body": old}], "me", [], HB1)
    assert body == f"CLAIM agent=me paths=bin/a heartbeat={HB1}"


def test_trailers_are_added_once_and_never_duplicated():
    once = CO.with_trailers("fix: x", 9, "me", "INS-00004", DIGEST)
    twice = CO.with_trailers(once, 9, "me", "INS-00004", DIGEST)
    assert once == twice
    for line in ("Claim: #9", "Agent: me", "Instruction: INS-00004", f"Plan: {DIGEST}"):
        assert line in once.splitlines()


def test_the_foresight_receipt_digest_rides_the_claim(tmp_path, monkeypatch):
    fake = type(sys)("foresight")
    fake.ledger_state = lambda session: ({"goal": "x"}, {"digest": "9" * 64})
    monkeypatch.setitem(sys.modules, "foresight", fake)
    assert CO._foresight_digest("s1") == "9" * 64
    fake.ledger_state = lambda session: (None, None)
    assert CO._foresight_digest("s1") == ""
    fake.ledger_state = lambda session: 1 / 0
    assert CO._foresight_digest("s1") == "", (
        "an unreadable assessment is none, not a refusal"
    )


def test_no_gh_call_in_the_claim_path_is_graphql():
    """Opening, reading and posting a claim are REST: `gh issue ...` and `gh repo view` are
    GraphQL, refused with HTTP 403 in some sessions (measured 2026-11-30 and 2026-12-01)."""
    src = (ROOT / "bin" / "claim-open").read_text()
    assert not re.search(r'\bgh\(\s*"(issue|repo|pr)"', src)
