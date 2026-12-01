"""The wake layer's falsifiers (memo 2026-12-01, test plan T1-T12 offline half).

Every test here runs hermetically: a fake Transport stands in for GitHub, and
the history fixtures are shaped exactly like refs/greenlane/state records. The
live halves (latency receipts, real issue posting) run from the workflows;
what is proven HERE is the logic that must never be wrong: idempotency,
classification, flake suppression, exactly-once escalation, partition
isolation, and the no-poll invariant.
"""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path

import pytest

import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from greenlane import wake  # noqa: E402
from greenlane.engine import Engine, Lane, State  # noqa: E402
from greenlane.partition import in_scope, partition_of  # noqa: E402


class FakeTransport:
    """wake.Transport in memory. fail_issues simulates GitHub errors."""

    def __init__(self, now: float = 1000.0):
        self._now = now
        self.posted: dict[int, list[str]] = {}
        self.fail_issues: set[int] = set()

    def now(self) -> float:
        return self._now

    def comments(self, issue: int) -> list[str]:
        return list(self.posted.get(issue, []))

    def post(self, issue: int, body: str) -> None:
        if issue in self.fail_issues:
            raise RuntimeError("github 502")
        self.posted.setdefault(issue, []).append(body)


def rec(
    bid: str,
    members: list[str],
    outcome: str,
    action: str = "",
    reason: str = "",
    verdict_at: float = 100.0,
    failure_id: str = "",
) -> dict:
    r = {
        "id": bid,
        "base": "a" * 12,
        "base_full": "a" * 40,
        "members": members,
        "heads": [f"{i:040d}" for i, _ in enumerate(members)],
        "outcome": outcome,
        "failure_id": failure_id,
        "started": verdict_at - 1.0,
        "verdict_at": verdict_at,
    }
    if action:
        r["action"] = action
    if reason:
        r["reason"] = reason
    return r


# -- pure helpers -------------------------------------------------------------


def test_claim_issue_parsed_from_lane_name():
    assert wake.claim_issue("lane/8875-lane-push-trailer-block") == 8875
    assert wake.claim_issue("lane/1-x") == 1
    assert wake.claim_issue("flux/image-updates") is None
    assert wake.claim_issue("lane/no-number") is None
    assert wake.claim_issue("other/8875-x") is None


def test_event_id_is_stable_ascii_and_kind_scoped():
    r = rec("b100", ["lane/42-some-work"], "landed")
    a = wake.event_id(r, "lane/42-some-work", "landed")
    b = wake.event_id(r, "lane/42-some-work", "landed")
    c = wake.event_id(r, "lane/42-some-work", "fix")
    assert a == b and a != c
    assert a.isascii() and a.startswith("b100-") and a.endswith("-landed")
    assert len(a) <= 64


@pytest.mark.parametrize(
    "outcome,action,want",
    [
        ("landed", "", "landed"),
        ("red", "parked", "fix"),
        ("red", "learned-hold", "fix"),
        ("red", "cross-main-hold", "fix"),
        ("red", "", "fix"),
        ("timeout", "parked", "fix"),
        ("land-refused", "parked", "fix"),
        ("red", "retried", None),
        ("red", "bisected", None),
        ("red", "runner-admission-hold", "infra"),
        ("main-moved", "", None),
        ("member-changed", "", None),
    ],
)
def test_classify_matrix(outcome, action, want):
    assert wake.classify(rec("b1", ["lane/1-a"], outcome, action)) == want


# -- emission ------------------------------------------------------------------


def test_emit_posts_one_wake_per_settled_lane():
    t = FakeTransport()
    ws = wake.WakeState()
    hist = [
        rec("b10", ["lane/42-a", "lane/43-b"], "landed", verdict_at=101.0),
        rec("b11", ["lane/44-c"], "red", "parked", "tests failed", 102.0),
    ]
    wake.emit(hist, ws, t)
    assert [len(b) for b in t.posted.values()] == [1, 1, 1]
    assert set(t.posted) == {42, 43, 44}
    body = t.posted[42][0]
    assert body.startswith("WAKE b10-42-a-landed")
    assert ws.counters["posted_total"] == 3
    assert ws.watermark == 102.0


def test_emit_is_idempotent_across_reruns():
    t = FakeTransport()
    ws = wake.WakeState()
    hist = [rec("b10", ["lane/42-a"], "landed", verdict_at=101.0)]
    wake.emit(hist, ws, t)
    wake.emit(hist, ws, t)  # a forced re-tick (T2)
    wake.emit(hist, ws, t)
    assert len(t.posted[42]) == 1
    # watermark suppresses re-processing; the dup counter only moves when a
    # record newer than the watermark collides with an existing marker


def test_emit_suppresses_when_marker_already_on_issue():
    t = FakeTransport()
    eid = wake.event_id(rec("b10", ["lane/42-a"], "landed"), "lane/42-a", "landed")
    t.posted[42] = [f"WAKE {eid}\n\n..."]
    ws = wake.WakeState()
    wake.emit([rec("b10", ["lane/42-a"], "landed", verdict_at=101.0)], ws, t)
    assert len(t.posted[42]) == 1
    assert ws.counters["duplicates_suppressed_total"] == 1


def test_failed_post_does_not_advance_watermark():
    t = FakeTransport()
    t.fail_issues.add(42)
    ws = wake.WakeState()
    hist = [rec("b10", ["lane/42-a"], "landed", verdict_at=101.0)]
    wake.emit(hist, ws, t)
    assert ws.watermark == 0.0  # record not settled: retried next pass
    t.fail_issues.clear()
    wake.emit(hist, ws, t)
    assert len(t.posted[42]) == 1
    assert ws.watermark == 101.0


def test_infra_hold_is_recorded_never_posted():
    t = FakeTransport()
    ws = wake.WakeState()
    hist = [rec("b10", ["lane/42-a"], "red", "runner-admission-hold", "no runner", 101.0)]
    wake.emit(hist, ws, t)
    assert t.posted == {}
    assert ws.counters["infra_wakes_suppressed_total"] == 1
    eid = wake.event_id(hist[0], "lane/42-a", "infra")
    assert ws.kinds[eid] == "infra"


def test_lane_without_claim_issue_is_counted_not_posted():
    t = FakeTransport()
    ws = wake.WakeState()
    hist = [rec("b10", ["flux/image-updates"], "landed", verdict_at=101.0)]
    wake.emit(hist, ws, t)
    assert t.posted == {}
    eid = wake.event_id(hist[0], "flux/image-updates", "landed")
    assert ws.issues[eid] == 0
    assert ws.kinds[eid] == "landed"


# -- flakiness ledger (T6) ------------------------------------------------------


def test_flake_suspect_wake_never_demands_fix_work():
    t = FakeTransport()
    ws = wake.WakeState()
    fid = "deadbeef" * 2
    hist = [
        rec(f"b{i}", [f"lane/{10 + i}-lane{i}"], "red", "parked",
            "ERR_PROXY_GREEN_SUBSTITUTION", 100.0 + i, fid)
        for i in range(wake.FLAKE_DISTINCT_LANES)
    ]
    wake.emit(hist, ws, t)
    first = t.posted[10][0]
    third = t.posted[12][0]
    assert "FIX AND REPUSH" in first  # unknown fingerprint: ordinary fix wake
    assert "SUSPECTED INFRASTRUCTURE FLAKE" in third
    assert "FIX AND REPUSH" not in third
    assert ws.counters["flake_wakes_suppressed_total"] == 1
    assert ws.flake_ledger[fid]["count"] == 3


def test_flake_threshold_by_occurrences():
    t = FakeTransport()
    ws = wake.WakeState()
    fid = "cafe" * 4
    hist = [
        rec(f"b{i}", ["lane/50-same"], "red", "parked", "flake", 100.0 + i, fid)
        for i in range(wake.FLAKE_OCCURRENCES)
    ]
    wake.emit(hist, ws, t)
    assert "SUSPECTED INFRASTRUCTURE FLAKE" in t.posted[50][-1]


# -- resume briefs (T3 content) -------------------------------------------------


def test_landed_brief_says_stand_down():
    t = FakeTransport()
    ws = wake.WakeState()
    wake.emit([rec("b7", ["lane/9-x"], "landed", verdict_at=5.0)], ws, t)
    body = t.posted[9][0]
    assert "STAND DOWN" in body and "Do not repush" in body


def test_fix_brief_carries_reason_and_debug_pack():
    t = FakeTransport()
    ws = wake.WakeState()
    wake.emit(
        [rec("b8", ["lane/9-x"], "red", "learned-hold",
              "measure must print optimus.x lines (DBG-039)", 5.0)],
        ws,
        t,
    )
    body = t.posted[9][0]
    assert "FIX AND REPUSH" in body
    assert "DBG-039" in body
    assert "docs/debugging-packs.json" in body
    assert body.isascii()


# -- sweep: exactly-once escalation (T5) ----------------------------------------


def _settled_fix(ws, t, lane="lane/9-x", at=100.0):
    wake.emit([rec("b8", [lane], "red", "parked", "broke", at)], ws, t)
    return wake.event_id(rec("b8", [], "red"), lane, "fix")


def test_sweep_escalates_overdue_unmoved_lane_once():
    t = FakeTransport(now=1000.0)
    ws = wake.WakeState()
    eid = _settled_fix(ws, t, at=100.0)
    lanes = {"lane/9-x": {"head": "0" * 40, "stamped": 50.0}}
    t.posted[9] = []  # wake post happened before failure; only escalation counts
    wake.sweep(lanes, ws, t, founder="chidziie")
    wake.sweep(lanes, ws, t, founder="chidziie")  # exactly once (T5)
    esc = [b for b in t.posted[9] if b.startswith("ESCALATION")]
    assert len(esc) == 1
    assert "@chidziie" in esc[0] and eid in esc[0]
    assert ws.counters["escalations_total"] == 1


def test_sweep_stays_quiet_when_lane_moved_or_alive():
    t = FakeTransport(now=1000.0)
    ws = wake.WakeState()
    _settled_fix(ws, t, at=100.0)
    # lane answered with a new head
    moved = {"lane/9-x": {"head": "f" * 40, "stamped": 50.0}}
    wake.sweep(moved, ws, t)
    assert not any(b.startswith("ESCALATION") for b in t.posted.get(9, []))
    # or restamped after the wake
    alive = {"lane/9-x": {"head": "0" * 40, "stamped": 500.0}}
    ws2 = wake.WakeState()
    _settled_fix(ws2, FakeTransport(), at=100.0)
    wake.sweep(alive, ws2, FakeTransport())
    assert ws2.counters["escalations_total"] == 0


def test_sweep_respects_deadline():
    t = FakeTransport(now=150.0)  # inside the 120-minute deadline
    ws = wake.WakeState()
    _settled_fix(ws, t, at=100.0)
    lanes = {"lane/9-x": {"head": "0" * 40, "stamped": 0.0}}
    wake.sweep(lanes, ws, t)
    assert ws.counters["escalations_total"] == 0


# -- partitioning (T12 offline half) --------------------------------------------


def test_partition_hash_is_stable_and_bounded():
    for n in (1, 2, 8):
        for i in range(50):
            p = partition_of(f"lane/{i}-x", n)
            assert 0 <= p < n
            assert p == partition_of(f"lane/{i}-x", n)


def test_partition_emit_isolation_300_lanes():
    lanes = [f"lane/{1000 + i}-fleet-{i}" for i in range(300)]
    hist = [rec(f"b{i}", [lanes[i]], "landed", verdict_at=100.0 + i) for i in range(300)]
    seen: dict[int, set[int]] = {}
    for k in range(8):
        t = FakeTransport()
        ws = wake.WakeState()
        wake.emit(hist, ws, t, partition=(k, 8))
        seen[k] = set(t.posted)
        for issue in t.posted:
            assert partition_of(f"lane/{issue}-fleet-{issue - 1000}", 8) == k
    union = set().union(*seen.values())
    assert union == {1000 + i for i in range(300)}  # nothing lost
    for a in range(8):
        for b in range(a + 1, 8):
            assert not (seen[a] & seen[b])  # nothing posted twice


def test_in_scope_validation():
    assert in_scope("lane/1-x", None)
    with pytest.raises(ValueError):
        in_scope("lane/1-x", (2, 2))


# -- engine seam ----------------------------------------------------------------


class _StubBackend:
    """The Backend protocol, minimal: every lane rebases clean, claims pass."""

    def __init__(self):
        self.candidates: list[tuple[str, str]] = []

    def now(self) -> float:
        return 1.0

    def main(self) -> str:
        return "m" * 40

    def rebase(self, head, onto, lane=""):
        return f"{head}-on-{onto[:4]}"

    def unclaimed(self, head, base) -> str:
        return ""

    def report(self, lane, head, status, reason) -> None:
        pass

    def push_candidate(self, batch_id, tip) -> None:
        self.candidates.append((batch_id, tip))

    def push_head(self, lane, sha) -> None:
        pass


def _state_with(names):
    s = State()
    for i, n in enumerate(names, 1):
        s.lanes[n] = Lane(name=n, head=f"{i:040d}", seq=i)
    return s


def test_engine_partition_forms_batches_only_from_its_slice():
    names = [f"lane/{i}-p" for i in range(40)]
    st = _state_with(names)
    eng = Engine(_StubBackend(), st, partition=(0, 4))
    eng._start_batch()
    assert st.batch is not None
    members = [m[0] for m in st.batch.members]
    assert members  # the slice is non-empty for 40 lanes
    assert all(partition_of(n, 4) == 0 for n in members)


def test_engine_unpartitioned_is_unchanged():
    names = [f"lane/{i}-u" for i in range(5)]
    st = _state_with(names)
    eng = Engine(_StubBackend(), st)
    eng._start_batch()
    assert {m[0] for m in st.batch.members} == set(names)


def test_engine_partition_validation():
    with pytest.raises(ValueError):
        Engine(_StubBackend(), State(), partition=(3, 2))


# -- invariants -----------------------------------------------------------------


def test_no_poll_invariant_ast():
    """T4: the wake layer may never contain a polling primitive."""
    src = (ROOT / "greenlane/wake.py").read_text()
    tree = ast.parse(src)
    for node in ast.walk(tree):
        if isinstance(node, ast.While) and isinstance(node.test, ast.Constant):
            pytest.fail("wake.py contains a while-loop wait")
        if isinstance(node, ast.Attribute) and node.attr == "sleep":
            pytest.fail("wake.py contains a sleep")
        if isinstance(node, ast.Name) and node.id == "schedule":
            pytest.fail("wake.py references a scheduler")
    assert "schedule:" not in (ROOT / ".github/workflows/greenlane-wake.yml").read_text()


def test_metrics_are_machine_readable():
    lines = wake._metrics(wake.WakeState())
    assert len(lines) == 6
    for line in lines:
        assert re.fullmatch(r"optimus\.greenlane\.[a-z_]+=\d+(\.\d+)?", line), line


def test_wake_state_round_trip_and_rings_bounded():
    ws = wake.WakeState()
    for i in range(wake.POSTED_KEEP + 50):
        ws.posted[f"e{i}"] = float(i)
        ws.kinds[f"e{i}"] = "fix"
        ws.lanes[f"e{i}"] = "lane/1-x"
        ws.heads[f"e{i}"] = "h"
        ws.issues[f"e{i}"] = 1
    text = ws.to_json()
    ws2 = wake.WakeState.from_json(text)
    assert len(ws2.posted) == wake.POSTED_KEEP
    assert json.loads(text)["counters"]["posted_total"] == 0


def test_cli_refuses_partitioned_ticks():
    src = (ROOT / "bin/idp-greenlane").read_text()
    assert "GREENLANE_PARTITIONS" in src
    assert "sharded state refs" in src  # the honest refusal, not a silent race


def test_workflow_has_no_polling_triggers():
    wf = (ROOT / ".github/workflows/greenlane-wake.yml").read_text()
    uncommented = "\n".join(
        l for l in wf.splitlines() if not l.lstrip().startswith("#")
    )
    assert "workflow_run:" in uncommented
    assert "schedule:" not in uncommented
    assert "concurrency:" in uncommented
