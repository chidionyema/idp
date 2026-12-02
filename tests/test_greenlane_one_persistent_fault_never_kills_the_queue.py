"""idp#8936, the class: one persistent exception for one subject must not kill the queue.

`Engine.tick` ran every phase bare and saved only at the end, so a single exception that
recurred (a candidate tip that is gone, a lane whose heartbeat always raises, a landed lane whose
probe always raises) killed every later tick before it saved. 2026-12-01: ~94 lanes stood behind
one such error. Each phase now runs behind a guard that counts identical faults per subject in
`state.phase_faults` and quarantines the subject at FAULT_LIMIT.
"""

import json

from greenlane import engine as E

MAIN = "a" * 40
LIMIT = getattr(E, "FAULT_LIMIT", 3)  # absent on main: the tests then fail by behaviour


class World:
    """Minimum Backend for a whole tick; each fault is switched on by a field."""

    def __init__(self, heads):
        self.heads = dict(heads)
        self.landed = []
        self.reports = []
        self.bad_checks_lane = None  # checks() raises for a candidate holding this lane
        self.bad_heartbeat = None  # heartbeat() raises for this lane
        self.bad_observe_report = None  # report() raises while admitting this lane
        self.tips = {}
        self.bad_push_lane = None  # push_candidate raises for a tip holding this lane
        self.bad_rebase_lane = None  # rebase raises for this lane
        self.bad_testing_report = False  # the 'testing in' report raises for every lane

    def main(self):
        return MAIN

    def main_red(self, sha):
        return False

    def lanes(self):
        return dict(self.heads)

    def now(self):
        return 120.0

    def foreign_prs(self):
        return []

    def relane(self, pr):  # pragma: no cover
        raise AssertionError

    def unclaimed(self, head, base):
        return ""

    def rebase(self, head, onto, lane=""):
        if lane and lane == self.bad_rebase_lane:
            raise RuntimeError("boom: persistent rebase failure")
        new = f"{head[:20]}{onto[:20]}"
        self.tips[new] = self.tips.get(onto, set()) | {lane}
        return new

    def push_candidate(self, bid, tip):
        if self.bad_push_lane and self.bad_push_lane in self.tip_lanes(tip):
            raise RuntimeError("boom: persistent push failure")

    def checks(self, tip):
        if self.bad_checks_lane and self.bad_checks_lane in self.tip_lanes(tip):
            raise RuntimeError("boom: persistent checks failure")
        return ("green", "ok")

    def tip_lanes(self, tip):
        return self.tips.get(tip, set())

    def land(self, members, tip):
        self.landed.extend(m[0] for m in members)

    def report(self, lane, head, status, reason):
        if (
            self.bad_observe_report == lane
            and status == E.TESTING
            and "queued" in reason
        ):
            raise RuntimeError("boom: persistent report failure")
        if (
            self.bad_testing_report
            and status == E.TESTING
            and reason.startswith("testing in")
        ):
            raise RuntimeError("boom: persistent testing report failure")
        self.reports.append((lane, status, reason))

    def heartbeat(self, lane, head):
        if lane == self.bad_heartbeat:
            raise RuntimeError("boom: persistent heartbeat failure")

    def push_head(self, lane, sha):  # pragma: no cover
        pass

    def report_operational(self, *a):  # pragma: no cover
        return True


def run(world, ticks, **kw):
    state = E.State()
    for _ in range(ticks):
        # the real runner round-trips the state through JSON between ticks
        state = E.State.loads(state.dumps())
        E.Engine(world, state, **kw).tick()
    return state


H1, H2 = "1" * 40, "2" * 40
HEADS = {"lane/bad": H1, "lane/good": H2}


def test_a_persistent_checks_fault_quarantines_the_lane_and_the_queue_lands_the_next():
    w = World(HEADS)
    w.bad_checks_lane = "lane/bad"
    state = run(w, 3 * LIMIT + 6, batch_size=1)
    assert "lane/good" in w.landed, (w.landed, state.phase_faults, state.history[-3:])
    assert (
        state.lanes.get("lane/bad") is None or state.lanes["lane/bad"].status == E.RED
    )
    assert state.batch is None or "lane/bad" not in [m[0] for m in state.batch.members]


def test_a_persistent_heartbeat_fault_never_stops_a_tick_from_saving_or_landing():
    w = World(HEADS)
    w.bad_heartbeat = "lane/bad"
    run(w, 3 * LIMIT + 6, batch_size=1)
    assert "lane/good" in w.landed


def test_a_persistent_fault_while_admitting_one_lane_does_not_block_the_others():
    w = World(HEADS)
    w.bad_observe_report = "lane/bad"
    run(w, 3 * LIMIT + 6, batch_size=1)
    assert "lane/good" in w.landed
    assert "lane/bad" not in w.landed


def test_a_fault_is_counted_per_subject_and_cleared_by_a_clean_run():
    w = World(HEADS)
    w.bad_heartbeat = "lane/bad"
    state = run(w, 1, batch_size=1)
    rec = state.phase_faults["heartbeat:lane/bad"]
    assert rec["n"] == 1 and "boom" in rec["fp"]
    w.bad_heartbeat = None
    state = E.State.loads(state.dumps())
    E.Engine(w, state, batch_size=1).tick()
    assert "heartbeat:lane/bad" not in state.phase_faults


def test_phase_faults_round_trips_through_the_state_file():
    st = E.State()
    st.phase_faults["judge:b1"] = {"fp": "RuntimeError: x", "n": 2}
    back = E.State.loads(st.dumps())
    assert back.phase_faults == st.phase_faults
    assert "phase_faults" in json.loads(st.dumps())
    # a state file written before the key existed loads clean
    old = json.loads(st.dumps())
    del old["phase_faults"]
    assert E.State.loads(json.dumps(old)).phase_faults == {}


def test_a_lane_whose_rebase_always_faults_is_quarantined_and_the_other_lands():
    w = World(HEADS)
    w.bad_rebase_lane = "lane/bad"
    state = run(w, 3 * LIMIT + 6, batch_size=2)
    assert "lane/good" in w.landed, (w.landed, state.phase_faults)
    assert state.lanes["lane/bad"].status == E.RED
    assert "quarantined" in state.lanes["lane/bad"].reason


def test_a_batch_whose_candidate_push_always_faults_is_split_and_the_culprit_runs_alone():
    w = World(HEADS)
    w.bad_push_lane = "lane/bad"
    state = run(w, 6 * LIMIT + 6, batch_size=2)
    assert "lane/good" in w.landed, (w.landed, state.phase_faults, state.queued)
    assert "lane/bad" not in w.landed
    assert state.lanes["lane/bad"].status == E.RED


def test_a_failing_testing_report_never_strands_lanes_as_testing_without_a_batch():
    w = World(HEADS)
    w.bad_testing_report = True
    state = run(w, 3, batch_size=1)
    assert all(
        lane.status != E.TESTING or state.batch is not None
        for lane in state.lanes.values()
    ), {n: lane.status for n, lane in state.lanes.items()}
    assert w.landed, (
        "the batch was real, so it was judged and landed despite the report"
    )


def test_a_stranded_testing_lane_from_an_older_state_is_healed():
    w = World(HEADS)
    state = E.State()
    state.lanes["lane/good"] = E.Lane("lane/good", H2, seq=1)
    state.lanes["lane/good"].status = E.TESTING  # what the old ordering left behind
    state.batch = None
    E.Engine(w, state, batch_size=1).tick()
    assert state.batch is not None
    assert [m[0] for m in state.batch.members] == ["lane/good"]
