"""A session starts knowing what the Greenlane learned, with no agent having to remember it.

Founder, 2026-11-30: "i dont want anything risked in agents to forget". greenlane/lessons.py writes
refs/greenlane/lessons after each landing; bin/estate-brief, which every runtime's session start
runs, must put those rows in front of the next session. Without this the ref is written and never
read, which is the same loss as not recording.
"""

from __future__ import annotations

import json
import os
import site
import subprocess
import sys
from importlib.machinery import SourceFileLoader
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BRIEF = ROOT / "bin" / "estate-brief"
sys.path.insert(0, str(ROOT / "platform" / "estate" / "memory"))


def _row(lane: str, at: str, msg: str) -> dict:
    return {
        "schema": "estate-lesson.v1",
        "lane": lane,
        "claim": "o/r#7",
        "landed_at": at,
        "red_sha": "a" * 40,
        "fixed_by": "b" * 40,
        "fix_paths": ["src/x.py"],
        "failed": [{"check": "lane-tests", "message": msg, "url": "u"}],
    }


def _module():
    return SourceFileLoader("estate_brief_under_test", str(BRIEF)).load_module()


def test_newest_first_bad_lines_cost_only_themselves() -> None:
    text = "\n".join(
        [
            json.dumps(_row("lane/old", "2026-11-01T00:00:00Z", "old failure")),
            "{not json",
            json.dumps({"schema": "something-else", "lane": "x"}),
            json.dumps(_row("lane/new", "2026-11-30T00:00:00Z", "new failure")),
        ]
    )
    mod = _module()
    rows = mod.machine_lessons(5, fetch=lambda _t: text)
    assert [r["lane"] for r in rows] == ["lane/new", "lane/old"]
    assert mod.machine_lessons(1, fetch=lambda _t: text)[0]["lane"] == "lane/new"


def test_unreachable_ref_is_named_on_stderr_never_a_silent_zero(capsys) -> None:
    def boom(_t):
        raise OSError("gh: no route")

    assert _module().machine_lessons(5, fetch=boom) == []
    assert "no machine lessons (OSError: gh: no route)" in capsys.readouterr().err


def test_the_real_brief_prints_the_lesson(tmp_path: Path) -> None:
    f = tmp_path / "lessons.jsonl"
    f.write_text(
        json.dumps(
            _row("lane/demo", "2026-11-30T00:00:00Z", "test_x -- AssertionError")
        )
        + "\n"
    )
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("MCP_GATEWAY", "CLAUDE_CONFIG"))
    }
    env.update(
        HOME=str(tmp_path),
        PYTHONUSERBASE=site.getuserbase(),
        ESTATE_LESSONS_FILE=str(f),
    )
    proc = subprocess.run(
        [sys.executable, str(BRIEF), "--timeout", "1"],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        stdin=subprocess.DEVNULL,
    )
    assert proc.returncode == 0, proc.stderr
    assert "Lessons the Greenlane recorded" in proc.stdout
    assert "lane/demo" in proc.stdout and "test_x -- AssertionError" in proc.stdout
    assert "fixed by bbbbbbbb in src/x.py" in proc.stdout
