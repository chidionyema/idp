"""Fail-Closed NASA / Google Standards Autonomy & Fund-Release Certifier."""

from dataclasses import dataclass, field
import hashlib
import hmac
import json
from typing import Any, Dict, List


REQUIRED_GATES = (
    "G01_GREEN_TRUNK_AND_CLAIM_GATE",
    "G02_TRANSPORT_EOF_IDEMPOTENT_RECOVERY",
    "G03_ZERO_ORPHAN_PROCESS_AND_ZONE_A_QUARANTINE",
    "G04_NON_SILENT_SENSOR_AND_LEDGER_HEADROOM",
    "G05_THREE_CONVERGING_EXTERNAL_PROOFS",
    "G06_OPERATIONAL_YIELD_3OF3_BLACKBOX_PROBER",
    "G07_GROUPOID_SAVEPOINT_ROLLBACK_LT_10MS",
    "G08_MONOTONIC_CAPABILITY_AND_INTEGER_ESCROW",
    "G09_MULTI_VENDOR_CIRCUIT_BREAKER_FAILOVER",
    "G10_FOUNDER_HARDWARE_PASSKEY_SEAL_FOR_CONSTITUTIONAL_EDITS",
)


@dataclass(frozen=True)
class GateProof:
    gate_id: str
    passed: bool
    proof_sources: List[str]
    commit_sha: str
    utc_timestamp: str
    metric_value: float


@dataclass
class AutonomyTelemetrySnapshot:
    main_greenlane_green: bool
    claim_gate_catalog_lanes_green: bool
    lane_push_eof_retries_verified: bool
    leaked_orphan_processes: int
    zone_a_listeners_bound: int
    incident_ledger_free_pct: float
    blind_sensor_detections_blocked: bool
    blackbox_prober_passes: int
    blackbox_prober_total: int
    savepoint_rollback_ms: float
    escrow_invariant_verified: bool
    capability_attenuation_verified: bool
    multi_vendor_failover_verified: bool
    founder_passkey_seal_verified: bool
    gate_proofs: Dict[str, GateProof] = field(default_factory=dict)


def evaluate_fund_release(
    snap: AutonomyTelemetrySnapshot,
    *,
    requested_tranche_minor: int,
    receipt_key: bytes,
) -> Dict[str, Any]:
    """Evaluate all 10 NASA/Google autonomy gates. Fail-closed on ANY missing proof or breach."""
    failures: List[str] = []

    if not (snap.main_greenlane_green and snap.claim_gate_catalog_lanes_green):
        failures.append(
            "G01_GREEN_TRUNK_AND_CLAIM_GATE: main or catalog claim-gate is RED"
        )
    if not snap.lane_push_eof_retries_verified:
        failures.append(
            "G02_TRANSPORT_EOF_IDEMPOTENT_RECOVERY: EOF blind-exit defect (#8895) open"
        )
    if snap.leaked_orphan_processes > 0 or snap.zone_a_listeners_bound > 0:
        failures.append(
            f"G03_ZERO_ORPHAN_PROCESS_AND_ZONE_A_QUARANTINE: orphans={snap.leaked_orphan_processes}, zone_a={snap.zone_a_listeners_bound}"
        )
    if snap.incident_ledger_free_pct < 20.0 or not snap.blind_sensor_detections_blocked:
        failures.append(
            "G04_NON_SILENT_SENSOR_AND_LEDGER_HEADROOM: ledger headroom <20% or blind sensor unblocked (#8888)"
        )
    if snap.blackbox_prober_total != 3 or snap.blackbox_prober_passes != 3:
        failures.append(
            f"G06_OPERATIONAL_YIELD_3OF3_BLACKBOX_PROBER: {snap.blackbox_prober_passes}/{snap.blackbox_prober_total} != 3/3"
        )
    if snap.savepoint_rollback_ms <= 0.0 or snap.savepoint_rollback_ms >= 10.0:
        failures.append(
            f"G07_GROUPOID_SAVEPOINT_ROLLBACK_LT_10MS: {snap.savepoint_rollback_ms}ms >= 10ms"
        )
    if not (snap.escrow_invariant_verified and snap.capability_attenuation_verified):
        failures.append(
            "G08_MONOTONIC_CAPABILITY_AND_INTEGER_ESCROW: escrow or A_E<=A_M<=A_H unverified"
        )
    if not snap.multi_vendor_failover_verified:
        failures.append(
            "G09_MULTI_VENDOR_CIRCUIT_BREAKER_FAILOVER: multi-vendor circuit breaker unverified"
        )
    if not snap.founder_passkey_seal_verified:
        failures.append(
            "G10_FOUNDER_HARDWARE_PASSKEY_SEAL_FOR_CONSTITUTIONAL_EDITS: WebAuthn ES256 seal unverified"
        )

    # G05: Require 3 independent converging proofs per gate
    for gid in REQUIRED_GATES:
        gp = snap.gate_proofs.get(gid)
        if gp is None or not gp.passed:
            failures.append(
                f"G05_THREE_CONVERGING_EXTERNAL_PROOFS: missing passing proof for {gid}"
            )
            continue
        unique_sources = {s.strip() for s in gp.proof_sources if s.strip()}
        if (
            len(unique_sources) < 3
            or len(gp.commit_sha.strip()) < 7
            or not gp.utc_timestamp.endswith("Z")
        ):
            failures.append(
                f"G05_THREE_CONVERGING_EXTERNAL_PROOFS: {gid} has {len(unique_sources)}/3 independent proofs"
            )

    approved = len(failures) == 0
    decision = "FUND_RELEASE_APPROVED" if approved else "FUND_RELEASE_DENIED"
    operational_yield = 1 if approved else 0

    canonical = json.dumps(
        {
            "decision": decision,
            "requested_tranche_minor": requested_tranche_minor,
            "operational_yield": operational_yield,
            "failure_count": len(failures),
            "failures": failures,
        },
        sort_keys=True,
    ).encode("utf-8")
    sig = hmac.new(receipt_key, canonical, hashlib.sha256).hexdigest()

    return {
        "decision": decision,
        "approved": approved,
        "released_tranche_minor": requested_tranche_minor if approved else 0,
        "operational_yield": operational_yield,
        "gates_total": len(REQUIRED_GATES),
        "gates_passed": len(REQUIRED_GATES) - len({f.split(":")[0] for f in failures}),
        "failures": failures,
        "hmac_sha256": sig,
    }
