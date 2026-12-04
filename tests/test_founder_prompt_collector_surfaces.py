"""REQ-041 (idp#8086): the one transcript store reads every local harness surface.

Measured 2026-11-30: the collector globbed ~/.claude/projects (1 transcript) while Claude Code
wrote 2,057 transcripts under $CLAUDE_CONFIG_DIR=~/.estate/harness/cc, and it had no reader for
Cline, Gemini CLI or Kimi CLI, and it globbed OpenCode JSONL files that do not exist while
OpenCode keeps 523 founder prompts in one SQLite file. Each fixture below is the real on-disk shape of that surface.
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
COLLECTOR = Path(
    os.environ.get(
        "FOUNDER_PROMPT_COLLECTOR",
        REPO / "platform/estate/bin/founder-prompt-collector",
    )
)
SURFACES = ("claude", "cline", "gemini", "kimi", "opencode")


def _write_jsonl(path: Path, rows: list) -> None:
    """A str row is written raw, so a fixture can carry a malformed line."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "".join(
            (row if isinstance(row, str) else json.dumps(row)) + "\n" for row in rows
        )
    )


def _surfaces(home: Path) -> Path:
    cc = home / ".estate/harness/cc"
    _write_jsonl(
        cc / "projects/-Users-founder/11111111-cc.jsonl",
        [
            {
                "type": "user",
                "sessionId": "cc-session",
                "timestamp": "2026-11-30T01:00:00Z",
                "message": {
                    "role": "user",
                    "content": "claude prompt: mine every surface",
                },
            },
            {
                "type": "user",
                "isMeta": True,
                "sessionId": "cc-session",
                "timestamp": "2026-11-30T01:00:01Z",
                "message": {"role": "user", "content": "Caveat: machine-generated"},
            },
            "not json at all",
        ],
    )
    cline = (
        home
        / ".cline/data/sessions/1795500590584_abcde/1795500590584_abcde.messages.json"
    )
    cline.parent.mkdir(parents=True, exist_ok=True)
    cline.write_text(
        json.dumps(
            {
                "sessionId": "1795500590584_abcde",
                "updated_at": "2026-11-26T00:00:00Z",
                "messages": [
                    {
                        "id": "u1",
                        "role": "user",
                        "content": [
                            {
                                "type": "text",
                                "text": '<user_input mode="act">cline prompt</user_input>',
                            }
                        ],
                    },
                    {
                        "id": "a1",
                        "role": "assistant",
                        "content": [{"type": "text", "text": "ok"}],
                    },
                    {
                        "id": "u2",
                        "role": "user",
                        "content": [
                            {"type": "tool_result", "tool_use_id": "x", "content": "ls"}
                        ],
                    },
                ],
            }
        )
    )
    _write_jsonl(
        home / ".gemini/tmp/proj/chats/session-2026-11-08T07-54-c5.jsonl",
        [
            {
                "sessionId": "gem-session",
                "startTime": "2026-11-08T07:54:20Z",
                "kind": "main",
            },
            {
                "id": "g1",
                "timestamp": "2026-11-08T07:54:21Z",
                "type": "user",
                "content": [
                    {
                        "text": "<session_context>\nGemini CLI\n</session_context>\ngemini prompt"
                    }
                ],
            },
            {
                "id": "g2",
                "timestamp": "2026-11-08T07:54:22Z",
                "type": "gemini",
                "content": "ok",
            },
        ],
    )
    _write_jsonl(
        home / ".kimi/sessions/cf80/8f9be409/wire.jsonl",
        [
            {"type": "metadata", "protocol_version": "1.3"},
            {
                "timestamp": 1771107091.821603,
                "message": {
                    "type": "TurnBegin",
                    "payload": {
                        "user_input": [{"type": "text", "text": "kimi prompt"}]
                    },
                },
            },
        ],
    )
    db = home / ".local/share/opencode/opencode.db"
    db.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(db)
    connection.executescript(
        "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER,"
        " data TEXT);"
        "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT,"
        " time_created INTEGER, data TEXT);"
    )
    connection.executemany(
        "INSERT INTO message VALUES (?, ?, ?, ?)",
        [
            ("m1", "ses_oc", 1795500000000, json.dumps({"role": "user"})),
            ("m2", "ses_oc", 1795500001000, json.dumps({"role": "assistant"})),
            ("m3", "ses_oc", 1795500002000, json.dumps({"role": "user"})),
        ],
    )
    connection.executemany(
        "INSERT INTO part VALUES (?, ?, ?, ?, ?)",
        [
            (
                "p1",
                "m1",
                "ses_oc",
                0,
                json.dumps({"type": "text", "text": "opencode prompt"}),
            ),
            (
                "p2",
                "m2",
                "ses_oc",
                0,
                json.dumps({"type": "text", "text": "assistant"}),
            ),
            (
                "p3",
                "m3",
                "ses_oc",
                0,
                json.dumps({"type": "text", "synthetic": True, "text": "Continue"}),
            ),
            ("p4", "m3", "ses_oc", 0, "{not json"),
        ],
    )
    connection.commit()
    connection.close()
    return cc


def _run(home: Path, cc: Path, command: str) -> dict:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "CLAUDE_CONFIG_DIR": str(cc),
        "IDP_ROOT": str(REPO),
        "ESTATE_FOUNDER_PROMPT_LEDGER": str(home / "ledger.jsonl"),
        "ESTATE_FOUNDER_PROMPT_CACHE": str(home / "cache.json"),
    }
    done = subprocess.run(  # noqa: S603 - fixed interpreter and a repo-owned script
        [sys.executable, str(COLLECTOR), command],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )
    return json.loads(done.stdout)


def _ledger(home: Path) -> list[dict]:
    return [
        json.loads(line) for line in (home / "ledger.jsonl").read_text().splitlines()
    ]


def test_every_surface_lands_one_prompt_in_the_one_store(tmp_path: Path) -> None:
    cc = _surfaces(tmp_path)
    _run(tmp_path, cc, "collect")
    rows = _ledger(tmp_path)
    by_source = {row["source"]: row for row in rows}
    assert sorted(by_source) == list(SURFACES), rows
    assert len(rows) == 5, (
        "isMeta, assistant, tool_result and synthetic records are not founder prompts"
    )
    assert by_source["claude"]["text"] == "claude prompt: mine every surface"
    assert by_source["cline"]["text"] == "cline prompt"
    assert by_source["cline"]["occurred_at"].startswith("2026-11-24")
    assert by_source["gemini"]["text"] == "gemini prompt"
    assert by_source["kimi"]["text"] == "kimi prompt"
    assert by_source["kimi"]["session"] == "8f9be409"
    assert by_source["opencode"]["text"] == "opencode prompt"
    assert by_source["opencode"]["session"] == "ses_oc"
    assert by_source["opencode"]["occurred_at"].startswith("2026-11-24")
    assert all(len(row["raw_sha256"]) == 64 for row in rows)


def test_a_second_collect_adds_nothing(tmp_path: Path) -> None:
    cc = _surfaces(tmp_path)
    _run(tmp_path, cc, "collect")
    again = _run(tmp_path, cc, "collect")
    assert again["added"] == 0
    assert len(_ledger(tmp_path)) == 5


def test_coverage_names_every_source_and_its_malformed_record(tmp_path: Path) -> None:
    cc = _surfaces(tmp_path)
    report = _run(tmp_path, cc, "coverage")
    sources = report["sources"]
    for name in SURFACES:
        assert sources[name]["files_declared"] == 1, (name, sources[name])
        assert sources[name]["files_unknown"] == 0, (name, sources[name])
        assert sources[name]["ledger_rows"] == 1, (name, sources[name])
    for name in ("claude", "opencode"):
        assert sources[name]["parse_failures"], (
            name,
            "the non-JSON record must be named, not dropped silently",
        )


def harness_homes_unread() -> int:
    """Of the five harness homes in the fixture, how many land no row in the one store."""
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        try:
            _run(home, _surfaces(home), "collect")
        except subprocess.CalledProcessError:
            return len(SURFACES)  # a collector that cannot start reads no home at all
        ledger = home / "ledger.jsonl"
        seen = {row["source"] for row in _ledger(home)} if ledger.exists() else set()
        return sum(1 for name in SURFACES if name not in seen)


if __name__ == "__main__":
    if "--optimus" in sys.argv:
        print(f"optimus.founder_prompts.harness_homes_unread={harness_homes_unread()}")
        raise SystemExit(0)
    raise SystemExit("run under the test runner, or with --optimus")
