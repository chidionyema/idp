"""idp#8932: a base that is red for a cause must not order the line against its own repair.

2026-12-01: every batch on base 064bf0a04e27 failed security-scan, 41 lanes sat ahead of the
lane that repairs it, and each red lane went to the back, so the repair was hours away.
"""

from greenlane.engine import Engine, Lane, State

BASE = "a" * 40
WHY = "ci-success failure -- security-scan > Trivy KSV-0118 waiver expired"
JOB = "security-scan"


class World:
    def __init__(self, trailers=None):
        self.trailers = trailers or {}
        self.reports = []

    def main(self):
        return BASE

    def now(self):
        return 100

    def rebase(self, head, onto, lane=""):
        return "r" + head

    def push_candidate(self, batch_id, tip):
        self.pushed = (batch_id, tip)

    def report(self, *args):
        self.reports.append(args)

    def repairs_base(self, head):
        return self.trailers.get(head, "")


class Plain(World):
    """A backend from before the trailer existed: the rule must be inert, not a crash."""

    repairs_base = None


def _engine(red_lanes, world=None, n_ahead=40):
    st = State()
    for i in range(n_ahead):
        st.lanes[f"ahead{i}"] = Lane(f"ahead{i}", f"h{i:03d}", seq=i + 1)
    st.lanes["repair"] = Lane("repair", "hrepair", seq=n_ahead + 10)
    for k, lane in enumerate(red_lanes):
        st.history.append(
            {
                "id": f"b{k}",
                "base_full": BASE,
                "members": [lane],
                "outcome": "red",
                "failure_id": "fp-security-scan",
                "reason": WHY,
            }
        )
    e = Engine(world or World({"hrepair": JOB}), st, batch_size=1, retries=2)
    e._refresh_stale_lanes = lambda base: None
    e._claim_reason = lambda lane, base: ""
    return e, st


def _next(e, st):
    e._start_batch()
    return [m[0] for m in st.batch.members]


def test_a_red_base_serves_the_lane_that_repairs_it_first_and_alone():
    e, st = _engine(["old1", "old2"])
    assert _next(e, st) == ["repair"]  # fails before the rule: FIFO would run ahead0


def test_a_green_base_ignores_the_trailer():
    e, st = _engine([])
    assert _next(e, st) == ["ahead0"]


def test_one_red_lane_is_the_lanes_fault_not_the_bases():
    e, st = _engine(["old1"])
    assert _next(e, st) == ["ahead0"]


def test_the_same_lane_twice_is_still_one_lane():
    e, st = _engine(["old1", "old1"])
    assert _next(e, st) == ["ahead0"]


def test_a_trailer_naming_another_job_does_not_jump_the_line():
    e, st = _engine(["old1", "old2"], World({"hrepair": "helm-render"}))
    assert _next(e, st) == ["ahead0"]


def test_a_claimant_already_tried_is_an_ordinary_suspect():
    e, st = _engine(["old1", "old2"])
    st.lanes["repair"].attempts = 1
    assert _next(e, st) == ["ahead0"]


def test_a_red_on_an_older_base_is_not_evidence_about_this_one():
    e, st = _engine(["old1", "old2"])
    for r in st.history:
        r["base_full"] = "b" * 40
    assert _next(e, st) == ["ahead0"]


def test_a_backend_without_the_trailer_is_unchanged():
    e, st = _engine(["old1", "old2"], Plain())
    assert _next(e, st) == ["ahead0"]
