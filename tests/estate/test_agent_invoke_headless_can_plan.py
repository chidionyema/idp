"""With the session door down, agent-invoke.sh starts no local agent (no second lane).

Until 2026-12-05 the launcher fell back to a `claude -p` process on the machine's own
subscription when `sb start` could not reach Temporal. The estate's work plane is the session
door; a local process outside it records nothing in the ledger, so the launcher now answers
`invoked: false` (exit 3) and the incident stays raised.
"""

import json
import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
LAUNCHER = ROOT / "platform/estate/libexec/agent-invoke.sh"


def launch_with_the_door_down() -> tuple[subprocess.CompletedProcess, Path]:
    with TemporaryDirectory() as d:
        root = Path(d)
        home = root / "home"
        home.mkdir()
        marker = root / "local-agent-ran"
        mock = root / "mock-agent"
        mock.write_text(f"#!/bin/sh\ntouch {marker}\n")
        mock.chmod(0o755)
        payload = {"task": "proof", "repo": str(root), "runner": "claude", "budget": 20}
        result = subprocess.run(  # noqa: S603 -- fixed argv
            ["bash", str(LAUNCHER), "--json", json.dumps(payload)],  # noqa: S607
            env=dict(
                os.environ,
                HOME=str(home),
                ESTATE_CLAUDE=str(mock),
                CRITICAL_WATCH_TEMPORAL="127.0.0.1:0",
                PATH=f"{root}:{os.environ['PATH']}",
            ),
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        return result, marker if marker.exists() else root / "absent"


def test_the_door_down_answers_not_invoked_with_exit_three():
    result, _ = launch_with_the_door_down()
    assert result.returncode == 3, result.stderr
    answer = json.loads(result.stdout)
    assert answer["invoked"] is False
    assert answer["invoked_via"] == "none"


def test_no_local_agent_process_is_started():
    _, marker = launch_with_the_door_down()
    assert marker.name == "absent", "a local agent ran with the session door down"


def test_the_launcher_names_no_local_agent_lane():
    source = LAUNCHER.read_text()
    assert "--permission-mode" not in source
    assert "local-claude" not in source


if __name__ == "__main__":
    if "--optimus" not in sys.argv:
        sys.exit(
            "usage: python3 tests/estate/test_agent_invoke_headless_can_plan.py --optimus"
        )
    _result, _marker = launch_with_the_door_down()
    # 0 denials when no local headless agent exists to be denied; 2 (both measured denials
    # unproven) when one still starts or the launcher does not answer in the contract's shape.
    _answered = _result.returncode == 3 and '"invoked": false' in _result.stdout
    _clean = _answered and _marker.name == "absent"
    print(f"optimus.dispatch.headless_plan_denials={0 if _clean else 2}")
