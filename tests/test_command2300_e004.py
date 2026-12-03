"""E004 component falsifiers on the existing custody machine, with real process loss.

These tests change only pytest-owned temporary files. They are NOT an end-to-end
BEAST/MITP/Solomon cloud admission or independent production acceptance certificate.
Client-state loss is not a physical laptop power-off. An authorised cloud E004
still has to establish those predicates on its actual execution home.
"""

from __future__ import annotations

import base64
import json
import os
import selectors
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "platform/estate"))
from continuity import MissionStore, RecordRejected, StaleFenceError  # noqa: E402
from continuity.util import digest_of, effect_receipt_subject  # noqa: E402

GOAL = "append one reversible isolated observation, without repeating the effect"
PAYLOAD = b"command2300-e004\n"
KEY = "e004-component-once"


def worker(database, lease, target, mode):
    store = MissionStore(database)
    try:
        if mode == "before":
            print("BEFORE_DISPATCH", flush=True)
            sys.stdin.readline()
        if mode == "lie":
            print("WORKER_CLAIMS_SUCCESS", flush=True)
            return 0
        effect = store.record_effect_intent(
            "e004",
            lease["attempt_id"],
            lease["lease_epoch"],
            "append-once",
            str(target),
            KEY,
            {"payload_sha256": digest_of(PAYLOAD.decode())},
        )
        if effect["duplicate"]:
            # An uncertain effect is owed to reconciliation, never blindly replayed.
            print(
                "REPLAY_REFUSED"
                if effect["state"] == "INTENDED"
                else "ALREADY_OBSERVED",
                flush=True,
            )
            return 0
        if mode == "intended":
            print("INTENDED_NOT_DISPATCHED", flush=True)
            sys.stdin.readline()
        store.assert_fence("e004", lease["attempt_id"], lease["lease_epoch"])
        with Path(target).open("ab") as output:
            output.write(PAYLOAD)
            output.flush()
            os.fsync(output.fileno())
        print("DISPATCHED", flush=True)
        if mode == "after":
            sys.stdin.readline()
        return 0
    except StaleFenceError:
        print("STALE_AUTHORITY_REFUSED", flush=True)
        return 23
    finally:
        store.close()


def setup(tmp_path, *, seconds=300, client_accept=False):
    signer = Ed25519PrivateKey.generate()
    database = tmp_path / "custody.sqlite"
    store = MissionStore(
        database,
        trusted_verifier_keys={
            "isolated-observer": signer.public_key().public_bytes_raw()
        },
    )
    record = {
        "mission_id": "e004",
        "instruction_id": "idp-8415-e004-component",
        "mandate_id": "pytest-isolated-component",
        "goal": GOAL,
        "acceptance_contract_digest": digest_of(
            {"target": "pytest-owned-file", "bytes": PAYLOAD.decode()}
        ),
        "risk_class": "I",
        "retry_budget": 4,
    }
    checkpoint = {
        "source_revision": os.environ.get("GITHUB_SHA", "UNVERIFIED_LOCAL_SOURCE")
    }
    if client_accept:
        captured = tmp_path / "client-state"
        captured.write_text(json.dumps({"record": record, "checkpoint": checkpoint}))
        completed = subprocess.run(
            [
                sys.executable,
                str(Path(__file__)),
                "--component-client",
                str(database),
                str(captured),
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert completed.returncode == 0, completed.stderr
        assert completed.stdout.strip() == "CLIENT_COMMITTED"
    else:
        store.accept_mission(record, extra_initial=checkpoint)
    store.transition(
        "e004", "READY", "fixture-controller", "isolated component fixture"
    )
    lease = acquire(store, seconds=seconds)
    store.transition(
        "e004",
        "EXECUTING",
        "component-worker",
        "execute fixture",
        attempt_id=lease["attempt_id"],
        lease_epoch=lease["lease_epoch"],
    )
    return store, lease, signer, tmp_path / "effect.jsonl"


def acquire(store, *, seconds=300):
    return store.acquire_lease(
        "e004",
        {
            "agent_adapter": "component-worker",
            "provider": "isolated-process-fixture",
            "model": "deterministic-no-model",
            "execution_host": os.environ.get("RUNNER_NAME", "UNVERIFIED_LOCAL_HOST"),
            "failure_domain": "pytest-child-process",
            "worktree_id": "pytest-owned-target",
            "base_sha": os.environ.get("GITHUB_SHA", "UNVERIFIED_LOCAL_SOURCE"),
        },
        lease_seconds=seconds,
    )


def launch(store, lease, target, mode="finish", *, entry=None):
    environment = dict(os.environ)
    environment["PYTHONPATH"] = str(ROOT / "platform/estate")
    return subprocess.Popen(
        [
            sys.executable,
            str(entry or Path(__file__)),
            "--component-worker",
            store.path,
            json.dumps(lease),
            str(target),
            mode,
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=environment,
    )


def marker(child, expected):
    with selectors.DefaultSelector() as selector:
        selector.register(child.stdout, selectors.EVENT_READ)
        if not selector.select(timeout=10):
            child.kill()
            stdout, stderr = child.communicate(timeout=10)
            pytest.fail(f"worker emitted no marker: {stdout!r} {stderr!r}")
    assert child.stdout.readline().strip() == expected


def kill_and_reassign(store, lease, child):
    child.send_signal(signal.SIGKILL)
    child.communicate(timeout=10)
    assert child.returncode == -signal.SIGKILL
    result = store.observe_worker_exit(
        "e004",
        lease["attempt_id"],
        lease["lease_epoch"],
        returncode=child.returncode,
        observation_ref="trusted pytest supervisor waitpid",
    )
    assert result["state"] == "RECOVERY_PENDING"
    return result


def successor(store):
    store.transition(
        "e004", "REASSIGNING", "fixture-supervisor", "reconciled then recover"
    )
    lease = acquire(store)
    store.transition(
        "e004",
        "EXECUTING",
        "component-worker",
        "reassigned fixture",
        attempt_id=lease["attempt_id"],
        lease_epoch=lease["lease_epoch"],
    )
    return lease


def independently_observe(store, signer, target):
    # The signing key is kept in the controller, never in argv/env/custody or the worker.
    # Same-host process separation here is not a claim of OS-principal isolation.
    assert target.read_bytes() == PAYLOAD
    effect = store.pending_effects("e004")[0]
    receipt = {"ok": True, "observed": PAYLOAD.decode(), "goal_digest": digest_of(GOAL)}
    signature = base64.b64encode(
        signer.sign(
            effect_receipt_subject(effect["effect_id"], receipt, "isolated-observer")
        )
    ).decode()
    store.record_receipt(
        effect["effect_id"], receipt, "isolated-observer", verifier_signature=signature
    )
    assert store.pending_effects("e004") == []


def finish(store, lease, target):
    child = launch(store, lease, target)
    stdout, stderr = child.communicate(timeout=10)
    assert child.returncode == 0, (stdout, stderr)
    return stdout.strip()


def test_obligation_survives_executor_killed_before_dispatch(tmp_path):
    store, lease, signer, target = setup(tmp_path)
    try:
        child = launch(store, lease, target, "before")
        marker(child, "BEFORE_DISPATCH")
        kill_and_reassign(store, lease, child)
        assert not target.exists()
        assert store.restore_latest_checkpoint("e004")["goal_digest"] == digest_of(GOAL)
        assert finish(store, successor(store), target) == "DISPATCHED"
        independently_observe(store, signer, target)
    finally:
        store.close()


def test_effect_survives_post_dispatch_kill_without_replay(tmp_path):
    store, lease, signer, target = setup(tmp_path)
    try:
        child = launch(store, lease, target, "after")
        marker(child, "DISPATCHED")
        kill_and_reassign(store, lease, child)
        assert target.read_bytes() == PAYLOAD
        independently_observe(store, signer, target)
        recovered = successor(store)
        assert finish(store, recovered, target) == "ALREADY_OBSERVED"
        assert target.read_bytes() == PAYLOAD
        with pytest.raises(StaleFenceError):
            store.assert_fence("e004", lease["attempt_id"], lease["lease_epoch"])
    finally:
        store.close()


def test_provider_process_loss_requires_a_successor_lease(tmp_path):
    store, lease, _, target = setup(tmp_path)
    try:
        child = launch(store, lease, target, "before")
        marker(child, "BEFORE_DISPATCH")
        kill_and_reassign(store, lease, child)
        stale = launch(store, lease, target)
        stdout, _ = stale.communicate(timeout=10)
        assert stale.returncode == 23 and "STALE_AUTHORITY_REFUSED" in stdout
        assert not target.exists()
        recovered = successor(store)
        assert recovered["lease_epoch"] > lease["lease_epoch"]
        assert finish(store, recovered, target) == "DISPATCHED"
    finally:
        store.close()


def test_removing_client_state_does_not_remove_runner_custody(tmp_path):
    store, lease, _, target = setup(tmp_path, client_accept=True)
    client = tmp_path / "client-state"
    assert json.loads(client.read_text())["record"]["goal"] == GOAL
    assert store.get_mission("e004")["goal"] == GOAL
    client.unlink()
    try:
        assert finish(store, lease, target) == "DISPATCHED"
        assert target.read_bytes() == PAYLOAD and not client.exists()
    finally:
        store.close()


def test_uncertain_command_replay_is_refused_pending_observation(tmp_path):
    store, lease, _, target = setup(tmp_path)
    try:
        assert finish(store, lease, target) == "DISPATCHED"
        assert finish(store, lease, target) == "REPLAY_REFUSED"
        assert target.read_bytes() == PAYLOAD
        assert len(store.pending_effects("e004")) == 1
    finally:
        store.close()


def test_lying_worker_and_unregistered_signature_cannot_settle(tmp_path):
    store, lease, _, target = setup(tmp_path)
    try:
        child = launch(store, lease, target, "lie")
        stdout, _ = child.communicate(timeout=10)
        assert child.returncode == 0 and "CLAIMS_SUCCESS" in stdout
        assert not target.exists()
        effect = store.record_effect_intent(
            "e004",
            lease["attempt_id"],
            lease["lease_epoch"],
            "append-once",
            str(target),
            KEY,
            {"claimed": "ok"},
        )
        forged = {"ok": True, "observed": "worker says so"}
        attacker = Ed25519PrivateKey.generate()
        signature = base64.b64encode(
            attacker.sign(
                effect_receipt_subject(effect["effect_id"], forged, "isolated-observer")
            )
        ).decode()
        with pytest.raises(RecordRejected):
            store.record_receipt(
                effect["effect_id"],
                forged,
                "isolated-observer",
                verifier_signature=signature,
            )
        result = store.observe_worker_exit(
            "e004",
            lease["attempt_id"],
            lease["lease_epoch"],
            returncode=0,
            observation_ref="supervisor saw clean exit without effect",
        )
        assert result["settled"] is False and result["state"] == "RECOVERY_PENDING"
    finally:
        store.close()


def test_expired_authority_prevents_further_effects(tmp_path):
    store, lease, _, target = setup(tmp_path, seconds=2)
    try:
        assert finish(store, lease, target) == "DISPATCHED"
        time.sleep(max(0, lease["lease_expires_at"] - time.time()) + 0.05)
        child = launch(store, lease, target)
        stdout, _ = child.communicate(timeout=10)
        assert child.returncode == 23 and "STALE_AUTHORITY_REFUSED" in stdout
        assert target.read_bytes() == PAYLOAD
    finally:
        store.close()


def test_retiring_worker_entry_preserves_portable_intent(tmp_path):
    store, lease, _, target = setup(tmp_path)
    database = store.path
    retired = tmp_path / "retired-worker.py"
    retired.write_bytes(Path(__file__).read_bytes())
    child = launch(store, lease, target, "before", entry=retired)
    marker(child, "BEFORE_DISPATCH")
    kill_and_reassign(store, lease, child)
    retired.unlink()
    store.close()
    replacement = MissionStore(database)
    try:
        assert replacement.restore_latest_checkpoint("e004")[
            "goal_digest"
        ] == digest_of(GOAL)
        assert finish(replacement, successor(replacement), target) == "DISPATCHED"
        assert not retired.exists()
    finally:
        replacement.close()


def test_kill_between_intent_persistence_and_effect_keeps_uncertainty(tmp_path):
    store, lease, _, target = setup(tmp_path)
    try:
        child = launch(store, lease, target, "intended")
        marker(child, "INTENDED_NOT_DISPATCHED")
        assert len(store.pending_effects("e004")) == 1 and not target.exists()
        kill_and_reassign(store, lease, child)
        assert len(store.pending_effects("e004")) == 1 and not target.exists()
        assert store.get_mission("e004")["state"] == "RECOVERY_PENDING"
        assert store.restore_latest_checkpoint("e004")["goal_digest"] == digest_of(GOAL)
    finally:
        store.close()


def test_suspended_worker_rechecks_fence_before_touching_target(tmp_path):
    store, lease, _, target = setup(tmp_path)
    child = launch(store, lease, target, "intended")
    try:
        marker(child, "INTENDED_NOT_DISPATCHED")
        store.begin_recovery("e004", "PROVIDER_REVOKED", "fixture-provider-revocation")
        stdout, stderr = child.communicate(input="resume\n", timeout=10)
        assert child.returncode == 23, (stdout, stderr)
        assert "STALE_AUTHORITY_REFUSED" in stdout and not target.exists()
        assert len(store.pending_effects("e004")) == 1
    finally:
        if child.poll() is None:
            child.kill()
            child.communicate(timeout=10)
        store.close()


if (
    __name__ == "__main__"
    and len(sys.argv) == 6
    and sys.argv[1] == "--component-worker"
):
    raise SystemExit(
        worker(sys.argv[2], json.loads(sys.argv[3]), Path(sys.argv[4]), sys.argv[5])
    )


if (
    __name__ == "__main__"
    and len(sys.argv) == 4
    and sys.argv[1] == "--component-client"
):
    captured = json.loads(Path(sys.argv[3]).read_text())
    client_store = MissionStore(sys.argv[2])
    try:
        client_store.accept_mission(
            captured["record"], extra_initial=captured["checkpoint"]
        )
        print("CLIENT_COMMITTED", flush=True)
    finally:
        client_store.close()
