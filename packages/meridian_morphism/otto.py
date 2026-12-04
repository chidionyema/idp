"""Otto: Sovereign Continuity, Obligation Conservation, and Independent Settlement."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Optional, Tuple

from .lattice import CrystalLattice, content_digest
from .actor import TransitionReceipt


class ObligationState(str, Enum):
    ACCEPTED = "ACCEPTED"
    ADMITTED = "ADMITTED"
    EXECUTING = "EXECUTING"
    VERIFYING = "VERIFYING"
    OPERATIONAL = "OPERATIONAL"
    SETTLED = "SETTLED"
    BLIND_BLOCKED = "BLIND_BLOCKED"
    QUARANTINED = "QUARANTINED"


@dataclass
class Obligation:
    obligation_id: str
    intent_text: str
    beneficiary: str
    target_uri: str
    state: ObligationState = ObligationState.ACCEPTED
    morphism_cid: Optional[str] = None
    execution_receipts: List[str] = field(default_factory=list)
    external_witnesses: List[Dict[str, str]] = field(default_factory=list)
    operational_yield: int = 0
    created_ms: int = field(default_factory=lambda: int(time.time() * 1000))
    updated_ms: int = field(default_factory=lambda: int(time.time() * 1000))


class ExternalVerifier:
    """Independent verification authority; strictly disjoint from BEAST execution."""

    def __init__(self, verifier_id: str, lattice: CrystalLattice):
        self.verifier_id = verifier_id
        self.lattice = lattice

    def attest_operational(
        self,
        obligation: Obligation,
        observed_http_status: int,
        deployed_sha: str,
        witness_sources: List[str],
    ) -> Tuple[bool, Dict[str, str]]:
        v = self.lattice.verify_non_proxy_target(obligation.target_uri)
        if not v.ok:
            return False, {"code": v.code, "reason": v.reason}
        unique_sources = sorted(set(witness_sources))
        if len(unique_sources) < 3:
            return False, {
                "code": "ERR_INSUFFICIENT_INDEPENDENT_PROOFS",
                "reason": f"Need >=3 converging independent witnesses, got {len(unique_sources)}",
            }
        if observed_http_status != 200:
            return False, {
                "code": "ERR_TARGET_UNHEALTHY",
                "reason": f"Observed HTTP {observed_http_status} != 200",
            }
        proof_hash = content_digest(
            {
                "verifier": self.verifier_id,
                "obligation_id": obligation.obligation_id,
                "target_uri": obligation.target_uri,
                "deployed_sha": deployed_sha,
                "sources": unique_sources,
            }
        )
        return True, {
            "code": "OK",
            "verifier_id": self.verifier_id,
            "deployed_sha": deployed_sha,
            "proof_hash": proof_hash,
            "witness_count": str(len(unique_sources)),
        }


class OttoCustodian:
    """Owns durable obligation custody; prohibits agent self-certification."""

    def __init__(self, lattice: CrystalLattice):
        self.lattice = lattice
        self.obligations: Dict[str, Obligation] = {}
        self.cid_failure_counts: Dict[str, int] = {}

    def accept_intent(
        self, obligation_id: str, intent_text: str, beneficiary: str, target_uri: str
    ) -> Obligation:
        if obligation_id in self.obligations:
            raise ValueError(f"Duplicate obligation_id: {obligation_id}")
        ob = Obligation(
            obligation_id=obligation_id,
            intent_text=intent_text,
            beneficiary=beneficiary,
            target_uri=target_uri,
        )
        self.obligations[obligation_id] = ob
        return ob

    def record_execution_flow(
        self, obligation_id: str, receipt: TransitionReceipt
    ) -> Obligation:
        """Records BEAST execution as FLOW (operational_yield remains strictly 0)."""
        ob = self.obligations[obligation_id]
        ob.morphism_cid = receipt.morphism_cid
        ob.execution_receipts.append(receipt.receipt_id)
        ob.updated_ms = int(time.time() * 1000)
        if receipt.status == "ALLOW":
            ob.state = ObligationState.VERIFYING
            ob.operational_yield = 0  # FLOW is NEVER operational yield
        else:
            ob.state = ObligationState.BLIND_BLOCKED
            self.cid_failure_counts[receipt.morphism_cid] = (
                self.cid_failure_counts.get(receipt.morphism_cid, 0) + 1
            )
        return ob

    def settle_with_independent_verifier(
        self,
        obligation_id: str,
        verifier: ExternalVerifier,
        observed_http_status: int,
        deployed_sha: str,
        witness_sources: List[str],
    ) -> Tuple[bool, Dict[str, str]]:
        ob = self.obligations[obligation_id]
        if ob.state != ObligationState.VERIFYING:
            return False, {
                "code": "ERR_INVALID_LIFECYCLE_TRANSITION",
                "state": ob.state.value,
            }
        ok, attestation = verifier.attest_operational(
            ob, observed_http_status, deployed_sha, witness_sources
        )
        ob.updated_ms = int(time.time() * 1000)
        if not ok:
            ob.state = ObligationState.BLIND_BLOCKED
            ob.operational_yield = 0
            return False, attestation
        ob.external_witnesses.append(attestation)
        ob.state = ObligationState.SETTLED
        ob.operational_yield = 1
        return True, attestation

    def quarantine_on_false_green(self, cid: str, failure_class: str) -> int:
        """Retroactive ratchet: quarantines CID and bumps Crystal Lattice policy epoch."""
        self.lattice.quarantine_cid(cid)
        return self.lattice.ratchet_failure_class(failure_class)
