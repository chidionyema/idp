"""bin/meridian-flow is the door that makes the engine's decision reachable and logged.

The wrapper is tested against a stub cargo so the test needs no build: it proves the door refuses an
empty task, passes a decision line through, appends it to the durable log, and refuses an engine
that prints nothing. The engine's own decisions are proved by tests/test_meridian_estate_engine.py.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
DOOR = ROOT / "platform" / "estate" / "libexec" / "meridian-flow.py"
INTENT = ROOT / "platform" / "estate" / "intents" / "flow-decide.yaml"


def _run(tmp: Path, stub_body: str, *args: str) -> subprocess.CompletedProcess:
    stub = tmp / "cargo"
    stub.write_text("#!/bin/sh\n" + stub_body)
    stub.chmod(0o755)
    env = {**os.environ, "HOME": str(tmp), "CARGO": str(stub)}
    return subprocess.run(
        [sys.executable, str(DOOR), *args],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_empty_task_is_refused(tmp_path: Path) -> None:
    done = _run(tmp_path, "exit 0\n")
    assert done.returncode == 2
    assert json.loads(done.stdout)["event"] == "meridian.flow.refused"


def test_decision_is_printed_and_appended_to_the_log(tmp_path: Path) -> None:
    line = '{"event":"meridian.flow.decision","decision":"IMPLEMENT_NEW","capability":null}'
    done = _run(tmp_path, f"echo '{line}'\n", "something", "new")
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout)["decision"] == "IMPLEMENT_NEW"
    logged = (tmp_path / ".estate/results/flow-decide.jsonl").read_text().splitlines()
    assert len(logged) == 1 and json.loads(logged[0])["at"] > 0


def test_silent_engine_is_refused_not_passed(tmp_path: Path) -> None:
    done = _run(tmp_path, "exit 0\n", "agent invoke")
    assert done.returncode == 2
    assert "meridian.flow.refused" in done.stdout


def test_engine_crash_is_refused(tmp_path: Path) -> None:
    done = _run(tmp_path, "echo boom >&2; exit 101\n", "agent invoke")
    assert done.returncode == 2 and "101" in done.stdout


def test_intent_is_read_only_and_names_the_door() -> None:
    intent = yaml.safe_load(INTENT.read_text())
    assert intent["class"] == "read"
    assert "libexec/meridian-flow.py" in intent["steps"][0]["cmd"]
