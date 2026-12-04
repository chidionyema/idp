"""The client that hands the founder's Telegram replies to the agent that asked (idp#8914).

Runs the real script as a subprocess against a local fake edge, HOME in a temp dir, and a fake
`claude` on PATH, so no network, no credential and no real session is touched.
"""

from __future__ import annotations

import hashlib
import hmac
import http.server
import json
import os
import stat
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "bin" / "estate-founder-replies"
TOKEN = "123456:TEST-token-never-printed"  # noqa: S105 - a fixture token
SID = "9f1c2d3e-1111-2222-3333-444455556666"


class FakeEdge:
    def __init__(self, replies, status=200):
        self.replies, self.status, self.seen = replies, status, []
        owner = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):  # noqa: N802
                if (
                    self.path == "/health"
                ):  # the readiness probe: the reply door is wired
                    body = json.dumps({"ok": True, "replies": True}).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                owner.seen.append((self.path, self.headers.get("authorization")))
                after = int(self.path.split("after=")[1])
                body = json.dumps(
                    {
                        "ok": True,
                        "replies": [r for r in owner.replies if r["seq"] > after],
                    }
                ).encode()
                self.send_response(owner.status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def home(tmp: Path, with_session: bool) -> Path:
    env_file = tmp / ".config/estate/estate.env"
    env_file.parent.mkdir(parents=True)
    env_file.write_text(f"TELEGRAM_BOT_TOKEN={TOKEN}\n")
    if with_session:
        d = tmp / ".estate/harness/cc/projects/-proj"
        d.mkdir(parents=True)
        (d / f"{SID}.jsonl").write_text("{}\n")
    fake = tmp / "bin/claude"
    fake.parent.mkdir()
    fake.write_text(f'#!/bin/sh\necho "$@" >> "{tmp}/claude-calls"\n')
    fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
    return tmp


def run(tmp: Path, url: str, *args: str):
    env = {
        **os.environ,
        "HOME": str(tmp),
        "FOUNDER_REPLIES_URL": url,
        "PATH": f"{tmp}/bin:{os.environ['PATH']}",
    }
    proc = subprocess.run(  # noqa: S603
        [sys.executable, str(SCRIPT), *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert TOKEN not in proc.stdout + proc.stderr, "the bot token was printed"
    return proc


def calls(tmp: Path) -> list[str]:
    p = tmp / "claude-calls"
    for _ in range(50):
        if p.exists():
            break
        import time

        time.sleep(0.1)
    return p.read_text().splitlines() if p.exists() else []


def test_a_reply_for_a_local_session_resumes_it_and_advances_the_cursor(tmp_path):
    h = home(tmp_path, with_session=True)
    edge = FakeEdge([{"seq": 4, "ref": f"claude:{SID}:t7", "text": "yes, approve"}])
    try:
        proc = run(h, edge.url)
    finally:
        edge.close()
    assert proc.returncode == 0, proc.stderr
    want = hmac.new(
        TOKEN.encode(), b"estate-notify-reply:read:v1", hashlib.sha256
    ).hexdigest()
    assert edge.seen == [("/replies?after=0", f"Bearer {want}")]
    assert calls(h) == [
        f"--resume {SID} -p The founder replied on Telegram: yes, approve"
    ]
    assert (h / ".estate/founder-replies/cursor").read_text() == "4"
    row = json.loads((h / ".estate/founder-replies/inbox.jsonl").read_text())
    assert row["session"] == SID and row["text"] == "yes, approve"


def test_a_second_pass_does_not_resume_it_again(tmp_path):
    h = home(tmp_path, with_session=True)
    edge = FakeEdge([{"seq": 4, "ref": SID, "text": "once"}])
    try:
        run(h, edge.url)
        run(h, edge.url)
    finally:
        edge.close()
    assert edge.seen[1][0] == "/replies?after=4"
    assert len(calls(h)) == 1


def test_a_ref_with_no_local_session_is_kept_not_dropped_and_nothing_is_launched(
    tmp_path,
):
    h = home(tmp_path, with_session=False)
    edge = FakeEdge(
        [
            {"seq": 1, "ref": f"codex:{SID}:t1", "text": "go"},
            {"seq": 2, "ref": None, "text": "hi"},
        ]
    )
    try:
        proc = run(h, edge.url)
    finally:
        edge.close()
    assert "kept in inbox" in proc.stdout
    assert not (h / "claude-calls").exists()
    rows = [
        json.loads(x)
        for x in (h / ".estate/founder-replies/inbox.jsonl").read_text().splitlines()
    ]
    assert [r["text"] for r in rows] == ["go", "hi"] and all(
        r["session"] is None for r in rows
    )


def test_an_edge_error_fails_loudly_and_keeps_the_cursor(tmp_path):
    h = home(tmp_path, with_session=True)
    edge = FakeEdge([], status=502)
    try:
        proc = run(h, edge.url)
    finally:
        edge.close()
    assert proc.returncode != 0 and "502" in str(proc.stderr + proc.stdout)
    assert not (h / ".estate/founder-replies/cursor").exists()


def test_codex_session_and_1tap_approval_resume_agnostically(tmp_path):
    h = home(tmp_path, with_session=False)
    codex_dir = h / ".codex/sessions/2026/12/03"
    codex_dir.mkdir(parents=True)
    (codex_dir / f"rollout-{SID}.jsonl").write_text("{}\n")
    fake_codex = h / "bin/codex"
    fake_codex.write_text(f'#!/bin/sh\necho "$@" >> "{h}/codex-calls"\n')
    fake_codex.chmod(fake_codex.stat().st_mode | stat.S_IXUSR)

    edge = FakeEdge(
        [
            {
                "seq": 9,
                "kind": "callback",
                "ref": f"codex:{SID}:t2",
                "option": "approve",
                "decision_id": "dec-742178d2",
                "text": "FOUNDER_DECISION option=approve decision_id=dec-742178d2",
            }
        ]
    )
    try:
        proc = run(h, edge.url)
    finally:
        edge.close()
    assert proc.returncode == 0, proc.stderr
    assert "resumed codex session" in proc.stdout
    p = h / "codex-calls"
    for _ in range(50):
        if p.exists():
            break
        import time

        time.sleep(0.1)
    assert p.exists()
    assert (
        f"exec resume {SID} The founder replied on Telegram: FOUNDER_DECISION option=approve"
        in p.read_text()
    )
    wake = h / f".estate/founder-replies/sessions/{SID}.jsonl"
    assert wake.exists()
    row = json.loads(wake.read_text().splitlines()[-1])
    assert row["harness"] == "codex" and row["session"] == SID


def test_antigravity_session_writes_durable_wake_and_custom_cmd_override_works(
    tmp_path,
):
    h = home(tmp_path, with_session=False)
    ag_dir = h / f".gemini/antigravity-cli/brain/{SID}"
    ag_dir.mkdir(parents=True)
    custom_bin = h / "bin/custom-harness"
    custom_bin.write_text(f'#!/bin/sh\necho "$@" >> "{h}/custom-calls"\n')
    custom_bin.chmod(custom_bin.stat().st_mode | stat.S_IXUSR)

    edge = FakeEdge(
        [
            {
                "seq": 12,
                "kind": "callback",
                "ref": f"antigravity:{SID}",
                "text": "FOUNDER_DECISION option=approve decision_id=dec-99999999",
            }
        ]
    )
    try:
        env = {
            **os.environ,
            "HOME": str(h),
            "FOUNDER_REPLIES_URL": edge.url,
            "PATH": f"{h}/bin:{os.environ['PATH']}",
            "ESTATE_HARNESS_RESUME_CMD": "custom-harness --harness {harness} --session {session} --prompt {prompt}",
        }
        proc = subprocess.run(  # noqa: S603
            [sys.executable, str(SCRIPT)],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
    finally:
        edge.close()
    assert proc.returncode == 0, proc.stderr
    p = h / "custom-calls"
    for _ in range(50):
        if p.exists():
            break
        import time

        time.sleep(0.1)
    assert p.exists()
    assert f"--harness antigravity --session {SID}" in p.read_text()
    wake = h / f".estate/founder-replies/sessions/{SID}.jsonl"
    assert wake.exists()
