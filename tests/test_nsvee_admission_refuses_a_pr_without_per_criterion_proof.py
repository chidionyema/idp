"""No proof, no PR: a candidate is admitted only with a result for every criterion (idp#8369, #8455).

The receipt module already proved a tree VERIFIED. That is not enough to raise a pull request:
the founder's directive (2026-12-01) asks for a result per criterion of the frozen contract, bound
to the exact candidate, with no skipped, failed, BLIND or missing row. `admission_refusals` is the
pure check; this file is its falsifier: one known-good it must admit and each known-bad it must
refuse, so a check that always answers "admitted" (or always "refused") fails here.
"""

from __future__ import annotations

import copy
import importlib.util
import sys
from pathlib import Path

MODULE_PATH = (
    Path(__file__).resolve().parents[1] / "platform" / "estate" / "nsvee_enforcement.py"
)
spec = importlib.util.spec_from_file_location("estate_nsvee_admission", MODULE_PATH)
nsvee = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = (
    nsvee  # a dataclass resolves its own module while it is defined
)
spec.loader.exec_module(nsvee)

COMMIT = "a" * 40
IDS = ["AC01", "AC02", "AC03"]
EVIDENCE = "e" * 64


def good():
    return {
        "schema": nsvee.SCHEMA,
        "commit": COMMIT,
        "artifact_digest": "d" * 64,
        "verifier": "nsvee",
        "status": "VERIFIED",
        "contract_digest": nsvee.contract_digest(IDS),
        "criteria": [
            {"id": cid, "status": "PASS", "evidence_digest": EVIDENCE} for cid in IDS
        ],
    }


def refusals(receipt, ids=None, commit=COMMIT):
    return nsvee.admission_refusals(
        receipt, candidate_commit=commit, criterion_ids=IDS if ids is None else ids
    )


def test_a_complete_receipt_for_this_candidate_is_admitted():
    assert refusals(good()) == []


def test_the_digest_does_not_depend_on_the_order_the_contract_was_written_in():
    assert nsvee.contract_digest(["AC02", "AC01"]) == nsvee.contract_digest(
        ["AC01", "AC02"]
    )


def test_a_receipt_for_another_commit_is_refused():
    assert refusals(good(), commit="b" * 40)


def test_a_missing_criterion_is_refused_and_named():
    r = good()
    r["criteria"] = r["criteria"][:2]
    assert any("AC03" in why and "no result" in why for why in refusals(r))


def test_a_failed_skipped_or_blind_criterion_is_refused():
    for status in ("FAIL", "SKIPPED", "BLIND", "", None):
        r = good()
        r["criteria"][1]["status"] = status
        assert any("AC02" in why for why in refusals(r)), status


def test_a_pass_without_evidence_is_refused():
    for evidence in (None, "", "short", "g" * 64):
        r = good()
        r["criteria"][0]["evidence_digest"] = evidence
        assert any("AC01" in why for why in refusals(r)), evidence


def test_a_builder_that_drops_a_criterion_from_the_contract_is_refused():
    # The receipt was issued for the three-criterion contract; the builder now asks to be
    # judged against two. The digest binds the original list, so the shortened one is refused.
    assert any("contract_digest" in why for why in refusals(good(), ids=IDS[:2]))


def test_a_receipt_with_no_criteria_or_an_empty_contract_proves_nothing():
    r = good()
    r["criteria"] = []
    assert any("no per-criterion" in why for why in refusals(r))
    assert refusals(good(), ids=[])
    assert refusals(good(), ids=["AC01", " "])


def test_a_duplicated_row_cannot_hide_a_failure():
    r = good()
    twin = copy.deepcopy(r["criteria"][0])
    twin["status"] = "FAIL"
    r["criteria"].append(twin)
    assert any("twice" in why for why in refusals(r))


def test_a_receipt_that_is_only_verified_is_not_enough():
    r = good()
    del r["criteria"]
    del r["contract_digest"]
    assert refusals(r)
    r2 = good()
    r2["status"] = "EXHAUSTED"
    assert refusals(r2)
    assert refusals("not a receipt")


def test_every_reason_is_returned_so_one_round_fixes_them_all():
    r = good()
    r["criteria"][0]["status"] = "FAIL"
    r["criteria"][1]["evidence_digest"] = ""
    r["criteria"] = r["criteria"][:2]
    reasons = refusals(r)
    assert len(reasons) == 3
