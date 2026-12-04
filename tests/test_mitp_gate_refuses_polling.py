"""Falsifier: the MITP PreToolUse gate refuses polling loops, worktree forks and local heavy builds.

The gate (platform/estate/hooks/mitp-gate) and the lease authority it loads (bin/beast-dispatch)
lived only in ~/.estate on one laptop, with no source in idp and nothing proving the gate could
fail. This drives the repository copies, under a throwaway HOME, through the same stdin payload
a harness sends, and asserts the exact refusal code -- a gate that crashes also exits non-zero,
and must not pass for refusing.

    python3 tests/test_mitp_gate_refuses_polling.py --optimus
        prints optimus.thin_client.mitp_gate_banned_admitted=<n>: how many banned payloads the
        gate admitted (exit 0). 0 is the only passing reading.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GATE = ROOT / "platform" / "estate" / "hooks" / "mitp-gate"
DISPATCH = ROOT / "bin" / "beast-dispatch"

BANNED = [
    "gh run watch 123",
    # The shapes the pre-fix `[^;\n]*` clause admitted: a real loop has `;` or a newline before `do`.
    "while true; do gh pr checks 1; sleep 30; done",
    "until gh pr checks 1; do sleep 15; done",
    "for i in 1 2 3; do curl -s https://example.invalid/health; sleep 0.5; done",
    "while :\ndo\n  gh run list -L 1\n  sleep $DELAY\ndone",
    "git worktree add ../wt lane/x",
    "opencode serve --port 4096",
    "cargo build --release",
    "python3 -m pytest -q tests",
    # The agent-as-loop shape (idp#9279): one tick per tool call, no loop keyword anywhere.
    "sleep 95; gh api repos/o/r/commits/abc/check-runs -q .total_count",
    "cd /x; sleep 90; timeout 15 gh api repos/o/r/pulls/9 -q .merged",
    "sleep 60 && gh run view 123 --json status",
    "sleep 30\ncurl -s https://api.github.com/repos/o/r/actions/runs",
    "gh pr checks 9 --watch",
]

# Known-good: loops without a sleep in their body, and a sleep after a finished loop, are not
# polling. The gate may still refuse them for another reason (a lease), never as polling.
NOT_POLLING = [
    "for f in a b c; do echo $f; done",
    "for f in a b; do echo $f; done; sleep 2",
    "ls -la",
    # One read of CI with no wait is diagnosis, not polling.
    "gh api repos/o/r/actions/jobs/1/logs",
    "gh pr checks 9",
    "sleep 2; echo done",
]
POLLING_ERR = "ERR_POLLING_OR_HEAVY_LOCAL_FORBIDDEN"


def run_gate(payload: object, home: Path) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if k != "BEAST_DECISION_ID"}
    env["HOME"] = str(home)
    body = payload if isinstance(payload, str) else json.dumps(payload)
    return subprocess.run(
        [sys.executable, str(GATE)],
        input=body,
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
        check=False,
    )


def make_home() -> Path:
    home = Path(tempfile.mkdtemp(prefix="mitp-gate-home-"))
    (home / ".estate" / "bin").mkdir(parents=True)
    shutil.copy2(DISPATCH, home / ".estate" / "bin" / "beast-dispatch")
    return home


def banned_admitted(home: Path) -> int:
    admitted = 0
    for cmd in BANNED:
        proc = run_gate({"tool_name": "Bash", "tool_input": {"command": cmd}}, home)
        if proc.returncode == 0:
            admitted += 1
    return admitted


class MitpGateRefusesPolling(unittest.TestCase):
    def setUp(self) -> None:
        self.home = make_home()

    def tearDown(self) -> None:
        shutil.rmtree(self.home, ignore_errors=True)

    def test_every_banned_command_is_refused_by_name(self) -> None:
        for cmd in BANNED:
            proc = run_gate(
                {"tool_name": "Bash", "tool_input": {"command": cmd}}, self.home
            )
            self.assertEqual(proc.returncode, 2, (cmd, proc.stderr))
            self.assertIn(POLLING_ERR, proc.stderr, cmd)

    def test_loops_without_sleep_are_not_refused_as_polling(self) -> None:
        for cmd in NOT_POLLING:
            proc = run_gate(
                {"tool_name": "Bash", "tool_input": {"command": cmd}}, self.home
            )
            self.assertNotIn(POLLING_ERR, proc.stderr, cmd)

    def test_a_malformed_payload_is_refused_not_admitted(self) -> None:
        proc = run_gate("not json", self.home)
        self.assertEqual(proc.returncode, 2, proc.stderr)
        self.assertIn("ERR_MALFORMED_TOOL_PAYLOAD", proc.stderr)

    def test_the_optimus_reading_is_zero(self) -> None:
        self.assertEqual(banned_admitted(self.home), 0)


if __name__ == "__main__":
    if "--optimus" in sys.argv[1:]:
        h = make_home()
        try:
            print(f"optimus.thin_client.mitp_gate_banned_admitted={banned_admitted(h)}")
        finally:
            shutil.rmtree(h, ignore_errors=True)
        sys.exit(0)
    unittest.main()
