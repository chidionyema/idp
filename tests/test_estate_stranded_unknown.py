"""Failed Git observations must not erase historical work (idp#8415)."""

from __future__ import annotations

import contextlib
import importlib.machinery
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
LOADER = importlib.machinery.SourceFileLoader(
    "stranded_unknown", str(ROOT / "bin/estate-stranded")
)
SPEC = importlib.util.spec_from_loader(LOADER.name, LOADER)
STRANDED = importlib.util.module_from_spec(SPEC)
LOADER.exec_module(STRANDED)
REAL_GIT = STRANDED.git


class ObservationTruth(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="stranded-observation-")
        self.repo = Path(self.temp.name) / "repo"
        (self.repo / ".git").mkdir(parents=True)
        self.timestamps = []
        # Git observation is the fault boundary. Real Git integration remains in
        # test_estate_stranded.py; these cases never disable a host commit guard.
        self.observations = patch.object(STRANDED, "git", side_effect=self.observe)
        self.observations.start()

    def tearDown(self):
        self.observations.stop()
        self.temp.cleanup()

    def observe(self, cwd, *args):
        if not Path(cwd).is_dir():
            return 128, "checkout unavailable"
        if args[:2] == ("worktree", "list"):
            return 0, f"worktree {self.repo}\n"
        if args == ("rev-parse", "--git-dir"):
            return 0, ".git"
        if args == ("rev-parse", "--short", "HEAD"):
            return (0, "abc1234") if self.timestamps else (128, "unborn HEAD")
        if args == ("rev-parse", "--abbrev-ref", "HEAD"):
            return 0, "main"
        if args[:2] == ("symbolic-ref", "--quiet"):
            return 0, "main"
        if args[0] == "for-each-ref":
            return 0, ""
        if args[-1:] == ("@{u}",):
            return 128, "no upstream configured"
        if args == ("rev-list", "--all", "--count"):
            return 0, str(len(self.timestamps))
        if args[0] == "rev-list":
            return 0, "\n".join(
                f"commit {i:040x}\n{stamp}" for i, stamp in enumerate(self.timestamps)
            )
        raise AssertionError(f"unexpected Git observation: {args}")

    def commit(self, timestamp=9900):
        self.timestamps.append(timestamp)

    def run_observer(self, path=None):
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            try:
                code = STRANDED.main(
                    ["--path", str(path or self.repo), "--now", "10000", "--json"]
                )
            except (OSError, ValueError) as exc:
                self.fail(
                    f"observer crashed instead of retaining measurement uncertainty: {exc}"
                )
        return code, json.loads(stdout.getvalue())

    def injected(self, predicate, result):
        original = STRANDED.git
        return patch.object(
            STRANDED,
            "git",
            side_effect=lambda cwd, *args: (
                result if predicate(cwd, args) else original(cwd, *args)
            ),
        )

    def assert_unknown(self, code, payload):
        self.assertEqual(code, 2)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["errors"])
        self.assertTrue(
            all(row.get("error") and row.get("worktree") for row in payload["errors"])
        )

    def test_failed_history_is_unknown_not_zero(self):
        self.commit()
        with self.injected(
            lambda _, args: args[0] == "rev-list", (128, "history object unavailable")
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)
        self.assertIn("history object unavailable", payload["errors"][0]["error"])
        self.assertIsNone(payload["errors"][0].get("unpushed_commits"))

    def test_failed_worktree_inventory_is_unknown(self):
        self.commit()
        with self.injected(
            lambda _, args: args[:2] == ("worktree", "list"),
            (128, "worktree inventory unavailable"),
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)

    def test_empty_worktree_response_is_unknown(self):
        self.commit()
        with self.injected(lambda _, args: args[:2] == ("worktree", "list"), (0, "")):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)

    def test_discovery_failure_does_not_double_count_the_known_worktree(self):
        self.commit()
        with self.injected(
            lambda _, args: args[:2] == ("worktree", "list"),
            (128, "inventory unavailable"),
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)
        self.assertEqual(payload["scanned"], 1)

    def test_failed_checkout_probe_is_not_skipped(self):
        self.commit()
        with self.injected(
            lambda _, args: args == ("rev-parse", "--git-dir"),
            (128, "checkout inaccessible"),
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)

    def test_failed_head_of_nonempty_repository_is_unknown(self):
        self.commit()
        with self.injected(
            lambda _, args: args == ("rev-parse", "--short", "HEAD"),
            (128, "HEAD unavailable"),
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)

    def test_failed_branch_observation_is_unknown(self):
        self.commit()
        with self.injected(
            lambda _, args: args == ("rev-parse", "--abbrev-ref", "HEAD"),
            (128, "branch unavailable"),
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)

    def test_malformed_history_is_unknown(self):
        self.commit()
        with self.injected(
            lambda _, args: args[0] == "rev-list",
            (0, "commit deadbeef\nnot-a-timestamp"),
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)

    def test_missing_root_is_structured_unknown(self):
        code, payload = self.run_observer(Path(self.temp.name) / "missing")
        self.assert_unknown(code, payload)

    def test_discovered_missing_worktree_is_unknown(self):
        self.commit(100)
        missing = Path(self.temp.name) / "missing"
        inventory = f"worktree {self.repo}\n\nworktree {missing}\n"
        with self.injected(
            lambda _, args: args[:2] == ("worktree", "list"), (0, inventory)
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)
        self.assertTrue(
            any(row["worktree"] == str(missing) for row in payload["errors"])
        )
        self.assertEqual(len(payload["stranded"]), 1)

    def test_oldest_commit_is_not_hidden_by_recent_commit(self):
        self.commit(100)
        self.commit(9900)
        code, payload = self.run_observer()
        self.assertEqual(code, 1)
        self.assertEqual(payload["stranded"][0]["oldest_unpushed_age_s"], 9900)
        self.assertEqual(payload["stranded"][0]["unpushed_commits"], 2)

    def test_recent_unpushed_work_is_measured_clear(self):
        self.commit()
        code, payload = self.run_observer()
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["errors"], [])
        self.assertEqual(payload["scanned"], 1)

    def test_epoch_zero_is_a_commit_timestamp_not_an_empty_history(self):
        self.commit(0)
        code, payload = self.run_observer()
        self.assertEqual(code, 1)
        self.assertEqual(payload["stranded"][0]["unpushed_commits"], 1)
        self.assertEqual(payload["stranded"][0]["oldest_unpushed_age_s"], 10000)

    def test_proved_unborn_repository_is_measured_clear(self):
        code, payload = self.run_observer()
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["errors"], [])
        self.assertEqual(payload["scanned"], 1)

    def test_broken_detached_head_is_not_misreported_as_unborn(self):
        with self.injected(
            lambda _, args: args[:2] == ("symbolic-ref", "--quiet"), (1, "")
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)

    def test_git_failure_preserves_stderr(self):
        code, detail = REAL_GIT(
            str(Path(self.temp.name) / "missing"), "rev-parse", "HEAD"
        )
        self.assertNotEqual(code, 0)
        self.assertTrue(detail.strip())

    def test_partially_truncated_history_is_unknown(self):
        self.commit(9900)
        with self.injected(
            lambda _, args: args[0] == "rev-list",
            (0, "commit " + "a" * 40 + "\n9900\ncommit " + "b" * 40),
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)

    def test_decoding_failure_retains_adjacent_stranded_work(self):
        self.commit(100)
        unreadable = Path(self.temp.name) / "unreadable"
        unreadable.mkdir()
        original = STRANDED.git

        def measurement(cwd, *args):
            if args[:2] == ("worktree", "list"):
                return 0, f"worktree {self.repo}\n\nworktree {unreadable}\n"
            if cwd == str(unreadable):
                return REAL_GIT(cwd, *args)
            return original(cwd, *args)

        with (
            patch.object(STRANDED, "git", side_effect=measurement),
            patch.object(
                STRANDED.subprocess,
                "run",
                side_effect=UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid byte"),
            ),
        ):
            code, payload = self.run_observer()
        self.assert_unknown(code, payload)
        self.assertEqual(payload["scanned"], 2)
        self.assertEqual(len(payload["stranded"]), 1)


if __name__ == "__main__":
    unittest.main()
