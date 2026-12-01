"""A red base's failures are the base's, not the lanes' (2026-12-01).

Main froze at 064bf0a04 for 35 hours. 31 single-lane candidates went red on it, most in
security-scan, and none landed on it. The adaptive batch policy counted them as lane failures
(pass probability 0.605, batch 2) and after the thaw the queue drained mostly one lane at a
time: 53 of the last 60 batches held one lane. This pins the attribution rule.
"""

from __future__ import annotations

from greenlane.learning import (
    BASE_BLAME_LANES,
    base_blamed,
    choose_batch_size,
    failing_job,
)

FROZEN = "0" * 40
SCAN = "ci-success failure https://x/runs/1 -- security-scan > Run ./.github/actions/security-scan"
TESTS = "ci-success failure https://x/runs/2 -- lane-tests > FAIL tests/test_x.py"


def row(i, outcome, base=FROZEN, reason=SCAN):
    return {
        "members": [f"lane/l{i}"],
        "heads": [f"{i + 1:040x}"],
        "base_full": base,
        "outcome": outcome,
        "reason": reason,
    }


def test_the_failing_job_is_read_from_the_verdict():
    assert failing_job(SCAN) == "security-scan" and failing_job(TESTS) == "lane-tests"
    assert failing_job("red") == ""


def test_three_lanes_red_in_one_job_on_a_base_that_never_landed_blame_the_base():
    h = [row(i, "red") for i in range(BASE_BLAME_LANES)]
    assert base_blamed(h) == {(FROZEN, "security-scan")}


def test_the_freeze_teaches_the_policy_nothing():
    fresh = [row(100 + i, "landed", base=f"{i + 1:040x}") for i in range(20)]
    frozen = [row(i, "red") for i in range(31)]
    with_freeze = choose_batch_size(fresh + frozen, 84, 8, 0.60)
    assert with_freeze.receipt() == choose_batch_size(fresh, 84, 8, 0.60).receipt()


def test_a_lane_failing_its_own_job_still_counts_against_itself():
    h = [row(i, "red") for i in range(5)] + [row(9, "red", reason=TESTS)]
    assert (FROZEN, "lane-tests") not in base_blamed(h)


def test_one_landing_on_the_base_clears_it():
    h = [row(i, "red") for i in range(5)] + [row(9, "landed")]
    assert base_blamed(h) == frozenset()


def test_two_lanes_are_not_enough_to_blame_a_base():
    assert (
        base_blamed([row(i, "red") for i in range(BASE_BLAME_LANES - 1)]) == frozenset()
    )


def blamed_reds_that_train() -> int:
    """Of the freeze's 31 same-job reds on one base, how many still train the batch policy."""
    fresh = [row(100 + i, "landed", base=f"{i + 1:040x}") for i in range(20)]
    frozen = [row(i, "red") for i in range(31)]
    with_freeze = choose_batch_size(fresh + frozen, 84, 8, 0.60).observed
    return with_freeze - choose_batch_size(fresh, 84, 8, 0.60).observed


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(f"optimus.greenlane.base_blamed_reds_learned={blamed_reds_that_train()}")
