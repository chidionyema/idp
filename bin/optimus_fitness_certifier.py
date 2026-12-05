#!/usr/bin/env python3
"""Optimus Independent Three-Converging-Proofs Verifier & Fitness Certifier.

Enforces Meridian 2300 Constitutional Delivery Law across #8986, #9210, and #9277:
1. Artifact identity: immutable running artifact digest matches exact_tree_sha.
2. Operational behaviour: executable service-class acceptance contract passes.
3. Independent effect: external observer confirms real-world outcome.

Hard invariants:
- Proofs must have pairwise-distinct provenance_source and observer_plane.
- LightSpeed is strictly forbidden from certifying its own deployment (lightspeed_self).
- Statistical confidence never overrides a failed deterministic invariant.
- Any failure emits a structured KARMA CA1-CA5 corrective obligation and blocks settlement.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REHEARSAL_SIGNING_KEY = "optimus-rehearsal-test-key"  # noqa: S105 -- public by design: marks rehearsal certificates

REQUIRED_PROOF_CLASSES = (
    "artifact_identity",
    "operational_behaviour",
    "independent_effect",
)

FORBIDDEN_SELF_VERIFIERS = frozenset(
    {"lightspeed", "lightspeed-promoter", "lightspeed-dispatcher"}
)


@dataclass(frozen=True)
class ProofSubmission:
    proof_class: str
    provenance_source: str
    observer_plane: str
    observed_sha: str
    passed: bool
    timestamp_utc: str
    evidence_digest: str


def load_contracts(catalog_path: Path) -> dict[str, dict[str, Any]]:
    payload = json.loads(catalog_path.read_text(encoding="utf-8"))
    if "count" in payload or "total" in payload:
        raise ValueError(
            "Derived count headers are forbidden in canonical catalogs (#9164)."
        )
    contracts = payload.get("contracts", [])
    ids = [entry["id"] for entry in contracts]
    expected_ids = sorted(
        ids, key=lambda ident: hashlib.sha256(ident.encode("utf-8")).hexdigest()
    )
    if ids != expected_ids:
        raise ValueError(
            "Catalog entries violate canonical sha256(id) sort order (#9165)."
        )
    return {entry["service_class"]: entry for entry in contracts}


def evaluate_delivery_proofs(
    *,
    candidate_id: str,
    instruction_id: str,
    service_class: str,
    exact_tree_sha: str,
    actor_id: str,
    verifier_id: str,
    proofs: list[ProofSubmission],
    contracts_by_class: dict[str, dict[str, Any]],
    signing_secret: str | None = None,
) -> dict[str, Any]:
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    if service_class not in contracts_by_class:
        return _failure_verdict(
            candidate_id=candidate_id,
            instruction_id=instruction_id,
            service_class=service_class,
            exact_tree_sha=exact_tree_sha,
            failure_code="UNKNOWN_SERVICE_CLASS",
            detail=f"Service class '{service_class}' is unregistered in service-verification-contracts.json.",
            contract=None,
            now_iso=now_iso,
        )

    contract = contracts_by_class[service_class]

    if verifier_id == actor_id:
        return _failure_verdict(
            candidate_id=candidate_id,
            instruction_id=instruction_id,
            service_class=service_class,
            exact_tree_sha=exact_tree_sha,
            failure_code="SELF_CERTIFICATION_FORBIDDEN",
            detail=f"Delivery actor '{actor_id}' cannot act as its own verification authority.",
            contract=contract,
            now_iso=now_iso,
        )

    forbidden_verifiers = set(contract.get("forbid_verifier_ids", [])) | (
        FORBIDDEN_SELF_VERIFIERS if service_class == "lightspeed_self" else set()
    )
    if verifier_id in forbidden_verifiers:
        return _failure_verdict(
            candidate_id=candidate_id,
            instruction_id=instruction_id,
            service_class=service_class,
            exact_tree_sha=exact_tree_sha,
            failure_code="LIGHTSPEED_SELF_CERTIFICATION_FORBIDDEN",
            detail=(
                f"Verifier '{verifier_id}' is barred from certifying '{service_class}'. "
                f"External authority '{contract['external_verifier']}' required."
            ),
            contract=contract,
            now_iso=now_iso,
        )

    by_class: dict[str, ProofSubmission] = {}
    for proof in proofs:
        if proof.proof_class in by_class:
            return _failure_verdict(
                candidate_id=candidate_id,
                instruction_id=instruction_id,
                service_class=service_class,
                exact_tree_sha=exact_tree_sha,
                failure_code="DUPLICATE_PROOF_CLASS",
                detail=f"Duplicate proof class '{proof.proof_class}' supplied.",
                contract=contract,
                now_iso=now_iso,
            )
        by_class[proof.proof_class] = proof

    missing = [cls for cls in REQUIRED_PROOF_CLASSES if cls not in by_class]
    if missing:
        return _failure_verdict(
            candidate_id=candidate_id,
            instruction_id=instruction_id,
            service_class=service_class,
            exact_tree_sha=exact_tree_sha,
            failure_code="INCOMPLETE_THREE_PROOFS",
            detail=f"Missing mandatory proof classes: {', '.join(missing)}.",
            contract=contract,
            now_iso=now_iso,
        )

    ordered = [by_class[cls] for cls in REQUIRED_PROOF_CLASSES]

    sources = {p.provenance_source for p in ordered}
    planes = {p.observer_plane for p in ordered}
    if len(sources) < 3 or len(planes) < 3:
        return _failure_verdict(
            candidate_id=candidate_id,
            instruction_id=instruction_id,
            service_class=service_class,
            exact_tree_sha=exact_tree_sha,
            failure_code="CORRELATED_PROOF_PROVENANCE",
            detail="All three proofs must originate from distinct provenance_source and observer_plane witnesses.",
            contract=contract,
            now_iso=now_iso,
        )

    for proof in ordered:
        if not proof.passed:
            return _failure_verdict(
                candidate_id=candidate_id,
                instruction_id=instruction_id,
                service_class=service_class,
                exact_tree_sha=exact_tree_sha,
                failure_code=f"PROOF_FAILED_{proof.proof_class.upper()}",
                detail=f"Proof '{proof.proof_class}' on plane '{proof.observer_plane}' reported passed=False.",
                contract=contract,
                now_iso=now_iso,
            )
        if proof.observed_sha != exact_tree_sha:
            return _failure_verdict(
                candidate_id=candidate_id,
                instruction_id=instruction_id,
                service_class=service_class,
                exact_tree_sha=exact_tree_sha,
                failure_code="OBSOLETE_PRODUCTION_ARTIFACT",
                detail=(
                    f"Proof '{proof.proof_class}' observed '{proof.observed_sha}' "
                    f"instead of expected '{exact_tree_sha}'."
                ),
                contract=contract,
                now_iso=now_iso,
            )

    cert_payload = {
        "schema": "meridian.optimus.fitness-certificate.v1",
        "status": "CERTIFIED",
        "candidate_id": candidate_id,
        "instruction_id": instruction_id,
        "service_class": service_class,
        "exact_tree_sha": exact_tree_sha,
        "delivery_authority": actor_id,
        "verification_authority": verifier_id,
        "temporal_authority_clock": contract["chronos_sustain_clock"],
        "issued_at_utc": now_iso,
        "proof_digests": {p.proof_class: p.evidence_digest for p in ordered},
        "operational_effect_verified": True,
    }
    canonical_bytes = json.dumps(
        cert_payload, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    # The key comes from the environment. Without one the certificate is still signed, with the
    # public rehearsal key, and says so: a consumer can tell a rehearsal certificate from a real one,
    # and a production key is never a string in this file.
    key = signing_secret or os.environ.get("OPTIMUS_SIGNING_SECRET", "")
    key_source = "explicit" if signing_secret else ("env" if key else "rehearsal")
    signature = hmac.new(
        (key or REHEARSAL_SIGNING_KEY).encode("utf-8"), canonical_bytes, hashlib.sha256
    ).hexdigest()
    cert_payload["optimus_attestation_sig"] = signature
    cert_payload["optimus_signing_key_source"] = key_source
    return cert_payload


def _failure_verdict(
    *,
    candidate_id: str,
    instruction_id: str,
    service_class: str,
    exact_tree_sha: str,
    failure_code: str,
    detail: str,
    contract: dict[str, Any] | None,
    now_iso: str,
) -> dict[str, Any]:
    failure_sig = hashlib.sha256(
        f"{service_class}:{failure_code}".encode("utf-8")
    ).hexdigest()[:16]
    return {
        "schema": "meridian.optimus.fitness-certificate.v1",
        "status": "REJECTED_RECOVERY_REQUIRED",
        "candidate_id": candidate_id,
        "instruction_id": instruction_id,
        "service_class": service_class,
        "exact_tree_sha": exact_tree_sha,
        "failure_code": failure_code,
        "detail": detail,
        "issued_at_utc": now_iso,
        "operational_effect_verified": False,
        "recovery_directive": {
            "controller": contract["karma_recovery_controller"]
            if contract
            else "controller:fail-closed-freeze",
            "target_state": "ROLLING_BACK",
            "require_reverification_after_rollback": True,
        },
        "karma_learning_obligation": {
            "authority": "KARMA",
            "chain": [
                "CA1_CLASSIFY",
                "CA2_ROOT_CAUSE",
                "CA3_INVARIANT_GATE",
                "CA4_ESTATE_PROPAGATE",
                "CA5_VERIFY_NON_RECURRENCE",
            ],
            "failure_signature_hash": failure_sig,
            "abandonment_permitted": False,
        },
    }


def _run_self_test(catalog_path: Path) -> int:
    contracts = load_contracts(catalog_path)
    if not (len(contracts) == 11):
        raise SystemExit(f"Expected 11 service classes, got {len(contracts)}")
    good_proofs = [
        ProofSubmission(
            "artifact_identity",
            "cf-versions-api",
            "edge_manifest_probe",
            "abc1234",
            True,
            "2026-12-04T15:18:00Z",
            "sha256:111",
        ),
        ProofSubmission(
            "operational_behaviour",
            "playwright-runner",
            "headless_browser_contract",
            "abc1234",
            True,
            "2026-12-04T15:18:02Z",
            "sha256:222",
        ),
        ProofSubmission(
            "independent_effect",
            "oci-arm-canary",
            "external_synthetic_canary",
            "abc1234",
            True,
            "2026-12-04T15:18:05Z",
            "sha256:333",
        ),
    ]
    res = evaluate_delivery_proofs(
        candidate_id="cand-001",
        instruction_id="I-9277",
        service_class="websites",
        exact_tree_sha="abc1234",
        actor_id="lightspeed-promoter",
        verifier_id="optimus-release-assurance",
        proofs=good_proofs,
        contracts_by_class=contracts,
    )
    if not (
        res["status"] == "CERTIFIED" and res["operational_effect_verified"] is True
    ):
        raise SystemExit(
            'self-test: res["status"] == "CERTIFIED" and res["operational_effect_ver'
        )

    self_cert = evaluate_delivery_proofs(
        candidate_id="cand-002",
        instruction_id="I-8986",
        service_class="lightspeed_self",
        exact_tree_sha="abc1234",
        actor_id="github-actions",
        verifier_id="lightspeed-promoter",
        proofs=good_proofs,
        contracts_by_class=contracts,
    )
    if not (self_cert["status"] == "REJECTED_RECOVERY_REQUIRED"):
        raise SystemExit(
            'self-test: self_cert["status"] == "REJECTED_RECOVERY_REQUIRED"'
        )
    if not (self_cert["failure_code"] == "LIGHTSPEED_SELF_CERTIFICATION_FORBIDDEN"):
        raise SystemExit(
            'self-test: self_cert["failure_code"] == "LIGHTSPEED_SELF_CERTIFICATION_'
        )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Optimus 3-converging-proofs verifier."
    )
    parser.add_argument(
        "--catalog",
        type=Path,
        default=Path(__file__).resolve().parents[1]
        / "catalog"
        / "service-verification-contracts.json",
    )
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--input-json", type=Path)
    args = parser.parse_args()

    if args.self_test:
        return _run_self_test(args.catalog)

    if not args.input_json:
        parser.error("--input-json or --self-test is required.")

    contracts = load_contracts(args.catalog)
    req = json.loads(args.input_json.read_text(encoding="utf-8"))
    proofs = [ProofSubmission(**item) for item in req["proofs"]]
    verdict = evaluate_delivery_proofs(
        candidate_id=req["candidate_id"],
        instruction_id=req["instruction_id"],
        service_class=req["service_class"],
        exact_tree_sha=req["exact_tree_sha"],
        actor_id=req["actor_id"],
        verifier_id=req["verifier_id"],
        proofs=proofs,
        contracts_by_class=contracts,
    )
    sys.stdout.write(json.dumps(verdict, indent=2) + "\n")
    return 0 if verdict["status"] == "CERTIFIED" else 2


if __name__ == "__main__":
    raise SystemExit(main())
