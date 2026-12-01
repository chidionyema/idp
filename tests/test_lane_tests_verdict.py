"""bin/lane-tests-verdict grades a lane against main's own red set, and fails closed (idp#8905).

Measured 2026-12-01, run 46562085077: with the 300 s bound the job finished and named 23 failing
tests, every one red on main, so no lane could go green. The verdict now excuses only a failing
node that main fails too; a node main passes, lacks or did not judge stays the lane's.

    python3 tests/test_lane_tests_verdict.py --optimus
prints `optimus.ci.lane_tests_main_red_blocks_lane=<0|1>`: 1 when a lane whose only failures are
red on main is still graded red.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "bin" / "lane-tests-verdict"


def _load():
    loader = importlib.machinery.SourceFileLoader("lane_tests_verdict", str(SCRIPT))
    spec = importlib.util.spec_from_loader("lane_tests_verdict", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


V = _load()
LANE = "FAILED tests/test_a.py::test_x - boom\nFAILED tests/test_b.py::test_y - Failed: Timeout >300.0s\n"
MAIN_BOTH = "FAILED tests/test_a.py::test_x - boom\nFAILED tests/test_b.py::test_y - Failed: Timeout >120.0s\n2 failed in 3.0s\n"


def test_a_lane_whose_only_failures_are_red_on_main_is_not_red():
    code, introduced, on_main, _ = V.grade("failure", LANE, MAIN_BOTH)
    assert code == 0 and introduced == [] and len(on_main) == 2


def test_a_failure_main_passes_is_the_lanes_and_red():
    main = "FAILED tests/test_a.py::test_x - boom\n1 failed, 1 passed in 3.0s\n"
    code, introduced, _, _ = V.grade("failure", LANE, main)
    assert code == 1 and introduced == ["tests/test_b.py::test_y"]


def test_a_failure_main_did_not_judge_is_red():
    assert V.grade("failure", LANE, None)[0] == 1
    assert V.grade("failure", LANE, "")[0] == 1


def test_a_collection_error_on_main_does_not_excuse_a_lane_node():
    code, introduced, _, _ = V.grade("failure", LANE, "ERROR tests/test_a.py\n")
    assert code == 1 and len(introduced) == 2


def test_a_failed_job_naming_no_test_is_unjudgeable_and_red():
    code, _, _, why = V.grade("failure", "Traceback ...\n", MAIN_BOTH)
    assert code == 1 and "unjudgeable" in why


def test_a_log_line_that_starts_with_error_is_not_a_test_node():
    log = "ERROR nats.aio.client:client.py:293 Error: boom\n" + LANE
    assert V.failing_nodes(log) == [
        "tests/test_a.py::test_x",
        "tests/test_b.py::test_y",
    ]


def test_only_files_main_has_are_rerun(tmp_path):
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests" / "test_a.py").write_text("")
    log = LANE + "FAILED tests/test_new.py::test_z - boom\n"
    assert V.files_on_root(log, str(tmp_path)) == ["tests/test_a.py"]


def test_main_that_ran_nothing_is_its_own_red_and_excuses_nothing():
    code, introduced, on_main, why = V.grade(
        "failure", LANE, "bringing up nodes...\n\nno tests ran in 1.12s\n"
    )
    assert code == 1 and on_main == [] and len(introduced) == 2
    assert "judged nothing" in why


def test_an_error_log_line_beside_a_real_node_main_also_fails_still_excuses_it():
    lane = (
        "ERROR nats.aio.client:client.py:293 boom\nFAILED tests/test_a.py::test_x - e\n"
    )
    main = "FAILED tests/test_a.py::test_x - e\n1 failed in 2.0s\n"
    code, introduced, on_main, _ = V.grade("failure", lane, main)
    assert code == 0 and introduced == [] and on_main == ["tests/test_a.py::test_x"]


def test_a_green_selection_is_green():
    assert V.grade("success", "", None)[0] == 0


if __name__ == "__main__" and "--optimus" in sys.argv:
    print(
        f"optimus.ci.lane_tests_main_red_blocks_lane={V.grade('failure', LANE, MAIN_BOTH)[0]}"
    )
