"""The compulsory dream gate as a process exit code.

The same gate the importable API offers, exercised the way a hook, a CI step or an
executor intent would exercise it: as a process whose exit code IS the verdict.
Harness-agnostic means exactly this -- no harness in the verdict, only the number.
"""

from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
GATE = REPO_ROOT / "bin" / "estate-dream-gate"


class TestDreamGateCli(unittest.TestCase):
    def test_a_lane_without_a_dream_is_refused_with_exit_code_three(self) -> None:
        """Exit 0 means the lane completed its offline dream; anything else means it did not."""
        proc = subprocess.run(
            [
                sys.executable,
                str(GATE),
                "check-lane-close",
                "--instruction-id",
                "I-9305",
                "--db",
                ":memory:",
            ],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("DRO_REQUIRED_BEFORE_LEASE_CLOSE", proc.stdout + proc.stderr)

    def test_the_score_is_printable_without_a_ledger(self) -> None:
        """The score is deterministic, so a hook can read it without any estate state."""
        import json
        import tempfile

        proposal = {
            "agent_id": "coder-lane-2",
            "instruction_id": "I-9306",
            "target": "WORKFLOW",
            "title": "Pre-warm the prefix cache",
            "executive_pitch": "cut frontier input spend",
            "current_bottleneck": "cold prefix misses",
            "proposed_change": "one cheap digest pass",
            "expected_metric_delta": "-82% spend",
            "touched_paths": ["platform/consult_plane/dream_reflect.py"],
            "yield_impact": 9.5,
            "cost_latency_gain": 9.5,
            "founder_friction_saved": 9.0,
            "elite_alignment": 9.0,
            "blast_radius": "LOW",
            "rollback_plan": "flip DREAM_PREWARM=0",
        }
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
            json.dump(proposal, fh)
            path = fh.name
        proc = subprocess.run(
            [sys.executable, str(GATE), "score", "--proposal", path],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(payload["vip_tier"], "PLATINUM")
        self.assertGreater(payload["composite_score"], 9.0)
        # The score is deterministic: the same proposal scores the same number forever.
        again = subprocess.run(
            [sys.executable, str(GATE), "score", "--proposal", path],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
        )
        self.assertEqual(again.stdout.strip(), proc.stdout.strip())


if __name__ == "__main__":
    unittest.main()
