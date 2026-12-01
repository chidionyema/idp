"""idp#8936: a batch whose candidate tip no longer exists must not wedge the Greenlane.

2026-12-01: `gh: No commit found for SHA` from checks(b.tip) raised a bare RuntimeError out of
the tick, the persisted batch raised it again on every later tick, and no lane was judged.
"""

import pytest

from greenlane.engine import Batch, Engine, Lane, State, TESTING, PENDING, UnavailableLaneObject
from greenlane.github import GitHubBackend

A = "a" * 40
H = "c" * 40
TIP = "d" * 40
LANE = "lane/tip-gone-proof"


class Gone(GitHubBackend):
    def __init__(self, message):
        super().__init__("o/idp", ["test"])
        self.message = message

    def gh(self, path, method="GET", fields=None):
        raise RuntimeError(self.message)


def test_a_404_for_the_tip_is_an_unavailable_object_not_a_crash():
    gone = Gone("gh api commits/x/check-runs: rc=1 gh: No commit found for SHA: x")
    with pytest.raises(UnavailableLaneObject):
        gone.checks(TIP)


def test_any_other_failure_still_raises_unchanged():
    with pytest.raises(RuntimeError) as err:
        Gone("gh: HTTP 502").checks(TIP)
    assert not isinstance(err.value, UnavailableLaneObject)


class World:
    def __init__(self):
        self.reports = []

    def main(self):
        return A

    def now(self):
        return 120

    def checks(self, tip):
        raise UnavailableLaneObject("candidate tip gone")

    def main_red(self, sha):
        return False

    def report(self, *args):
        self.reports.append(args)


def test_the_engine_voids_the_batch_and_requeues_the_lane():
    state = State()
    engine = Engine(World(), state, retries=2)
    state.lanes[LANE] = Lane(LANE, H)
    state.lanes[LANE].status = TESTING
    state.batch = Batch("b1", A, TIP, [(LANE, H, H)], 110)
    engine._judge_batch()  # did not raise
    assert state.batch is None
    assert state.history[-1]["outcome"] == "tip-gone"
    assert state.lanes[LANE].status == PENDING
    assert state.lanes[LANE].attempts == 0
    assert state.queued[0] == [LANE]
    engine._judge_batch()
    assert len(state.history) == 1
    assert state.queued.count([LANE]) == 1
