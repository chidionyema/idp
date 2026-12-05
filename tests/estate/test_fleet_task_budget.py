import concurrent.futures
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from unittest import TestCase

ROOT = Path(__file__).resolve().parents[2]
LIBEXEC = ROOT / "platform/estate/libexec"
GATE = LIBEXEC / "fleet-task-budget.py"


class FleetBudgetTest(TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.state = self.root / "budget.json"
        self.settings = self.root / "budget-settings.json"
        self.harness = self.root / "harness-settings.json"
        self.harness.write_text("{}")

    def initialize(self):
        return subprocess.run(
            [
                sys.executable,
                str(GATE),
                "init",
                "--state",
                str(self.state),
                "--settings",
                str(self.settings),
                "--harness",
                str(self.harness),
            ],
            capture_output=True,
            text=True,
        )

    def pre(self, _=None):
        return subprocess.run(
            [sys.executable, str(GATE), "pre", "--state", str(self.state)],
            capture_output=True,
            text=True,
        )

    def test_admits_twenty_parallel_calls_and_refuses_the_rest(self):
        initialized = self.initialize()
        self.assertEqual(initialized.returncode, 0, initialized.stderr)
        self.assertEqual(initialized.stdout.strip(), "1200")
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as workers:
            results = list(workers.map(self.pre, range(32)))
        denied = [result for result in results if result.returncode]
        self.assertEqual(len(denied), 12)
        self.assertTrue(
            all(
                item.returncode == 2 and "tool_call_cap" in item.stderr
                for item in denied
            )
        )
        self.assertEqual(json.loads(self.state.read_text())["calls"], 20)

    def test_elapsed_deadline_refuses_first_call(self):
        self.assertEqual(self.initialize().returncode, 0)
        self.state.write_text(
            json.dumps(
                {
                    "started": time.clock_gettime(time.CLOCK_MONOTONIC) - 1201,
                    "calls": 0,
                    "denials": 0,
                }
            )
        )
        result = self.pre()
        self.assertEqual(result.returncode, 2)
        self.assertIn("deadline", result.stderr)
        self.assertEqual(json.loads(self.state.read_text())["calls"], 0)

    def test_missing_state_refuses(self):
        result = self.pre()
        self.assertEqual(result.returncode, 2)
        self.assertIn("FLEET_BUDGET_UNAVAILABLE", result.stderr)

    def test_disabled_hooks_refuse_to_start(self):
        self.harness.write_text('{"disableAllHooks": true}')
        self.assertNotEqual(self.initialize().returncode, 0)
        self.assertFalse(self.state.exists())
