"""Conservation of objective across acceptance, correction and takeover."""

import base64
import json
import subprocess
import sys
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "platform" / "estate"))

from continuity.fields import (  # noqa: E402
    CheckpointRejected,
    ConservationViolation,
    InvalidTransition,
)
from continuity.store import MissionStore  # noqa: E402
from continuity.util import digest_of, effect_receipt_subject  # noqa: E402


def test_correction_cannot_replace_accepted_objective(tmp_path):
    store = MissionStore(tmp_path / "custody.db")
    record = {
        "mission_id": "root",
        "instruction_id": "instruction",
        "mandate_id": "mandate",
        "goal": "restore authenticated remote inference",
        "acceptance_contract_digest": "contract",
        "risk_class": "R",
    }
    try:
        with pytest.raises(ValueError):
            store.accept_mission(record, {"goal_digest": digest_of("explain")})
        store.accept_mission(record)
        assert store.restore_latest_checkpoint("root")["goal_digest"] == digest_of(
            record["goal"]
        )
        with pytest.raises(ValueError):
            store.accept_mission({**record, "goal": "explain"})
        assert store.accept_mission(record)["duplicate"]
        store.transition("root", "READY", "estate", "admit")
        worker = dict.fromkeys(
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
        lease = store.acquire_lease("root", worker, lease_seconds=3600, now=1000)
        payload = {
            "source_revision": "fixture",
            "next_admissible_action": "resume original work",
        }
        for index in range(1000):
            with pytest.raises(CheckpointRejected):
                store.write_checkpoint(
                    "root",
                    lease["attempt_id"],
                    lease["lease_epoch"],
                    {**payload, "goal_digest": digest_of(f"correction {index}")},
                    now=1001,
                )
        store.write_checkpoint(
            "root", lease["attempt_id"], lease["lease_epoch"], payload, now=1001
        )
        assert store.restore_latest_checkpoint("root")["goal_digest"] == digest_of(
            record["goal"]
        )
        store.begin_recovery("root", "WORKER_LOST", "fixture-failure", now=1002)
        store.transition("root", "REASSIGNING", "recovery", "takeover", now=1002)
        successor = store.acquire_lease("root", worker, now=1003)
        assert successor["lease_epoch"] == lease["lease_epoch"] + 1
        store.close()
        store = MissionStore(tmp_path / "custody.db")
        restored = store.restore_latest_checkpoint("root")
        assert restored["goal_digest"] == digest_of(record["goal"])
        assert restored["next_admissible_action"] == "resume original work"
        assert store.get_mission("root")["goal"] == record["goal"]
    finally:
        store.close()


def test_legacy_checkpoint_uses_custody_goal(tmp_path):
    store = MissionStore(tmp_path / "legacy.db")
    try:
        store.accept_mission(
            {
                "mission_id": "legacy",
                "instruction_id": "instruction",
                "mandate_id": "mandate",
                "goal": "original",
                "acceptance_contract_digest": "contract",
                "risk_class": "LOW",
            }
        )
        store.transition("legacy", "READY", "estate", "admit")
        worker = dict.fromkeys(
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
        lease = store.acquire_lease("legacy", worker, now=1000)
        store.write_checkpoint(
            "legacy",
            lease["attempt_id"],
            lease["lease_epoch"],
            {"source_revision": "fixture", "next_admissible_action": "resume"},
            now=1001,
        )
        checkpoint = store.latest_checkpoint("legacy")
        artifact = json.loads(checkpoint["artifact_json"])
        del artifact["goal_digest"]
        digest = digest_of({k: v for k, v in artifact.items() if k != "created_at"})
        # Construct the exact pre-invariant checkpoint shape.
        store.db.execute(
            "UPDATE mission_checkpoints SET artifact_json=?, goal_digest='',"
            " content_digest=? WHERE checkpoint_id=?",
            (json.dumps(artifact), digest, checkpoint["checkpoint_id"]),
        )
        assert store.restore_latest_checkpoint("legacy")["goal_digest"] == digest_of(
            "original"
        )
    finally:
        store.close()


def test_zero_exit_is_not_yield_and_successor_is_fenced(tmp_path):
    from continuity.fields import StaleFenceError

    path = tmp_path / "exit-custody.db"
    store = MissionStore(path)
    record = {
        "mission_id": "root",
        "instruction_id": "one-instruction",
        "mandate_id": "founder",
        "goal": "produce verified artifact",
        "acceptance_contract_digest": "contract",
        "risk_class": "LOW",
        "retry_budget": 1,
    }
    worker = dict.fromkeys(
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
    store.accept_mission(record)
    store.transition("root", "READY", "estate", "admit")
    first = store.acquire_lease("root", worker, now=1000, lease_seconds=100)
    store.transition(
        "root",
        "EXECUTING",
        "worker",
        "start",
        attempt_id=first["attempt_id"],
        lease_epoch=1,
        now=1001,
    )
    child = subprocess.run(  # noqa: S603 - fixed fixture process
        [sys.executable, "-c", "print('All done. Everything is green.')"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert child.returncode == 0
    result = store.observe_worker_exit(
        "root",
        first["attempt_id"],
        1,
        returncode=child.returncode,
        observation_ref="trusted-process-wait",
        now=1002,
    )
    assert result["action"] == "RECONCILE_AND_REASSIGN"
    assert result["settled"] is False
    assert store.get_mission("root")["state"] == "RECOVERY_PENDING"
    assert store.get_mission("root")["goal"] == record["goal"]
    assert store.get_mission("root")["retry_budget_remaining"] == 1
    with pytest.raises(StaleFenceError):
        store.heartbeat("root", first["attempt_id"], 1, now=1003)
    store.close()
    store = MissionStore(path)
    assert store.restore_latest_checkpoint("root")["goal_digest"] == digest_of(
        record["goal"]
    )
    store.transition("root", "REASSIGNING", "recovery", "takeover", now=1003)
    second = store.acquire_lease(
        "root", {**worker, "provider": "alternative"}, now=1004
    )
    assert second["lease_epoch"] == 2
    stale = store.observe_worker_exit(
        "root",
        first["attempt_id"],
        1,
        returncode=0,
        observation_ref="trusted-process-wait",
        now=1005,
    )
    assert stale["action"] == "IGNORE_STALE_EXIT"
    assert store.get_mission("root")["current_attempt_id"] == second["attempt_id"]
    assert store.get_mission("root")["retry_budget_remaining"] == 0
    assert store.db.execute("SELECT COUNT(*) FROM failure_classes").fetchone()[0] == 1
    store.close()


def test_obligation_conservation_law_holds_across_failures_settlement_and_cancellation(
    tmp_path,
):
    """Prove U_{t+1} = U_t + N_t - S_t - C_t across failures, settlement and cancellation."""
    signer = Ed25519PrivateKey.generate()
    store = MissionStore(
        tmp_path / "conservation.db",
        trusted_verifier_keys={
            "observer-independent": signer.public_key().public_bytes_raw()
        },
    )
    worker = dict.fromkeys(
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
    commit_sha = "b" * 40
    try:
        # Interval 1: accept N=3 obligations, trigger failures/exit-0/provider switch.
        for idx, mid in enumerate(("m-recover", "m-settle", "m-cancel"), start=1):
            store.accept_mission(
                {
                    "mission_id": mid,
                    "instruction_id": f"inst-{idx}",
                    "mandate_id": "founder",
                    "goal": f"goal-{mid}",
                    "acceptance_contract_digest": f"contract-{idx}",
                    "risk_class": "LOW",
                }
            )
        bal1 = store.verify_obligation_conservation()
        assert bal1["u_prev"] == 0
        assert bal1["n_accepted"] == 3
        assert bal1["s_settled"] == 0
        assert bal1["c_cancelled"] == 0
        assert bal1["u_actual"] == 3
        assert bal1["delta"] == 0

        # Worker exit 0, crash, and provider switch must NEVER decrement U_t.
        store.transition("m-recover", "READY", "estate", "admit", now=1010)
        lease_r = store.acquire_lease("m-recover", worker, now=1011)
        store.transition(
            "m-recover",
            "EXECUTING",
            "worker",
            "start",
            attempt_id=lease_r["attempt_id"],
            lease_epoch=1,
            now=1012,
        )
        store.observe_worker_exit(
            "m-recover",
            lease_r["attempt_id"],
            1,
            returncode=0,
            observation_ref="pr-closed-unmerged-or-exit-0",
            now=1013,
        )
        store.transition("m-recover", "REASSIGNING", "recovery", "reassign", now=1014)
        store.acquire_lease("m-recover", {**worker, "provider": "provider-b"}, now=1015)
        bal_after_failure = store.verify_obligation_conservation(
            since_event_id=bal1["max_event_id"], prior_outstanding=bal1["u_actual"]
        )
        assert bal_after_failure["n_accepted"] == 0
        assert bal_after_failure["s_settled"] == 0
        assert bal_after_failure["c_cancelled"] == 0
        assert bal_after_failure["u_actual"] == 3
        assert bal_after_failure["delta"] == 0

        # Interval 2: independently verify & settle m-settle (S=1) and authorise-cancel m-cancel (C=1).
        store.transition("m-settle", "READY", "estate", "admit")
        lease_s = store.acquire_lease("m-settle", worker, lease_seconds=600)
        for stage in ("EXECUTING", "VERIFYING", "PROMOTING", "DEPLOY_VERIFY"):
            store.transition(
                "m-settle",
                stage,
                "executor",
                "advance",
                attempt_id=lease_s["attempt_id"],
                lease_epoch=lease_s["lease_epoch"],
            )
        store.bind_expected_revision(
            "m-settle", lease_s["attempt_id"], lease_s["lease_epoch"], commit_sha
        )
        intent = store.record_effect_intent(
            "m-settle",
            lease_s["attempt_id"],
            lease_s["lease_epoch"],
            "deploy-probe",
            "live.meridianlabs.cloud",
            "idem-m-settle-1",
            {"expect": 200},
        )
        receipt_body = {
            "ok": True,
            "instruction_id": "inst-2",
            "acceptance_contract_digest": "contract-2",
            "epoch": lease_s["lease_epoch"],
            "commit_sha": commit_sha,
        }
        sig = base64.b64encode(
            signer.sign(
                effect_receipt_subject(
                    intent["effect_id"],
                    receipt_body,
                    "observer-independent",
                    "OBSERVED",
                    "RECONCILED",
                )
            )
        ).decode()
        store.record_receipt(
            intent["effect_id"],
            receipt_body,
            verified_by="observer-independent",
            observed_state="OBSERVED",
            reconciliation_status="RECONCILED",
            verifier_signature=sig,
        )
        store.transition(
            "m-settle",
            "OPERATING",
            "executor",
            "settled",
            evidence=f"effect:{intent['effect_id']}",
            attempt_id=lease_s["attempt_id"],
            lease_epoch=lease_s["lease_epoch"],
        )

        term = store.authorise_termination(
            "m-cancel",
            authority_actor="founder",
            authority_receipt="auth:founder-decision-2026-12-02",
            reason="superseded by unified control programme",
        )
        assert term["state"] == "AUTHORISED_TERMINATION"
        assert store.needs_takeover("m-cancel")["takeover"] is False

        bal2 = store.verify_obligation_conservation(
            since_event_id=bal_after_failure["max_event_id"],
            prior_outstanding=bal_after_failure["u_actual"],
        )
        assert bal2["u_prev"] == 3
        assert bal2["n_accepted"] == 0
        assert bal2["s_settled"] == 1
        assert bal2["c_cancelled"] == 1
        assert bal2["u_expected"] == 1
        assert bal2["u_actual"] == 1
        assert bal2["delta"] == 0

        # Cumulative balance from event 0 must also hold identically.
        bal_all = store.verify_obligation_conservation()
        assert bal_all["u_actual"] == 1
        assert bal_all["delta"] == 0
    finally:
        store.close()


def test_obligation_conservation_refuses_unauthorised_termination_and_tampering(
    tmp_path,
):
    """RED falsifiers: unauthorised termination, unreceipted state flips and erased rows fail closed."""
    store = MissionStore(tmp_path / "tamper.db")
    try:
        for mid in ("m-a", "m-b", "m-c"):
            store.accept_mission(
                {
                    "mission_id": mid,
                    "instruction_id": f"inst-{mid}",
                    "mandate_id": "founder",
                    "goal": f"goal-{mid}",
                    "acceptance_contract_digest": f"contract-{mid}",
                    "risk_class": "LOW",
                }
            )

        # Unauthorised actor or missing receipt cannot cancel an obligation.
        with pytest.raises(InvalidTransition):
            store.transition("m-a", "AUTHORISED_TERMINATION", "worker", "give up")
        with pytest.raises(InvalidTransition):
            store.authorise_termination(
                "m-a",
                authority_actor="agent-kimi",
                authority_receipt="auth:forged",
                reason="not founder",
            )
        with pytest.raises(InvalidTransition):
            store.authorise_termination(
                "m-a",
                authority_actor="founder",
                authority_receipt="narrative-only",
                reason="missing auth prefix",
            )
        assert store.verify_obligation_conservation()["u_actual"] == 3

        # Tamper 1: unreceipted flip to OPERATING must raise ConservationViolation.
        store.db.execute("UPDATE missions SET state='OPERATING' WHERE mission_id='m-a'")
        with pytest.raises(ConservationViolation):
            store.verify_obligation_conservation()
        store.db.execute("UPDATE missions SET state='ACCEPTED' WHERE mission_id='m-a'")

        # Tamper 2: unreceipted flip to AUTHORISED_TERMINATION must raise ConservationViolation.
        store.db.execute(
            "UPDATE missions SET state='AUTHORISED_TERMINATION' WHERE mission_id='m-b'"
        )
        with pytest.raises(ConservationViolation):
            store.verify_obligation_conservation()
        store.db.execute("UPDATE missions SET state='ACCEPTED' WHERE mission_id='m-b'")

        # Tamper 3: silent deletion of an accepted mission row must raise ConservationViolation.
        store.db.execute("DELETE FROM mission_checkpoints WHERE mission_id='m-c'")
        store.db.execute("DELETE FROM missions WHERE mission_id='m-c'")
        with pytest.raises(ConservationViolation):
            store.verify_obligation_conservation()
    finally:
        store.close()


def test_stalled_non_terminal_states_trigger_takeover_for_all_four_formerly_exempt_states(
    tmp_path: Path,
) -> None:
    """Greater Beast continuity (#7790): ACCEPTED, READY, RECOVERY_PENDING, and REASSIGNING
    must trigger takeover once stalled >= bound_s; only terminal states stay exempt."""
    store = MissionStore(tmp_path / "non_terminal_takeover.db")
    worker = dict.fromkeys(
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
    try:
        # 1. ACCEPTED
        store.accept_mission(
            {
                "mission_id": "m-acc",
                "instruction_id": "INS-ACC",
                "mandate_id": "M-1",
                "goal": "stalled accepted",
                "acceptance_contract_digest": "d-acc",
                "risk_class": "R",
            }
        )
        t_acc = store.get_mission("m-acc")["created_at"]
        assert (
            store.needs_takeover("m-acc", now=t_acc + 100, bound_s=600)["takeover"]
            is False
        )
        stalled_acc = store.needs_takeover("m-acc", now=t_acc + 601, bound_s=600)
        assert stalled_acc["takeover"] is True
        assert any("ACCEPTED" in r for r in stalled_acc["reasons"])

        # 2. READY
        store.accept_mission(
            {
                "mission_id": "m-rdy",
                "instruction_id": "INS-RDY",
                "mandate_id": "M-1",
                "goal": "stalled ready",
                "acceptance_contract_digest": "d-rdy",
                "risk_class": "R",
            }
        )
        t_rdy = store.get_mission("m-rdy")["created_at"]
        store.transition("m-rdy", "READY", "estate", "admit", now=t_rdy + 10)
        assert (
            store.needs_takeover("m-rdy", now=t_rdy + 100, bound_s=600)["takeover"]
            is False
        )
        stalled_rdy = store.needs_takeover("m-rdy", now=t_rdy + 611, bound_s=600)
        assert stalled_rdy["takeover"] is True
        assert any("READY" in r for r in stalled_rdy["reasons"])

        # 3. RECOVERY_PENDING & 4. REASSIGNING
        store.accept_mission(
            {
                "mission_id": "m-rec",
                "instruction_id": "INS-REC",
                "mandate_id": "M-1",
                "goal": "stalled recovery",
                "acceptance_contract_digest": "d-rec",
                "risk_class": "R",
            }
        )
        t_rec = store.get_mission("m-rec")["created_at"]
        store.transition("m-rec", "READY", "estate", "admit", now=t_rec + 10)
        store.acquire_lease("m-rec", worker, lease_seconds=300, now=t_rec + 20)
        store.begin_recovery("m-rec", "WORKER_CRASH", "fp-1", now=t_rec + 30)
        assert (
            store.needs_takeover("m-rec", now=t_rec + 100, bound_s=600)["takeover"]
            is False
        )
        stalled_rp = store.needs_takeover("m-rec", now=t_rec + 631, bound_s=600)
        assert stalled_rp["takeover"] is True
        assert any("RECOVERY_PENDING" in r for r in stalled_rp["reasons"])

        store.transition("m-rec", "REASSIGNING", "recovery", "reassign", now=t_rec + 40)
        assert (
            store.needs_takeover("m-rec", now=t_rec + 100, bound_s=600)["takeover"]
            is False
        )
        stalled_ra = store.needs_takeover("m-rec", now=t_rec + 641, bound_s=600)
        assert stalled_ra["takeover"] is True
        assert any("REASSIGNING" in r for r in stalled_ra["reasons"])

        # Terminal state AUTHORISED_TERMINATION remains permanently exempt
        store.authorise_termination(
            "m-acc",
            authority_actor="founder:owner",
            authority_receipt="auth:explicit-stop",
            reason="explicit stop",
            now=t_acc + 50,
        )
        assert (
            store.needs_takeover("m-acc", now=t_acc + 10_000, bound_s=600)["takeover"]
            is False
        )
    finally:
        store.close()
