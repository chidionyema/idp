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
    # The command is the head's Proof-Command:, run by the one contract both the door and
    # bin/lane-preflight execute (idp#8925), which runs it with `bash -c "$cmd"`.
    assert "Proof-Command:" in proof and "bash bin/proof-run" in proof
    assert 'bash -c "$cmd"' in (ROOT / "bin" / "proof-run").read_text()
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


# --- every promoted head is proven (idp#9260) ---------------------------------------------------
# 2026-12-04: the door read Proof-Command: from the head commit alone. A merge, refresh or fold
# carries none, so the door ran no proof, promoted, and #9287 was born red twice in an hour with
# an older head's proof -- one of those heads also broke a test nobody had run.

RESOLVER = ROOT / "bin" / "submit-proof-command"


def _repo(tmp_path: Path) -> Path:
    import subprocess

    def git(*a: str) -> str:
        return subprocess.run(
            ["git", *a], cwd=tmp_path, check=True, capture_output=True, text=True
        ).stdout.strip()

    git("init", "-q", "-b", "main")
    git("config", "user.email", "t@example.com")
    git("config", "user.name", "t")
    git("commit", "-q", "--allow-empty", "-m", "base")
    git("branch", "base")
    return tmp_path


def _commit(repo: Path, msg: str) -> str:
    import subprocess

    subprocess.run(
        ["git", "commit", "-q", "--allow-empty", "-m", msg], cwd=repo, check=True
    )
    return subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def _resolve(repo: Path, sha: str):
    import subprocess

    return subprocess.run(
        ["bash", str(RESOLVER), sha, "base"], cwd=repo, capture_output=True, text=True
    )


def test_the_heads_own_proof_command_wins(tmp_path):
    repo = _repo(tmp_path)
    _commit(repo, "work\n\nProof-Command: echo old")
    head = _commit(repo, "more\n\nProof-Command: echo new")
    r = _resolve(repo, head)
    assert r.returncode == 0 and r.stdout.strip() == "echo new", r.stderr


def test_a_head_with_no_trailer_inherits_the_lanes_newest_proof(tmp_path):
    repo = _repo(tmp_path)
    _commit(repo, "work\n\nProof-Command: python3 -m pytest -q tests/test_x.py")
    head = _commit(repo, "Merge branch 'main' into lane/x")
    r = _resolve(repo, head)
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "python3 -m pytest -q tests/test_x.py"
    assert "inherited" in r.stderr


def test_a_head_nothing_proves_is_not_promoted_and_the_repair_is_printed(tmp_path):
    repo = _repo(tmp_path)
    head = _commit(repo, "work with no proof")
    r = _resolve(repo, head)
    assert r.returncode == 1 and r.stdout == ""
    assert "not promoted" in r.stderr and "repair" in r.stderr


def test_the_door_reads_the_whole_range_and_never_promotes_unproven():
    promote = _flow()["jobs"]["promote"]
    checkout = promote["steps"][0]
    assert checkout["with"]["fetch-depth"] == 0, (
        "the lane's range must be in the checkout"
    )
    proof = next(s for s in promote["steps"] if s.get("id") == "proof")["run"]
    assert "bin/submit-proof-command" in proof
    assert "the PR carries no machine proof" not in proof, (
        "an unproven head was promoted"
    )


def test_the_door_proves_a_head_in_the_environment_ci_grades_in():
    """A proof run in a thinner environment than the merge verdict is a second contract: the door
    installed only pytest and pyyaml, so #9283's executor tests died on `No module named 'redis'`
    at the door while lane-tests, which installs sovereign/requirements-dev.txt, passed them."""
    body = (ROOT / ".github" / "workflows" / "submit-gate.yml").read_text()
    lane = (ROOT / ".github" / "workflows" / "lane-tests.yml").read_text()
    assert "pip install -q -r sovereign/requirements-dev.txt" in lane
    assert "pip install --quiet -r sovereign/requirements-dev.txt" in body
    assert "pip install --quiet pytest pyyaml" not in body


def test_existing_pr_proof_precedes_leased_ref_update():
    promote = _flow()["jobs"]["promote"]
    script = next(
        s["run"] for s in promote["steps"] if "Publish proof" in s.get("name", "")
    )
    assert script.index("gh api -X PATCH") < script.index(
        " push -q --force-with-lease="
    )
    assert '--force-with-lease="$lane_ref:$prior"' in script
    assert 'origin "+$SHA:' not in script
    assert script.count('remote_sha "$submit_ref"') == 2
    assert '[ "$prior" != "$SHA" ]' in script
    assert "final proof mismatch" in script
    assert "final PR head mismatch" in script
    assert script.index("proof readback mismatch") < script.index(
        " push -q --force-with-lease="
    )


def test_certification_is_checked_from_main_before_credentials_and_published():
    steps = _flow()["jobs"]["promote"]["steps"]
    proof = next(s["run"] for s in steps if s.get("id") == "proof")
    cert = next(s["run"] for s in steps if s.get("id") == "certification")
    assert "git show origin/main:bin/pre-pr-certification.mjs" in cert
    ids = [s.get("id") for s in steps]
    assert ids.index("certification") < ids.index("proof") < ids.index("pem")
    assert "certification-plan-sha256: %s" in proof
    assert "production-status: PENDING_INDEPENDENT_EVIDENCE" in proof
    opener = next(s["run"] for s in steps if "pull request" in (s.get("name") or ""))
    assert "missing certification plan" in opener


def test_auto_merge_rechecks_certification_before_effect():
    workflow = (ROOT / ".github/workflows/merge-when-green.yml").read_text()
    assert workflow.index("node bin/pre-pr-certification.mjs --verify-pr") < workflow.index('gh pr merge "$1"')


def test_refresh_returns_to_submit_gate_before_pr_mutation():
    workflow = (ROOT / ".github/workflows/merge-when-green.yml").read_text()
    assert "pulls/$number/update-branch" not in workflow
    assert 'refs/heads/$submit:$head' in workflow
    assert 'CERT_READ_TOKEN: ${{ github.token }}' in workflow
