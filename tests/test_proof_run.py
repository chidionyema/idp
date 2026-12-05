"""bin/proof-run: the submit door's proof contract, run by the door and by lane-preflight (idp#8925).

Run 47498119256 passed parity, fast-gate and rehearsal, then the door refused a proof whose six
assertions passed because it printed no runner counts. One contract, exercised before the push,
makes that refusal impossible to discover late.
"""

from __future__ import annotations

import pathlib
import re
import shutil
import subprocess

ROOT = pathlib.Path(__file__).resolve().parent.parent


def _repo(tmp_path: pathlib.Path, proof: str) -> pathlib.Path:
    repo = tmp_path / "r"
    (repo / "bin").mkdir(parents=True)
    for name in ("proof-run", "submit-proof-command"):
        shutil.copy(ROOT / "bin" / name, repo / "bin" / name)
    git = ["git", "-C", str(repo)]
    subprocess.run([*git, "init", "-q", "-b", "main"], check=True)
    subprocess.run([*git, "config", "user.email", "t@example.invalid"], check=True)
    subprocess.run([*git, "config", "user.name", "t"], check=True)
    subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "base"], check=True)
    subprocess.run([*git, "branch", "base"], check=True)
    msg = "change\n\n" + (f"Proof-Command: {proof}\n" if proof else "")
    subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", msg], check=True)
    return repo


def _run(repo: pathlib.Path, timeout: str = "20", out: pathlib.Path | None = None):
    env = {"PATH": "/usr/bin:/bin", "PROOF_TIMEOUT": timeout}
    if out:
        env["PROOF_SUMMARY_FILE"] = str(out)
    return subprocess.run(
        ["bash", "bin/proof-run", "HEAD", "base"],
        cwd=repo,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )


def test_a_proof_with_runner_counts_is_proven(tmp_path):
    repo = _repo(tmp_path, "printf '# tests 3\\n# pass 3\\n# fail 0\\n'")
    out = tmp_path / "summary"
    r = _run(repo, out=out)
    assert r.returncode == 0, r.stderr
    assert "# pass 3" in out.read_text()


def test_a_passing_proof_with_no_counts_is_refused_like_run_47498119256(tmp_path):
    repo = _repo(tmp_path, "echo PASS discover; echo PASS verify")
    r = _run(repo)
    assert r.returncode == 1
    assert "no test-runner counts" in r.stderr


def test_a_failing_proof_is_refused_even_with_counts(tmp_path):
    repo = _repo(tmp_path, "printf '# pass 1\\n# fail 1\\n'; exit 1")
    r = _run(repo)
    assert r.returncode == 1
    assert "exited 1" in r.stderr


def test_a_proof_past_its_budget_is_refused(tmp_path):
    repo = _repo(tmp_path, "sleep 5; echo '1 passed'")
    r = _run(repo, timeout="1")
    assert r.returncode == 1
    assert "ran past 1s" in r.stderr


def test_nothing_to_prove_is_its_own_answer(tmp_path):
    repo = _repo(tmp_path, "")
    assert _run(repo).returncode == 2


def test_the_door_and_the_preflight_share_one_contract():
    gate = (ROOT / ".github/workflows/submit-gate.yml").read_text()
    pre = (ROOT / "bin/lane-preflight").read_text()
    assert "bash bin/proof-run" in gate
    assert "bin/proof-run" in pre
    rule = re.escape("# (tests|pass|fail)")
    assert not re.search(rule, gate), (
        "the counting rule has a second copy in submit-gate"
    )
    assert not re.search(rule, pre), (
        "the counting rule has a second copy in lane-preflight"
    )
    assert re.search(rule, (ROOT / "bin/proof-run").read_text())
