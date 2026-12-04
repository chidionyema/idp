"""A founder approval survives a refresh that merges main in (idp#9221).

The node tests in platform/founder-passkey/freeze-check.test.mjs build a real git history; this runs
them where the repository's tests run.
"""

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_the_freeze_check_node_tests_pass():
    done = subprocess.run(
        ["node", "--test", "platform/founder-passkey/freeze-check.test.mjs"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=90,
    )
    assert done.returncode == 0, done.stdout[-1500:] + done.stderr[-500:]
    assert "F6b a refresh that merges main in" in done.stdout


# --- the verdict that knows a seal is needed asks for it (idp#9260) ---------------------------
# freeze-check.mjs wrote seal_needed=1 and no workflow read it, so a head that changed a control
# primitive waited for an agent or the founder to notice. The founder's rule: everything that needs
# him reaches him on Telegram automatically, as one tap.


def _freeze_job() -> dict:
    import yaml

    flow = yaml.safe_load(
        (
            Path(__file__).resolve().parents[1]
            / ".github/workflows/deterministic-zero-agent-cicd.yml"
        ).read_text()
    )
    return flow["jobs"]["control-primitive-freeze"]


def test_the_freeze_asks_the_founder_for_the_seal_it_needs():
    job = _freeze_job()
    ids = [s.get("id") for s in job["steps"]]
    ask = job["steps"][ids.index("freeze") + 1]
    assert "steps.freeze.outputs.seal_needed == '1'" in ask["if"]
    assert "failure()" in ask["if"] and "pull_request" in ask["if"]
    assert "founder-faceid.yml/dispatches" in ask["run"]
    assert "inputs[action]=seal" in ask["run"] and "inputs[prs]=$PR" in ask["run"]
    assert ask["env"]["PR"] == "${{ github.event.pull_request.number }}"
    assert job["permissions"]["actions"] == "write", (
        "dispatching the button needs actions: write"
    )


def test_the_check_still_writes_the_signal_the_ask_reads():
    src = (
        Path(__file__).resolve().parents[1]
        / "platform/founder-passkey/freeze-check.mjs"
    ).read_text()
    assert 'appendFileSync(env.GITHUB_OUTPUT, "seal_needed=1\\n")' in src
