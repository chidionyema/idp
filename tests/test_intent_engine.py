"""Exercise the CLI contract with isolated intents and a disposable home."""

import os
import subprocess
import sys
from pathlib import Path

EXE = Path(__file__).resolve().parents[1] / "platform/estate/bin/estate-execute"


def run_intent(tmp_path, command, *args):
    wt = tmp_path / "worktree"
    intents = wt / "platform/estate/intents"
    intents.mkdir(parents=True)
    (intents / "test.yaml").write_text(
        'name: test\nargs:\n  msg: {type: string, default: ""}\nsteps:\n  - cmd: '
        + repr(command)
        + "\n"
    )
    home = tmp_path / "home"
    home.mkdir()
    env = dict(os.environ, HOME=str(home))
    return subprocess.run(
        [sys.executable, str(EXE), "--from", str(wt), "test", *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
    )


def test_nonzero_exit_produces_error_text(tmp_path):
    r = run_intent(tmp_path, "echo actual-error >&2; exit 7")
    assert r.returncode == 1
    assert "actual-error" in r.stderr
    assert "exit 7" in r.stderr
    assert "status=halted" in r.stderr


def test_interpolation_handles_spaces(tmp_path):
    r = run_intent(tmp_path, 'printf "%s" {{msg}}', "msg=path with spaces")
    assert r.returncode == 0, r.stderr
    assert r.stdout == "path with spaces\n"


def test_empty_stdout_zero_exit_preserves_output_and_reports_status(tmp_path):
    r = run_intent(tmp_path, "true")
    assert r.returncode == 0, r.stderr
    assert (
        r.stdout == ""
    )  # Machine-readable command output must not gain invented text.
    assert "status=ok" in r.stderr


def test_args_resolve_from_key_value(tmp_path):
    r = run_intent(tmp_path, 'printf "%s" {{msg}}', "msg=literal $(echo injected)")
    assert r.returncode == 0, r.stderr
    assert r.stdout == "literal $(echo injected)\n"
