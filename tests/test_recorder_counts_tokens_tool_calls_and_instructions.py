"""idp#7771: every transcript yields tokens, tool calls and founder instructions.

Measured 2026-11-30: the recorder summed only Pi's `totalTokens`, so a Claude transcript -- whose
usage block carries input/output/cache fields and no total -- reached the board as 0 tokens, and
no tool call or human instruction was counted from any transcript.
"""

import json
import os
import sqlite3
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RECORDER = ROOT / "bin" / "estate-session-recorder"


def _write(path: Path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n")


def _record(tmp_path, home):
    db = tmp_path / "estate.db"
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "ESTATE_DB": str(db)}
    r = subprocess.run(
        ["python3", str(RECORDER), "--sources", "pi,claude-code"],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert r.returncode == 0, r.stdout + r.stderr
    con = sqlite3.connect(db)
    return {
        row[0]: (row[1], json.loads(row[2]))
        for row in con.execute("SELECT id, provider, metadata_json FROM sessions")
    }


def test_claude_and_pi_transcripts_yield_tokens_tool_calls_and_instructions(tmp_path):
    home = tmp_path / "home"
    ts = "2026-11-30T09:00:00Z"
    _write(
        home / ".claude" / "projects" / "-home-x-idp" / "aaaa1111.jsonl",
        [
            {
                "type": "user",
                "timestamp": ts,
                "message": {"role": "user", "content": "audit the estate"},
            },
            {
                "type": "assistant",
                "timestamp": ts,
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-5-5",
                    "content": [
                        {"type": "text", "text": "on it"},
                        {"type": "tool_use", "name": "Bash"},
                    ],
                    "usage": {
                        "input_tokens": 100,
                        "output_tokens": 20,
                        "cache_creation_input_tokens": 300,
                        "cache_read_input_tokens": 4000,
                    },
                },
            },
            {
                "type": "user",
                "timestamp": ts,
                "message": {
                    "role": "user",
                    "content": [{"type": "tool_result", "content": "ok"}],
                },
            },
            {
                "type": "user",
                "timestamp": ts,
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "do the work"}],
                },
            },
        ],
    )
    _write(
        home / ".pi" / "agent" / "sessions" / "-home-x-idp" / "2026_bbbb2222.jsonl",
        [
            {
                "timestamp": ts,
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "fix it"}],
                },
            },
            {
                "timestamp": ts,
                "message": {
                    "role": "assistant",
                    "model": "minimax-m2",
                    "content": [
                        {"type": "toolCall", "name": "bash"},
                        {"type": "toolCall", "name": "read"},
                    ],
                    "usage": {"totalTokens": 900},
                },
            },
        ],
    )
    rows = _record(tmp_path, home)
    claude = rows["aaaa1111"][1]
    assert claude["total_tokens"] == 4420, claude
    assert claude["tool_calls"] == 1 and claude["instructions"] == 2, claude
    pi = rows["bbbb2222"][1]
    assert (
        pi["total_tokens"] == 900 and pi["tool_calls"] == 2 and pi["instructions"] == 1
    ), pi
