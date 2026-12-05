"""friction.ci_poll_calls_24h: inference spent waiting on CI is counted, with the gate's own pattern (idp#9279).

The gate (platform/estate/hooks/mitp-gate) refuses a poll where it is installed; this measure counts
polls in every recorded session, installed or not, so the control loop is closed by a number: 0 is
the only passing reading. Driven with synthetic transcripts in the harness's own JSONL shape.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MEASURE = ROOT / "bin" / "estate-friction-measure"
NOW = "2026-12-04T15:00:00Z"

# Commands this session actually ran on 2026-12-04, verbatim in shape.
POLLS = [
    "cd /home/claude/idp; sleep 97; timeout 15 gh api repos/o/r/pulls/9265 -q '.merged'",
    "sleep 95; timeout 20 gh api repos/o/r/commits/abc/check-runs?per_page=100 -q .total_count",
    "cd /x; sleep 90; timeout 20 gh api repos/o/r/actions/runs/1/jobs -q '.jobs[]'",
    "gh pr checks 9 --watch",
    "while true; do gh run list -L 1; sleep 30; done",
    "sleep 60 && gh run view 123 --json status",
]
NOT_POLLS = [
    "timeout 40 gh api repos/o/r/actions/jobs/1/logs | rg FAIL",  # one read: diagnosis
    "gh pr checks 9",
    "sleep 2; echo ok",
    "git push origin HEAD:refs/heads/submit/x",
    "python3 -m pytest -q tests/test_x.py",  # refused by the gate as heavy, but not a poll
]


def transcript(tmp_path: Path, commands: list[str]) -> Path:
    root = tmp_path / "projects" / "p"
    root.mkdir(parents=True)
    lines = []
    for i, cmd in enumerate(commands):
        lines.append(
            json.dumps(
                {
                    "timestamp": f"2026-12-04T14:{i % 60:02d}:00Z",
                    "message": {
                        "content": [
                            {
                                "type": "tool_use",
                                "id": f"u{i}",
                                "name": "Bash",
                                "input": {"command": cmd},
                            }
                        ]
                    },
                }
            )
        )
    # a resumed session re-appends a call: counted once
    lines.append(lines[0])
    (root / "s.jsonl").write_text("\n".join(lines) + "\n")
    return tmp_path / "projects"


def measure(root: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            sys.executable,
            str(MEASURE),
            "--metric",
            "ci_poll_calls_24h",
            "--root",
            str(root),
            "--now",
            NOW,
        ],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def test_every_poll_is_counted_once_and_nothing_else(tmp_path):
    cmds = POLLS + NOT_POLLS * 3  # 6 polls among 21 calls
    r = measure(transcript(tmp_path, cmds))
    assert r.returncode == 0, r.stderr
    assert r.stdout == "optimus.friction.ci_poll_calls_24h=6\n"


def test_a_quiet_window_is_blind_never_zero(tmp_path):
    r = measure(transcript(tmp_path, NOT_POLLS))
    assert r.returncode == 2 and r.stdout == ""
    assert "BLIND" in r.stderr


def test_the_count_uses_the_gates_own_pattern():
    text = MEASURE.read_text()
    assert "mod.POLL_RE" in text and "platform/estate/hooks/mitp-gate" in text
    gate = (ROOT / "platform" / "estate" / "hooks" / "mitp-gate").read_text()
    assert 'FORBIDDEN_LOOP_RE = re.compile(\n    r"(" + POLL_PATTERN' in gate
