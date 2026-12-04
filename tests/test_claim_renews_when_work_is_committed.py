"""idp#9197, class lane-lapses-in-the-queue: the holder's own claim is re-stamped at commit time.

54 failed claim-gate jobs 2026-12-02..04 were heads authored more than 15 minutes after their
holder's last heartbeat. Delivery is LightSpeed, which renews no claim (the retired Greenlane did),
and the submit door's push is --no-verify, so nothing renewed. The commit-msg hook now
calls `bin/claim-gate --renew-message`, judged here on the real function.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_loader = importlib.machinery.SourceFileLoader(
    "claim_gate_renew", str(ROOT / "bin/claim-gate")
)
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
gate = importlib.util.module_from_spec(_spec)
_loader.exec_module(gate)

NOW = datetime(2026, 12, 4, 6, 0, tzinfo=timezone.utc)
MSG = "fix: a lane\n\nClaim: chidionyema/idp#9208\nAgent: claude-forge\n"


def _claim(agent: str, minutes_ago: int, paths: str = "bin/claim-gate") -> dict:
    hb = (NOW - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "body": f"CLAIM agent={agent} paths={paths} heartbeat={hb}\n\nSHIP-CONTRACT\n"
    }


def _run(comments, env=None):
    posted: list[tuple[str, int, str]] = []

    def post(r, n, body):
        posted.append((r, n, body))
        return True

    notes = gate.renew_from_message(
        MSG, "chidionyema/idp", lambda r, n: comments, post, NOW, env=env or {}
    )
    return notes, posted


def test_a_stale_own_claim_is_restamped_with_its_paths():
    notes, posted = _run([_claim("claude-forge", 40, "a.py,b.py")])
    assert posted == [
        (
            "chidionyema/idp",
            9208,
            "CLAIM agent=claude-forge paths=a.py,b.py heartbeat=2026-12-04T06:00:00Z",
        )
    ]
    assert any("renewed" in n for n in notes)
    # and the gate itself then judges the head live: made_at == the new heartbeat
    hb = datetime.fromisoformat(
        posted[0][2].rsplit("heartbeat=", 1)[1].replace("Z", "+00:00")
    )
    assert NOW - hb <= gate.MAX_AGE


def test_a_fresh_claim_is_left_alone():
    notes, posted = _run([_claim("claude-forge", 3)])
    assert posted == [] and any("fresh" in n for n in notes)


def test_a_rivals_newer_claim_is_never_renewed():
    notes, posted = _run([_claim("claude-forge", 40), _claim("antigravity-legion", 20)])
    assert posted == [] and any("not renewed" in n for n in notes)


def test_ci_never_renews():
    notes, posted = _run([_claim("claude-forge", 40)], env={"GITHUB_ACTIONS": "true"})
    assert posted == [] and notes == ["skip: CI judges read-only"]


def test_the_commit_hook_calls_the_renewal():
    hook = (ROOT / ".githooks/commit-msg").read_text()
    assert 'bin/claim-gate" --renew-message "$msg_file"' in hook
    assert "timeout 20" in hook, (
        "bounded: a commit never waits on the network past 20 s"
    )
