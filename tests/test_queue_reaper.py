"""bin/idp-queue-reaper: the queue batches itself, and never touches what must run."""

from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path

GATE = str(Path(__file__).resolve().parents[1] / "bin" / "idp-queue-reaper")
spec = spec_from_loader("queue_reaper", SourceFileLoader("queue_reaper", GATE))
reaper = module_from_spec(spec)
spec.loader.exec_module(reaper)

NOW = 1_796_400_000.0  # 2026-12-04


def run(i, wf, branch, at, name="ci", status="queued"):
    return {
        "id": i,
        "workflow_id": wf,
        "head_branch": branch,
        "created_at": at,
        "name": name,
        "status": status,
    }


def ids(decisions):
    return sorted(r["id"] for r, _ in decisions)


def test_older_duplicate_on_the_same_branch_is_cancelled_newest_kept():
    runs = [
        run(1, 10, "lane/a", "2026-12-04T06:00:00Z"),
        run(2, 10, "lane/a", "2026-12-04T07:00:00Z"),
    ]
    assert ids(reaper.decide(runs, NOW)) == [1]


def test_different_workflows_or_branches_are_not_duplicates():
    runs = [
        run(1, 10, "lane/a", "2026-12-04T06:00:00Z"),
        run(2, 11, "lane/a", "2026-12-04T06:00:00Z"),
        run(3, 10, "lane/b", "2026-12-04T06:00:00Z"),
    ]
    assert reaper.decide(runs, NOW) == []


def test_stale_and_retired_are_cancelled():
    runs = [
        run(1, 10, "lane/a", "2026-09-13T08:43:23Z"),
        run(2, 12, "lane/b", "2026-12-04T07:00:00Z", name="greenlane"),
    ]
    assert ids(reaper.decide(runs, NOW)) == [1, 2]


def test_main_gates_are_never_cancelled_for_being_superseded():
    runs = [
        run(1, 10, "main", "2026-12-04T06:00:00Z"),
        run(2, 10, "main", "2026-12-04T07:00:00Z"),
    ]
    assert reaper.decide(runs, NOW) == []


def test_main_reactors_batch_to_their_newest_run():
    runs = [
        run(1, 20, "main", "2026-12-04T06:00:00Z", name="deploy-when-green"),
        run(2, 20, "main", "2026-12-04T07:00:00Z", name="deploy-when-green"),
    ]
    assert ids(reaper.decide(runs, NOW)) == [1]


def test_a_run_queued_over_a_day_is_dead_even_on_main():
    runs = [run(1, 10, "main", "2026-09-13T08:43:23Z", name="verdict-signoz")]
    assert ids(reaper.decide(runs, NOW)) == [1]


def test_only_queued_runs_count():
    runs = [
        run(3, 10, "lane/a", "2026-12-04T06:00:00Z", status="in_progress"),
        run(4, 10, "lane/a", "2026-12-04T07:00:00Z"),
    ]
    assert reaper.decide(runs, NOW) == []


def test_every_decision_carries_its_reason():
    runs = [
        run(1, 10, "lane/a", "2026-12-04T06:00:00Z"),
        run(2, 10, "lane/a", "2026-12-04T07:00:00Z"),
    ]
    [(_, reason)] = reaper.decide(runs, NOW)
    assert reason == "superseded by run 2"


# Optimus measure (catalog/optimus-metrics.json: delivery.queue_reaper_wrong_verdicts). Each
# scenario is one run the reaper must cancel or keep; the measure prints how many it gets wrong.
# 0 is the target; cancelling a main gate, a branch's newest run or a started run counts as wrong.
SCENARIOS = (
    (
        "older lane duplicate",
        [
            run(1, 10, "lane/a", "2026-12-04T06:00:00Z"),
            run(2, 10, "lane/a", "2026-12-04T07:00:00Z"),
        ],
        {1},
    ),
    (
        "main gate superseded",
        [
            run(1, 10, "main", "2026-12-04T06:00:00Z"),
            run(2, 10, "main", "2026-12-04T07:00:00Z"),
        ],
        set(),
    ),
    (
        "main reactor superseded",
        [
            run(1, 20, "main", "2026-12-04T06:00:00Z", name="deploy-when-green"),
            run(2, 20, "main", "2026-12-04T07:00:00Z", name="deploy-when-green"),
        ],
        {1},
    ),
    (
        "started run",
        [
            run(3, 10, "lane/a", "2026-12-04T06:00:00Z", status="in_progress"),
            run(4, 10, "lane/a", "2026-12-04T07:00:00Z"),
        ],
        set(),
    ),
    ("queued over a day", [run(1, 10, "lane/x", "2026-09-13T08:43:23Z")], {1}),
    (
        "retired workflow",
        [run(2, 12, "lane/b", "2026-12-04T07:00:00Z", name="greenlane")],
        {2},
    ),
)


def test_optimus_scenarios_are_all_right():
    assert _wrong() == 0


def _wrong() -> int:
    return sum(
        {r["id"] for r, _ in reaper.decide(runs, NOW)} != want
        for _, runs, want in SCENARIOS
    )


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(f"optimus.delivery.queue_reaper_wrong_verdicts={_wrong()}")
