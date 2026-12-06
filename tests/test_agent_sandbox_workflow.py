"""agent-sandbox.yml: the agent can reach nothing that matters, and only graded work leaves.

crew#975 CP11. Each test is one property the design rests on, read from the real workflow file;
weakening the file (a token in the agent job, a task interpolated into a script, the firewall run
from the patched tree) turns one red. The last test runs the open-pr refusal step itself against a
real git repository.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/agent-sandbox.yml"
JOBS = yaml.safe_load(WORKFLOW.read_text())["jobs"]


def _steps(job: str) -> list[dict]:
    return JOBS[job]["steps"]


def _step(job: str, name_starts: str) -> dict:
    return next(s for s in _steps(job) if s.get("name", "").startswith(name_starts))


def _text(job: str) -> str:
    return yaml.safe_dump(JOBS[job])


def test_the_agent_job_can_only_read():
    assert JOBS["agent"]["permissions"] == {"contents": "read"}


@pytest.mark.parametrize("job", ["admit", "agent", "firewall"])
def test_no_credential_is_left_in_git_where_untrusted_or_graded_work_runs(job):
    checkouts = [
        s for s in _steps(job) if s.get("uses", "").startswith("actions/checkout@")
    ]
    assert checkouts
    assert all(s["with"]["persist-credentials"] is False for s in checkouts)


@pytest.mark.parametrize(
    "secret", ["SEED_GITHUB_APP", "AGENT_TRANSCRIPT_AGE_KEY", "GITHUB_TOKEN"]
)
def test_the_agent_job_never_sees_a_secret_that_could_publish_or_read_back(secret):
    assert secret not in _text("agent")


def test_no_input_is_ever_interpolated_into_a_script():
    for job in JOBS:
        for s in _steps(job):
            assert not re.search(
                r"\$\{\{\s*(inputs|github\.event)\.", s.get("run", "")
            ), (
                job,
                s.get("name"),
            )


def test_the_firewall_is_mains_code_not_the_patched_tree():
    assert all(
        s["with"]["ref"] == "main"
        for j in ("firewall", "submit-lane")
        for s in _steps(j)
        if s.get("uses", "").startswith("actions/checkout@")
    )
    grade = _step("firewall", "Grade every claim")["run"]
    assert "bin/epistemic_firewall.py" in grade and 'exit "$rc"' in grade


def test_nothing_is_published_until_the_firewall_passes():
    assert "firewall" in JOBS["submit-lane"]["needs"]


def test_the_work_lands_through_the_greenlane_not_a_pull_request():
    """AGENTS.md section 2: an agent pushes lane/<name> and the Greenlane lands it."""
    text = _text("submit-lane")
    assert "gh pr create" not in text
    commit = _step("submit-lane", "Commit through the estate's own hooks")["run"]
    assert 'branch="submit/agent-${HARNESS}-${GITHUB_RUN_ID}"' in commit
    assert (
        "core.hooksPath .githooks" in commit
    )  # the stamp comes from the estate's hook
    # the App's checkout pushes, so the push is the App's and the lander's push trigger fires
    checkout = next(
        s
        for s in _steps("submit-lane")
        if s.get("uses", "").startswith("actions/checkout@")
    )
    assert checkout["with"]["token"] == "${{ steps.app.outputs.token }}"  # noqa: S105


def test_every_action_is_pinned_to_a_commit():
    for job in JOBS:
        for s in _steps(job):
            if "uses" in s:
                # owner/repo[/sub-action]@<40-hex commit>: a sub-action (actions/cache/save)
                # is pinned exactly like its parent.
                assert re.fullmatch(
                    r"[\w.-]+/[\w.-]+(?:/[\w.-]+)*@[0-9a-f]{40}", s["uses"]
                ), s["uses"]


def _repo(tmp_path: Path) -> Path:
    r = tmp_path / "r"
    r.mkdir()

    def git(*a):
        subprocess.run(["git", "-C", str(r), *a], check=True, capture_output=True)

    git("init", "-q", "-b", "main")
    git("config", "user.email", "t@t")
    git("config", "user.name", "t")
    (r / ".github/workflows").mkdir(parents=True)
    (r / ".github/workflows/ci.yml").write_text("on: push\n")
    (r / "app.py").write_text("x = 1\n")
    git("add", "-A")
    git("commit", "-q", "-m", "base")
    # The steps call the trusted main's own bin/ (the applicator, language-gate, the hooks'
    # helpers). Give the disposable repo that bin/ without making it part of any diff: the
    # applicator refuses a dirty checkout, and a patch must not carry it.
    (r / "bin").symlink_to(ROOT / "bin")
    with open(r / ".git/info/exclude", "a") as fh:
        fh.write("/bin\n")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    return r


def _patch(r: Path, change) -> str:
    change(r)
    subprocess.run(["git", "-C", str(r), "add", "-A"], check=True)
    p = subprocess.run(
        ["git", "-C", str(r), "diff", "--cached", "--binary", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    subprocess.run(["git", "-C", str(r), "reset", "-q", "--hard", "HEAD"], check=True)
    subprocess.run(["git", "-C", str(r), "clean", "-qfd"], check=True)
    return p


def _refusal_step(
    r: Path, patch: str, tmp_path: Path, scope_env: dict[str, str] | None = None
) -> subprocess.CompletedProcess:
    """Run the step's own shell after its decrypt lines, with the patch already in place."""
    run = _step("submit-lane", "Apply the patch")["run"]
    tail = run[run.index('[ -s "$work/patch" ]') :]
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    (work / "patch").write_text(patch)
    head = subprocess.run(
        ["git", "-C", str(r), "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    (work / "base").write_text(head + "\n")
    env = dict(
        os.environ,
        **(scope_env if scope_env is not None else _admitted(r, tmp_path, "app.py")),
    )
    return subprocess.run(
        ["bash", "-c", f'set -euo pipefail\nwork="{work}"\n{tail}'],
        cwd=r,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )


def _admitted(r: Path, tmp_path: Path, scope: str) -> dict[str, str]:
    """What the agent job's admission step hands the submit lane, made by the real door."""
    out = tmp_path / "admission"
    p = subprocess.run(
        [
            sys.executable,
            str(ROOT / "bin/legion-admit"),
            "--out",
            str(out),
            "--skip-capacity",
        ],
        cwd=r,
        env=dict(os.environ, TASK=f"Scope: {scope}"),
        capture_output=True,
        text=True,
    )
    assert p.returncode == 0, p.stdout + p.stderr
    return {
        "SCOPE_JSON": (out / "scope.json").read_text(),
        "SCOPE_SHA256": (out / "scope.sha256").read_text().strip(),
    }


@pytest.mark.parametrize(
    ("change", "refused"),
    [
        (lambda r: (r / "app.py").write_text("x = 2\n"), False),
        (lambda r: (r / ".github/workflows/ci.yml").write_text("on: []\n"), True),
        (lambda r: (r / ".github/workflows/ci.yml").rename(r / "moved.yml"), True),
        (
            lambda r: (
                (r / ".githooks").mkdir()
                or (r / ".githooks/pre-push").write_text("exit 0\n")
            ),
            True,
        ),
    ],
)
def test_the_open_pr_step_refuses_a_patch_that_touches_ci_or_hooks(
    tmp_path, change, refused
):
    r = _repo(tmp_path)
    p = _refusal_step(r, _patch(r, change), tmp_path)
    assert (p.returncode != 0) is refused, p.stdout + p.stderr


def test_an_empty_patch_is_a_failure_not_a_quiet_success(tmp_path):
    r = _repo(tmp_path)
    p = _refusal_step(r, "", tmp_path)
    assert p.returncode != 0 and "changed nothing" in p.stdout


# The agent step itself, run with a stand-in harness on PATH. Run 36317202633 died here in 0.75s
# with no message: the structural tests above passed, and the step had never executed.
FAKE = {
    "pi": 'for a; do [ "$prev" = --session-dir ] && d="$a"; prev="$a"; done\n'
    'echo "{}" > "$d/2026-09-27T00-00-00Z_s.jsonl"\necho there >> a.txt\n',
    "claude": 'mkdir -p "$HOME/.claude/projects/p"\necho "{}" > "$HOME/.claude/projects/p/s.jsonl"\n'
    "echo there >> a.txt\n",
}


def _agent_step(
    tmp_path: Path,
    harness: str,
    fake: str | None,
    overrides: dict[str, str] | None = None,
) -> tuple[subprocess.CompletedProcess, Path]:
    r = _repo(tmp_path)
    (r / "a.txt").write_text("hi\n")
    subprocess.run(["git", "-C", str(r), "add", "-A"], check=True)
    subprocess.run(["git", "-C", str(r), "commit", "-qm", "a"], check=True)
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    for name, body in FAKE.items():
        f = bin_ / name
        f.write_text("#!/bin/bash\n" + (fake if fake is not None else body))
        f.chmod(0o755)
    ruff = shutil.which("ruff")
    if ruff:
        (bin_ / "ruff").symlink_to(ruff)
    temp, home = tmp_path / "runner", tmp_path / "home"
    temp.mkdir()
    home.mkdir()
    # What the admission step leaves for the run step (idp#8283).
    (temp / "admission").mkdir()
    (temp / "admission" / "contract.txt").write_text(
        "\n\nLEGION ADMISSION: a.txt, app.py only\n"
    )
    # The claude-native launcher is main's bin/claude-anthropic; stand it in, never call Anthropic.
    (r / "bin").unlink()
    (r / "bin").mkdir()
    (r / "bin" / "claude-anthropic").write_text(
        '#!/bin/bash\n[ "$1" = --verify-live ] && { echo receipt; exit 0; }\nshift; exec claude "$@"\n'
    )
    (r / "bin" / "claude-anthropic").chmod(0o755)
    admitted_provider = {"gemini": "google", "pi": "minimax", "claude-code": ""}
    env = {
        "PATH": f"{bin_}:/usr/bin:/bin",
        "HOME": str(home),
        "RUNNER_TEMP": str(temp),
        "HARNESS": harness,
        "TASK": "append there",
        "CLAUDE_CODE_OAUTH_TOKEN": "x",
        "MINIMAX_API_KEY": "x",
        "GEMINI_API_KEY": "x",
        "ADMITTED_PROVIDER": admitted_provider[harness],
        "ADMITTED_FALLBACK": "1",
    }
    env.update(overrides or {})
    run = _step("agent", "Run the agent")["run"]
    p = subprocess.run(
        ["bash", "-e", "-c", run],
        cwd=r,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return p, temp / "out"


@pytest.mark.parametrize("harness", ["pi", "claude-code", "gemini"])
def test_the_agent_step_hands_on_a_transcript_and_the_patch(tmp_path, harness):
    p, out = _agent_step(tmp_path, harness, None)
    assert p.returncode == 0, p.stdout + p.stderr
    assert (out / "transcript.jsonl").read_text() == "{}\n"
    assert "+there" in (out / "patch").read_text()


def test_a_harness_that_leaves_no_transcript_says_why(tmp_path):
    p, _ = _agent_step(tmp_path, "pi", 'echo "error: no API key for minimax"; exit 1\n')
    assert p.returncode == 1
    assert "harness exit 1" in p.stdout and "private diagnostic retained" in p.stdout
    assert "no API key for minimax" not in p.stdout


def test_a_harness_that_fails_stops_the_run_with_the_providers_reason(tmp_path):
    """Run 36317773590: pi exited 1 in 0.6s, left a transcript, and the firewall passed it."""
    body = FAKE["pi"] + (
        'echo \'401 {"type":"error","error":{"type":"authentication_error","message":"login fail"}}\'\nexit 1\n'
    )
    p, _ = _agent_step(tmp_path, "pi", body)
    assert p.returncode == 1, p.stdout + p.stderr
    assert "401 authentication_error" in p.stdout
    assert "login fail" not in p.stdout


def test_gemini_runs_in_pi_on_googles_api_with_its_own_key(tmp_path):
    """Gemini is a model, pi is a harness: the estate's transcript format, Google's provider."""
    body = 'echo "$@" > "$HOME/args"\n' + FAKE["pi"]
    p, _ = _agent_step(tmp_path, "gemini", body)
    assert p.returncode == 0, p.stdout + p.stderr
    args = (tmp_path / "home" / "args").read_text()
    assert "--provider google" in args and "--model gemini-3.5-flash" in args
    run = _step("agent", "Run the agent")
    assert "secrets.SEED_GEMINI_API_KEY" in run["env"]["GEMINI_API_KEY"]


def test_failed_gemini_preserves_its_private_transcript(tmp_path):
    private_detail = "private-provider-diagnostic-sentinel"
    body = FAKE["pi"] + f'echo "{private_detail}"\nexit 1\n'
    result, out = _agent_step(tmp_path, "gemini", body)
    assert result.returncode == 1
    assert private_detail not in result.stdout + result.stderr
    assert private_detail in (out / "stdout").read_text()
    assert (out / "transcript.jsonl").read_text() == "{}\n"


def test_private_evidence_is_sealed_and_uploaded_after_agent_failure():
    assert _step("agent", "Encrypt what leaves").get("if") == "always()"
    upload = next(
        step
        for step in _steps("agent")
        if step.get("uses", "").startswith("actions/upload-artifact@")
    )
    assert upload.get("if") == "always()"
    assert upload["with"]["path"] == "${{ runner.temp }}/sealed/work.tar.age"


# The claim and the commit, run for real: a fake `gh`, a bare origin, the estate's own hooks.
_GH = """#!/bin/bash
echo "$@" >> "$GH_LOG"
case "$1 $2" in
  "issue create") echo "https://github.com/o/r/issues/77" ;;
esac
"""


def _claim_gate_regex():
    src = (ROOT / "bin/claim-gate").read_text()
    start = src.index("CLAIM = re.compile(")
    ns: dict = {"re": re}
    exec(src[start : src.index(")\n", start) + 2], ns)  # noqa: S102 -- the gate's own regex
    return ns["CLAIM"]


def _submit(tmp_path: Path, issue: str):
    r = _repo(tmp_path)
    bare = tmp_path / "origin.git"
    subprocess.run(["git", "init", "-q", "--bare", str(bare)], check=True)
    subprocess.run(
        ["git", "-C", str(r), "remote", "add", "origin", str(bare)], check=True
    )
    (r / ".githooks").mkdir()
    for hook in (
        "commit-msg",
    ):  # the stamp; pre-commit's linters are installed in the job
        (r / ".githooks" / hook).write_text((ROOT / ".githooks" / hook).read_text())
        (r / ".githooks" / hook).chmod(0o755)
    subprocess.run(["git", "-C", str(r), "add", "-A"], check=True)
    subprocess.run(["git", "-C", str(r), "commit", "-qm", "hooks"], check=True)
    (r / "app.py").write_text("x = 2\n")
    # A rename to a non-Python file: a NEW Python file needs a Language-Exception trailer
    # (bin/language-gate), which the submit lane cannot write, and legion-admit refuses such a
    # scope before inference (tests/test_legion_admit.py).
    (r / "app.py").rename(r / "lib.rs")
    subprocess.run(["git", "-C", str(r), "add", "-A"], check=True)
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    (bin_ / "gh").write_text(_GH)
    (bin_ / "gh").chmod(0o755)
    out = tmp_path / "gh_output"
    env = {
        "PATH": f"{bin_}:/usr/bin:/bin",
        "HOME": str(tmp_path),
        "GH_LOG": str(tmp_path / "gh.log"),
        "GITHUB_OUTPUT": str(out),
        "GITHUB_RUN_ID": "4242",
        "RUNNER_TEMP": str(tmp_path),
        "HARNESS": "gemini",
        "TASK": "fix the router\nsecond line",
        "ISSUE": issue,
        "RUN_URL": "https://example/run",
    }
    claim = _step("submit-lane", "Claim the work")["run"]
    p1 = subprocess.run(
        ["bash", "-c", claim], cwd=r, env=env, capture_output=True, text=True
    )
    assert p1.returncode == 0, p1.stdout + p1.stderr
    for line in out.read_text().splitlines():
        k, v = line.split("=", 1)
        env[k.upper()] = v
    env["CERT_PLAN"] = json.dumps(
        {
            "agent": env["AGENT"],
            "claim": "#" + env["NUM"],
            "proof_command": "python3 -m pytest -q tests/test_capabilities_are_conserved.py",
        }
    )
    commit = _step("submit-lane", "Commit through the estate's own hooks")["run"]
    p2 = subprocess.run(
        ["bash", "-c", commit], cwd=r, env=env, capture_output=True, text=True
    )
    return p2, r, bare, (tmp_path / "gh.log").read_text()


@pytest.mark.parametrize("issue", ["", "31"])
def test_the_lane_carries_a_claim_the_gate_accepts_and_the_hooks_stamp(tmp_path, issue):
    p, r, bare, gh = _submit(tmp_path, issue)
    assert p.returncode == 0, p.stdout + p.stderr
    num = issue or "77"
    assert ("issue create" in gh) is (not issue)
    claim = next(ln for ln in gh.splitlines() if "CLAIM agent=" in ln)
    m = _claim_gate_regex().search(claim[claim.index("CLAIM") :])
    assert m and m["agent"] == "gemini"
    assert set(m["paths"].split(",")) == {
        "app.py",
        "lib.rs",
    }  # both sides of the rename
    msg = subprocess.run(
        [
            "git",
            "--git-dir",
            str(bare),
            "log",
            "-1",
            "--format=%B",
            "submit/agent-gemini-4242",
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    assert f"Claim: #{num}" in msg and "Agent: gemini" in msg
    assert "X-Idp-Signed: " in msg
    assert "Proof-Command: python3 -m pytest" in msg
    assert "Certification-Plan: " in msg
    assert msg.splitlines()[0] == "agent-sandbox (gemini): fix the router"


def test_legion_fallback_uses_only_the_successful_provider_worktree(tmp_path):
    """A failed first model must not poison the successful provider's patch."""
    body = """d=""
provider=""
prev=""
for a in "$@"; do
    [ "$prev" = --session-dir ] && d="$a"
    [ "$prev" = --provider ] && provider="$a"
    prev="$a"
done
mkdir -p "$d"
if [ "$provider" = google ]; then
    echo '{"provider":"google","status":"failed"}' > "$d/google.jsonl"
    echo 'FIRST_PROVIDER_EDIT' >> a.txt
    echo 'private-authentication-secret-sentinel'
    exit 1
fi
echo '{"provider":"minimax","status":"success"}' > "$d/minimax.jsonl"
echo 'SECOND_PROVIDER_EDIT' >> a.txt
"""
    result, out = _agent_step(tmp_path, "gemini", body, {"LEGION_FAILOVER": "1"})
    assert result.returncode == 0, result.stdout + result.stderr
    assert "fallback=minimax exit=0" in result.stdout
    assert "private-authentication-secret-sentinel" not in result.stdout
    assert "private-authentication-secret-sentinel" not in result.stderr
    assert "FIRST_PROVIDER_EDIT" not in (out / "patch").read_text()
    assert "SECOND_PROVIDER_EDIT" in (out / "patch").read_text()
    assert '"provider":"minimax"' in (out / "transcript.jsonl").read_text()
    assert '"provider":"google"' in (out / "google.failed.transcript.jsonl").read_text()
    assert (
        "private-authentication-secret-sentinel"
        in (out / "google.failed.stdout").read_text()
    )


def test_legion_fallback_is_not_used_without_a_second_provider_key(tmp_path):
    body = FAKE["pi"] + 'echo "private-rate-limit-sentinel 429"\nexit 1\n'
    result, out = _agent_step(
        tmp_path,
        "gemini",
        body,
        {"LEGION_FAILOVER": "1", "MINIMAX_API_KEY": ""},
    )
    assert result.returncode == 1
    assert "fallback=unavailable" in result.stdout
    assert "capacity-or-rate-limit" in result.stdout
    assert "private-rate-limit-sentinel" not in result.stdout
    assert (out / "transcript.jsonl").exists()


def test_manual_gemini_failure_does_not_silently_switch_providers(tmp_path):
    body = FAKE["pi"] + 'echo "private-no-failover"\nexit 1\n'
    result, out = _agent_step(tmp_path, "gemini", body, {"LEGION_FAILOVER": "0"})
    assert result.returncode == 1
    assert "fallback=minimax" not in result.stdout
    assert "private-no-failover" not in result.stdout
    assert not (out / "google.failed.stdout").exists()


def test_legion_failover_disabled_for_manual_workflow_dispatch():
    step = _step("agent", "Run the agent")
    assert (
        "github.event_name == 'issues' && '1' || '0'" in step["env"]["LEGION_FAILOVER"]
    )
    assert JOBS["agent"]["permissions"] == {"contents": "read"}
    # The firewall is still mandatory after the cloud provider switch.
    assert "firewall" in JOBS["submit-lane"]["needs"]
    assert "git reset --hard" in step["run"] and "git clean -fd" in step["run"]
    encrypted = _step("agent", "Encrypt what leaves")["run"]
    assert "google.failed.transcript.jsonl" in encrypted


def test_admission_is_an_independent_trusted_job_and_binds_the_patch():
    assert JOBS["agent"]["needs"] == "admit"
    assert JOBS["admit"]["permissions"] == {"contents": "read"}
    assert "bin/legion-admit" in _step("admit", "Admit exact scope")["run"]
    checkout = next(
        s for s in _steps("agent") if s.get("uses", "").startswith("actions/checkout@")
    )
    assert checkout["with"]["ref"] == "${{ needs.admit.outputs.base }}"
    submit = _step("submit-lane", "Apply the patch")
    assert "admit" in JOBS["submit-lane"]["needs"]
    assert submit["env"]["SCOPE_JSON"] == "${{ needs.admit.outputs.scope_json }}"
    assert submit["env"]["SCOPE_SHA256"] == "${{ needs.admit.outputs.scope_sha256 }}"
    scope_args = '--scope-file "$work/scope.json" --scope-sha256 "$SCOPE_SHA256"'
    assert scope_args in submit["run"]


def test_outside_admitted_scope_is_refused_even_if_otherwise_legal(tmp_path):
    r = _repo(tmp_path)
    p = _refusal_step(
        r, _patch(r, lambda repo: (repo / "other.txt").write_text("no")), tmp_path
    )
    assert p.returncode != 0 and "exceeds admitted scope" in p.stderr


def test_missing_trusted_scope_is_refused(tmp_path):
    r = _repo(tmp_path)
    p = _refusal_step(
        r,
        _patch(r, lambda repo: (repo / "app.py").write_text("x = 2\n")),
        tmp_path,
        {"SCOPE_JSON": "", "SCOPE_SHA256": ""},
    )
    assert p.returncode != 0 and "trusted scope required" in p.stderr


def test_admitted_minimax_runs_without_trying_google(tmp_path):
    p, out = _agent_step(
        tmp_path,
        "gemini",
        'echo "$@" > "$HOME/args"\n' + FAKE["pi"],
        {"ADMITTED_PROVIDER": "minimax", "GEMINI_API_KEY": ""},
    )
    assert p.returncode == 0, p.stdout + p.stderr
    assert "--provider minimax" in (tmp_path / "home" / "args").read_text()
    assert (out / "patch").exists()


def test_refused_fallback_does_not_run_second_model(tmp_path):
    p, out = _agent_step(
        tmp_path,
        "gemini",
        FAKE["pi"] + "exit 1\n",
        {"LEGION_FAILOVER": "1", "ADMITTED_FALLBACK": "0"},
    )
    assert p.returncode != 0 and "fallback=unavailable" in p.stdout
    assert not (out / "google.failed.stdout").exists()


def test_unadmitted_provider_never_invokes_worker(tmp_path):
    overrides = {"ADMITTED_PROVIDER": ""}
    p, out = _agent_step(tmp_path, "gemini", FAKE["pi"], overrides)
    assert p.returncode == 2 and "provider not admitted" in p.stdout
    assert not (out / "transcript.jsonl").exists()


def test_worker_normalizes_python_before_sealing(tmp_path):
    body = FAKE["pi"] + 'printf "x=  2\\n" > app.py\n'
    p, out = _agent_step(tmp_path, "pi", body)
    assert p.returncode == 0, p.stdout + p.stderr
    patch = (out / "patch").read_text()
    assert "+x = 2\n" in patch
    assert "+x=  2\n" not in patch


def test_worker_installs_the_pinned_formatter():
    step = _step("agent", "Install the harness")
    assert "ruff==0.15.18" in step["run"]
    assert "format.stdout" in _step("agent", "Encrypt what leaves")["run"]


def test_automatic_missions_use_discovery_and_only_the_selected_secret():
    admit = _step("admit", "Admit exact scope")
    run = _step("agent", "Run the agent")
    assert "'claude-code' || 'auto'" in admit["env"]["HARNESS"]
    assert "'claude-code' || 'auto'" in run["env"]["HARNESS"]
    assert "--launch-admitted" in run["run"]
    assert (
        "secrets[needs.admit.outputs.key_secret]" in run["env"]["LEGION_SELECTED_KEY"]
    )
    assert "ZAI_API_KEY" not in run["env"]
    assert "DEEPSEEK_API_KEY" not in run["env"]
    assert "GROQ_API_KEY" not in run["env"]
    assert "OPENROUTER_API_KEY" not in run["env"]
    assert "LEGION_PAID_PROVIDERS" in admit["env"]
    assert "LEGION_DISABLED_PROVIDERS" in admit["env"]
    assert "firewall" in JOBS["submit-lane"]["needs"]


def test_submit_lane_bootstraps_exact_hook_python_and_falsifies_missing_pytest():
    """Run 45003840186: git push failed after agent success with /usr/bin/python3 missing pytest.

    The executing python3 and the installer must be the same setup-python interpreter;
    readiness must run before a CLAIM is created, not for the first time in pre-push.
    """
    steps = _steps("submit-lane")
    setup = next(
        i
        for i, step in enumerate(steps)
        if step.get("uses", "").startswith("actions/setup-python@")
    )
    install = next(
        i
        for i, step in enumerate(steps)
        if step.get("name", "").startswith("Install and execute the exact estate")
    )
    claim = next(
        i
        for i, step in enumerate(steps)
        if step.get("name", "").startswith("Claim the work")
    )
    commit = next(
        i
        for i, step in enumerate(steps)
        if step.get("name", "").startswith("Commit through the estate")
    )
    assert setup < install < claim < commit
    assert steps[setup]["with"]["python-version"] == "3.12"
    cmd = steps[install]["run"]
    assert "python3 -m pip install" in cmd
    assert "pytest==8.4.2" in cmd
    assert "python3 -m pytest --version" in cmd
    assert "bin/idp-production-readiness" in cmd
    assert "sudo apt-get install -y -qq shellcheck" in cmd


def test_issue_mission_preserves_scope_at_first_body_line():
    """GitHub issue transport must not hide Scope: behind its title (#8283)."""
    expected = r"""format('{0}{1}{2}', github.event.issue.title, fromJSON('"\n"'), github.event.issue.body)"""
    issue_task_steps = [
        step["env"]["TASK"]
        for job in JOBS
        for step in _steps(job)
        if "TASK" in step.get("env", {})
        and "github.event.issue.body" in step["env"]["TASK"]
    ]
    assert len(issue_task_steps) == 4
    assert all(expected in expr for expr in issue_task_steps)
    assert all("format('{0} -- {1}'" not in expr for expr in issue_task_steps)
    # Replay the transport's separator through the real admission parser.
    import importlib.machinery
    import importlib.util

    loader = importlib.machinery.SourceFileLoader(
        "legion_admit_scope_transport", str(ROOT / "bin/legion-admit")
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    body = "Scope: app.py, lib.rs"
    with pytest.raises(ValueError, match="SCOPE_UNDECLARED"):
        module.declared_scope("Issue title -- " + body)
    assert module.declared_scope("Issue title\n" + body) == ["app.py", "lib.rs"]
    with pytest.raises(ValueError, match="SCOPE_AMBIGUOUS"):
        module.declared_scope("Issue title\n" + body + "\nScope: other.py")


def test_pi_admitted_alternative_uses_generic_route_launcher():
    """The pinned harness cannot discard a fitness-admitted alternative."""
    source = _step("agent", "Run the agent")["run"]
    gate = source[source.index('case "$HARNESS:$ADMITTED_PROVIDER" in'):]
    gate = gate[:gate.index("esac") + len("esac")]
    env = {
        "HARNESS": "pi",
        "ADMITTED_PROVIDER": "zai",
        "ADMITTED_KEY_ENV": "ZAI_API_KEY",
        "LEGION_SELECTED_KEY": "fixture-only",
    }
    for provider in ("zai", "minimax"):
        result = subprocess.run(
            ["bash", "-c", gate + '\nprintf "%s" "$HARNESS"'],
            env=dict(env, ADMITTED_PROVIDER=provider),
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0 and result.stdout == "auto"
    for missing in ("ADMITTED_KEY_ENV", "LEGION_SELECTED_KEY"):
        result = subprocess.run(
            ["bash", "-c", gate],
            env=dict(env, **{missing: ""}),
            capture_output=True,
            text=True,
        )
        assert result.returncode == 2
    result = subprocess.run(
        ["bash", "-c", gate + '\nprintf "%s" "$HARNESS"'],
        env=dict(
            env, ADMITTED_PROVIDER="minimax", ADMITTED_KEY_ENV="", LEGION_SELECTED_KEY=""
        ),
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0 and result.stdout == "pi"


def test_named_provider_uses_existing_admission_and_only_manual_input():
    workflow = yaml.safe_load(WORKFLOW.read_text())
    inputs = workflow[True]["workflow_dispatch"]["inputs"]
    assert inputs["provider"]["default"] == ""
    step = _step("admit", "Admit exact scope and provider capacity")
    assert "inputs.provider" in step["env"]["LEGION_PROVIDER"]
    assert "workflow_dispatch" in step["env"]["LEGION_PROVIDER"]
    assert "named provider requires harness=auto" in step["run"]
    assert "named model requires an explicit provider" in step["run"]
    assert '--require-ship-contract --out "$out" --fitness-dir "$fitness"' in step["run"]
    assert "python3 bin/legion-admit --launch-admitted" in _step("agent", "Run the agent")["run"]


def test_certification_precedes_fitness_and_write_credentials():
    names = [s.get("name", "") for s in _steps("admit")]
    assert names.index("Plan certified delivery before inference") < names.index(
        "Measure lane fitness before admission"
    )
    names = [s.get("name", "") for s in _steps("submit-lane")]
    assert names.index(
        "Require the admission-time certification plan before write credentials"
    ) < names.index("Decode the App key")


def test_sandbox_plan_refuses_untrusted_code_scope():
    node = shutil.which("node")
    assert node, "Node is required for the certification validator"
    script = """import {sandboxPlan,validateCertification} from './bin/pre-pr-certification.mjs';
const s={base:'a'.repeat(40),policy_sha256:'b'.repeat(64),paths:['catalog/capability-retirements.json','catalog/estate-capability-registry.json']};
const p=sandboxPlan(s,'c'.repeat(64),'auto','9140','123');
validateCertification([{sha:s.base,message:'Agent: auto\\nClaim: #9140\\nCertification-Plan: '+JSON.stringify(p)}],p.proof_command,()=>true);
for(const paths of [['bin/evil'],[s.paths[0],'docs/scheduling/CLOCKS.md'],[s.paths[0],s.paths[0]]]) {
  let refused=false;
  try{sandboxPlan({...s,paths},'c'.repeat(64),'auto','9140','123')}catch{refused=true}
  if(!refused)throw Error('unsafe scope accepted');
}
console.log(JSON.stringify(p));"""
    result = subprocess.run(
        [node, "--input-type=module", "-e", script],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    plan = json.loads(result.stdout)
    assert plan["claim"] == "#9140"
    assert plan["proof_command"].endswith("bin/registry-gate")
