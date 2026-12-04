"""idp#8304: the pre-push check runs in the cloud door, so no agent needs local tools or a skip.

Each assertion is a property the door must keep; every one fails on main, where the door does
not exist.
"""

from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
DOOR = ROOT / ".github" / "workflows" / "submit-gate.yml"


def _flow() -> dict:
    return yaml.safe_load(DOOR.read_text())


def test_the_door_opens_on_submit_branches_only():
    on = _flow().get("on", _flow().get(True))
    assert on == {"push": {"branches": ["submit/**"]}}


def test_the_check_is_the_one_ci_runs_not_a_copy():
    gate = _flow()["jobs"]["gate"]
    assert gate["uses"] == "./.github/workflows/fast-gate.yml"


def test_only_a_green_commit_reaches_a_lane():
    jobs = _flow()["jobs"]
    # idp#9048: promotion also waits on parity -- the PR's guarded-paths and claim-gate,
    # judged on the same commit -- so a lane is never green here and red on its PR.
    assert jobs["promote"]["needs"] == ["gate", "parity", "rehearse"]
    parity = "\n".join(s.get("run", "") for s in jobs["parity"]["steps"])
    assert "bin/idp-ci-guarded-paths" in parity and "bin/claim-gate" in parity
    script = "\n".join(s.get("run", "") for s in jobs["promote"]["steps"])
    assert "$SHA:refs/heads/lane/$name" in script, (
        "the exact checked commit is promoted"
    )
    assert "--no-verify" not in script, "the door itself never skips a check"


def test_a_red_commit_is_told_to_its_owner():
    owner = _flow()["jobs"]["tell-the-owner"]
    assert (
        owner["needs"] == ["gate", "parity", "rehearse"] and owner["if"] == "failure()"
    )
    script = "\n".join(s.get("run", "") for s in owner["steps"])
    assert "Claim:" in script and "/comments" in script


def test_the_caller_grants_what_the_reusable_gate_asks():
    perms = _flow()["permissions"]
    assert perms.get("pull-requests") == "read" and perms.get("contents") == "read"


def test_the_door_opens_the_lanes_pull_request_once():
    """idp#9048: after #9012 retired Greenlane nothing opened a PR for a promoted lane, so new
    lanes could never land. The machine opens it (founder 2026-11-30: no agent credential may)."""
    promote = _flow()["jobs"]["promote"]
    token = next(s for s in promote["steps"] if s.get("id") == "app")
    assert token["with"].get("permission-pull-requests") == "write"
    opener = next(
        s for s in promote["steps"] if "pull request" in (s.get("name") or "")
    )
    script = opener["run"]
    assert "pulls?state=open&head=" in script and 'if [ -n "$num" ]; then' in script, (
        "opened once; a later promotion only moves its head"
    )
    assert '-f head="lane/$name"' in script and "-f base=main" in script


def test_the_proof_is_machine_written_for_the_exact_head_before_any_credential():
    """idp#9198: PRs were born red on bddproof (no proof at open; stale after a head move).
    The door runs the head's Proof-Command on this checkout and writes the block itself."""
    promote = _flow()["jobs"]["promote"]
    names = [
        s.get("id") or s.get("name") or s.get("uses", "") for s in promote["steps"]
    ]
    assert names.index("proof") < names.index("pem") < names.index("app"), (
        "no credential exists while the proof runs"
    )
    proof = next(s for s in promote["steps"] if s.get("id") == "proof")["run"]
    assert "Proof-Command:" in proof and 'bash -c "$cmd"' in proof
    assert "head: %s" in proof and '"$SHA"' in proof
    assert "exit 1" in proof, (
        "a declared proof that fails or prints no runner counts stops the promotion"
    )
    opener = next(
        s for s in promote["steps"] if "pull request" in (s.get("name") or "")
    )
    assert opener["env"]["PROOF"] == "${{ steps.proof.outputs.block }}"
    assert "sed '/^BDD-PROOF$/,/^END-BDD-PROOF$/d'" in opener["run"], (
        "a moved head replaces, never stacks, the proof"
    )
