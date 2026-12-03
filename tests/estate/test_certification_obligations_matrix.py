"""Fail-closed falsifier for catalog/estate-certification-obligations.json (O01..O70).

Enforces:
  1. Complete O01..O70 inventory with no missing/duplicate IDs and non-empty
     positive_witness and negative_falsifier contracts.
  2. Strict anti-inflation gate: no obligation may claim status == 'CERTIFIED'
     without 64-hex positive_witness_sha256, 64-hex negative_falsifier_sha256,
     non-empty independent_verifier, and 40-hex verified_on_sha.
  3. Negative falsifier proves an inflated CERTIFIED record lacking receipts is rejected.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

LEDGER_PATH = (
    Path(__file__).resolve().parents[2]
    / "catalog"
    / "estate-certification-obligations.json"
)
HEX64 = re.compile(r"^[0-9a-f]{64}$")
HEX40 = re.compile(r"^[0-9a-f]{40}$")
ALLOWED_STATUSES = {"PROPOSED_NOT_CERTIFIED", "CERTIFIED", "RETRACTED", "BLOCKED"}


def validate_ledger(doc: dict) -> list[str]:
    """Return list of invariant violations (empty list = valid)."""
    errors: list[str] = []
    if doc.get("schema") != "estate-certification-obligations.v1":
        errors.append(f"unexpected schema: {doc.get('schema')!r}")
    obs = doc.get("obligations")
    if not isinstance(obs, list):
        return errors + ["obligations must be a list"]

    expected_ids = [f"O{i:02d}" for i in range(1, 71)]
    actual_ids = [o.get("id") for o in obs if isinstance(o, dict)]
    if actual_ids != expected_ids:
        missing = sorted(set(expected_ids) - set(actual_ids))
        extra = sorted(set(actual_ids) - set(expected_ids))
        errors.append(
            f"id mismatch: missing={missing} extra={extra} count={len(actual_ids)}"
        )

    for o in obs:
        oid = o.get("id", "UNKNOWN")
        for field in ("name", "positive_witness", "negative_falsifier"):
            val = o.get(field)
            if not isinstance(val, str) or not val.strip():
                errors.append(f"{oid}: missing {field}")
        st = o.get("status")
        if st not in ALLOWED_STATUSES:
            errors.append(f"{oid}: invalid status {st!r}")
        if st == "CERTIFIED":
            if not HEX64.match(str(o.get("positive_witness_sha256") or "")):
                errors.append(
                    f"{oid}: CERTIFIED requires 64-hex positive_witness_sha256"
                )
            if not HEX64.match(str(o.get("negative_falsifier_sha256") or "")):
                errors.append(
                    f"{oid}: CERTIFIED requires 64-hex negative_falsifier_sha256"
                )
            if (
                not isinstance(o.get("independent_verifier"), str)
                or not o["independent_verifier"].strip()
            ):
                errors.append(
                    f"{oid}: CERTIFIED requires non-empty independent_verifier"
                )
            if not HEX40.match(str(o.get("verified_on_sha") or "")):
                errors.append(f"{oid}: CERTIFIED requires 40-hex verified_on_sha")
    return errors


def test_real_certification_ledger_is_complete_and_honest() -> None:
    doc = json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
    errors = validate_ledger(doc)
    assert errors == [], errors
    assert len(doc["obligations"]) == 70


def test_negative_falsifier_rejects_unwitnessed_certified_claim_and_dropped_id() -> (
    None
):
    doc = json.loads(LEDGER_PATH.read_text(encoding="utf-8"))

    # 1. Forging CERTIFIED without witness/falsifier hashes MUST fail closed
    forged = json.loads(json.dumps(doc))
    forged["obligations"][0]["status"] = "CERTIFIED"
    errs = validate_ledger(forged)
    assert any("positive_witness_sha256" in e for e in errs), errs
    assert any("negative_falsifier_sha256" in e for e in errs), errs
    assert any("independent_verifier" in e for e in errs), errs

    # 2. Dropping any obligation ID MUST fail closed
    dropped = json.loads(json.dumps(doc))
    dropped["obligations"].pop(1)
    errs_drop = validate_ledger(dropped)
    assert any("O02" in e for e in errs_drop), errs_drop
