"""Falsifiers for Greater Beast canonical will reduction W_t = Reduce(H_t) and
autonomous continuity takeover sweep (#8415, #7790)."""

from __future__ import annotations

import base64
import sys
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "platform" / "estate"))

from continuity.store import MissionStore
from continuity.util import effect_receipt_subject


def _worker() -> dict:
    return dict.fromkeys(
        (
            "agent_adapter",
            "provider",
            "model",
            "execution_host",
            "failure_domain",
            "worktree_id",
            "base_sha",
        ),
        "fixture",
    )


def _sign_receipt(
    sk: Ed25519PrivateKey,
    effect_id: str,
    payload: dict,
    verified_by: str = "independent-verifier",
    observed_state: str = "OBSERVED",
) -> str:
    subject = effect_receipt_subject(
        effect_id, payload, verified_by, observed_state=observed_state
    )
    return base64.b64encode(sk.sign(subject)).decode("ascii")


def test_reduce_will_preserves_dependencies_supersession_conflicts_and_verified_fulfilment(
    tmp_path: Path,
) -> None:
    sk = Ed25519PrivateKey.generate()
    pk = sk.public_key().public_bytes_raw()
    store = MissionStore(
        tmp_path / "will_reduction.db",
        trusted_verifier_keys={"independent-verifier": pk},
    )
    try:
        # 1. Verified fulfilled root obligation (OPERATING with independently signed effect)
        store.accept_mission(
            {
                "mission_id": "m-done",
                "instruction_id": "INS-1",
                "mandate_id": "M-1",
                "goal": "deploy edge surface",
                "acceptance_contract_digest": "d-1",
                "risk_class": "R",
                "priority": "P0",
            }
        )
        t0 = store.get_mission("m-done")["created_at"] - 20.0
        store.transition("m-done", "READY", "estate", "admit", now=t0 + 1)
        lease = store.acquire_lease("m-done", _worker(), lease_seconds=600, now=t0 + 2)
        store.transition(
            "m-done",
            "EXECUTING",
            "fixture",
            "start",
            attempt_id=lease["attempt_id"],
            lease_epoch=lease["lease_epoch"],
            now=t0 + 3,
        )
        eff = store.record_effect_intent(
            "m-done",
            lease["attempt_id"],
            lease["lease_epoch"],
            "deploy",
            "live.meridianlabs.cloud",
            "idem-1",
            {"surface": "greater-beast"},
            now=t0 + 3.5,
        )
        receipt_payload = {"proof": "https://live.meridianlabs.cloud/health -> 200"}
        store.record_receipt(
            eff["effect_id"],
            receipt_payload,
            "independent-verifier",
            observed_state="OBSERVED",
            now=t0 + 4,
            verifier_signature=_sign_receipt(sk, eff["effect_id"], receipt_payload),
        )
        for st in ("VERIFYING", "PROMOTING", "DEPLOY_VERIFY", "OPERATING"):
            store.transition(
                "m-done",
                st,
                "fixture",
                f"move-{st}",
                evidence=f"effect:{eff['effect_id']}" if st == "OPERATING" else "",
                attempt_id=lease["attempt_id"],
                lease_epoch=lease["lease_epoch"],
                now=t0 + 5,
            )

        # 2. Downstream runnable obligation (depends on m-done which is verified)
        store.accept_mission(
            {
                "mission_id": "m-next",
                "instruction_id": "INS-2",
                "mandate_id": "M-1",
                "goal": "wire panel",
                "acceptance_contract_digest": "d-2",
                "risk_class": "R",
                "priority": "P0",
                "dependencies": ["m-done"],
            }
        )
        store.transition("m-next", "READY", "estate", "admit", now=t0 + 6)

        # 3. Blocked obligation (depends on m-next which is not yet verified)
        store.accept_mission(
            {
                "mission_id": "m-blocked",
                "instruction_id": "INS-3",
                "mandate_id": "M-1",
                "goal": "post-deploy audit",
                "acceptance_contract_digest": "d-3",
                "risk_class": "R",
                "priority": "P1",
                "dependencies": ["m-next"],
            }
        )

        # 4. Authorised supersession / cancellation (never in active_will)
        store.accept_mission(
            {
                "mission_id": "m-old",
                "instruction_id": "INS-OLD",
                "mandate_id": "M-1",
                "goal": "retired oke route",
                "acceptance_contract_digest": "d-old",
                "risk_class": "R",
            }
        )
        store.authorise_termination(
            "m-old",
            authority_actor="founder:owner",
            authority_receipt="auth:superseded-by-cloudflare",
            reason="superseded",
            now=t0 + 7,
        )

        # 5. Conflicting active obligations under the same instruction_id
        store.accept_mission(
            {
                "mission_id": "m-conf-a",
                "instruction_id": "INS-CONFLICT",
                "mandate_id": "M-1",
                "goal": "route A",
                "acceptance_contract_digest": "d-ca",
                "risk_class": "R",
            }
        )
        store.accept_mission(
            {
                "mission_id": "m-conf-b",
                "instruction_id": "INS-CONFLICT",
                "mandate_id": "M-1",
                "goal": "route B",
                "acceptance_contract_digest": "d-cb",
                "risk_class": "R",
            }
        )

        # 6. Cyclic dependency pair
        store.accept_mission(
            {
                "mission_id": "m-cyc-1",
                "instruction_id": "INS-CYC-1",
                "mandate_id": "M-1",
                "goal": "cycle 1",
                "acceptance_contract_digest": "d-c1",
                "risk_class": "R",
                "dependencies": ["m-cyc-2"],
            }
        )
        store.accept_mission(
            {
                "mission_id": "m-cyc-2",
                "instruction_id": "INS-CYC-2",
                "mandate_id": "M-1",
                "goal": "cycle 2",
                "acceptance_contract_digest": "d-c2",
                "risk_class": "R",
                "dependencies": ["m-cyc-1"],
            }
        )

        w = store.reduce_will(now=t0 + 20, bound_s=600)
        assert w["total_instruction_history"] == 8
        assert w["verified_fulfilment"] == ["m-done"]
        assert w["verified_fulfilment_count"] == 1
        assert w["superseded_count"] == 1
        assert w["unresolved_obligations_count"] == 6
        assert w["runnable_obligations"] == ["m-next"]
        assert w["blocked_obligations"] == ["m-blocked"]
        conflict_kinds = {c["kind"] for c in w["conflicts"]}
        assert "CONFLICTING_ACTIVE_INSTRUCTION" in conflict_kinds
        assert "CYCLIC_DEPENDENCY" in conflict_kinds
        assert len(w["will_digest"]) == 64
        # Superseded obligation cannot appear in active_will
        assert all(e["mission_id"] != "m-old" for e in w["active_will"])
    finally:
        store.close()


def test_advance_or_recover_all_fences_stalled_worker_and_preserves_otto_checkpoint(
    tmp_path: Path,
) -> None:
    store = MissionStore(tmp_path / "takeover_sweep.db")
    try:
        store.accept_mission(
            {
                "mission_id": "m-stalled",
                "instruction_id": "INS-STALL",
                "mandate_id": "M-1",
                "goal": "keep willpower alive",
                "acceptance_contract_digest": "d-stall",
                "risk_class": "R",
                "priority": "P0",
            }
        )
        t0 = store.get_mission("m-stalled")["created_at"]
        store.transition("m-stalled", "READY", "estate", "admit", now=t0 + 1)
        lease = store.acquire_lease(
            "m-stalled", _worker(), lease_seconds=120, now=t0 + 2
        )
        store.transition(
            "m-stalled",
            "EXECUTING",
            "fixture",
            "start",
            attempt_id=lease["attempt_id"],
            lease_epoch=lease["lease_epoch"],
            now=t0 + 3,
        )
        store.write_checkpoint(
            "m-stalled",
            lease["attempt_id"],
            lease["lease_epoch"],
            {
                "source_revision": "abc123",
                "next_admissible_action": "resume verification",
            },
            now=t0 + 4,
        )

        # Fresh execution: no recovery triggered
        fresh = store.advance_or_recover_all(now=t0 + 50, bound_s=600)
        assert fresh["recovered"] == []
        assert store.get_mission("m-stalled")["state"] == "EXECUTING"

        # Stalled past lease expiry: autonomous takeover fences attempt + moves to REASSIGNING
        sweep = store.advance_or_recover_all(now=t0 + 200, bound_s=600)
        assert len(sweep["recovered"]) == 1
        assert sweep["recovered"][0]["mission_id"] == "m-stalled"
        assert sweep["recovered"][0]["to"] == "REASSIGNING"
        assert sweep["recovered"][0]["fenced_attempt"] == lease["attempt_id"]
        assert store.get_mission("m-stalled")["state"] == "REASSIGNING"
        assert len(sweep["dispatch_directives"]) == 1
        d = sweep["dispatch_directives"][0]
        assert d["action"] == "REASSIGN_AFTER_RECOVERY"
        assert d["goal_digest"] is not None
        assert d["checkpoint_sequence"] == 1
        assert d["checkpoint_digest"] is not None

        # Successor acquires higher lease epoch immediately without founder prompt
        successor = store.acquire_lease("m-stalled", _worker(), now=t0 + 205)
        assert successor["lease_epoch"] == lease["lease_epoch"] + 1
    finally:
        store.close()
