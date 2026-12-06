"""bin/idp-queue-reaper: the queue batches itself, and never touches what must run."""

from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path

GATE = str(Path(__file__).resolve().parents[1] / "bin" / "idp-queue-reaper")
spec = spec_from_loader("queue_reaper", SourceFileLoader("queue_reaper", GATE))
reaper = module_from_spec(spec)
spec.loader.exec_module(reaper)

NOW = 1_796_400_000.0


def run(i, **extra):
    return {
        "id": i,
        "workflow_id": 7,
        "name": "lightspeed-land",
        "head_branch": "main",
        "event": "workflow_run",
        "created_at": f"2026-12-06T00:00:0{i}Z",
        "status": "queued",
        **extra,
    }


SCENARIOS = [
    ([run(1), run(2)], {1}),
    ([run(1)], set()),
    ([run(1), run(2, workflow_id=8)], set()),
]
for extra in [
    {"name": "ci"},
    {"name": "security-scan"},
    {"name": "estate-live-state-release"},
    {"name": "greenlane"},
    {"head_branch": "lane/x"},
    {"event": "workflow_dispatch"},
    {"event": "push"},
    {"status": "in_progress"},
]:
    SCENARIOS.append(([run(1, **extra), run(2, **extra)], set()))


def _wrong() -> int:
    return sum(
        {r["id"] for r, _ in reaper.decide(runs, NOW)} != want
        for runs, want in SCENARIOS
    )


def test_optimus_scenarios_are_all_right():
    assert _wrong() == 0


def test_job_evidence_refusal():
    for jobs in [
        None,
        {},
        {"total_count": 2, "jobs": []},
        {"total_count": 1, "jobs": [{"status": "completed"}]},
        {"total_count": 1, "jobs": [{"status": "in_progress"}]},
        {"total_count": 1, "jobs": [{"status": "queued", "started_at": "now"}]},
    ]:
        assert not reaper.can_cancel(run(1), jobs, run(2))


def test_preflight():
    assert reaper.can_cancel(
        run(1), {"total_count": 1, "jobs": [{"status": "queued"}]}, run(2)
    )
    assert not reaper.can_cancel(
        run(1), {"total_count": 0, "jobs": []}, run(2, status="cancelled")
    )


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(f"optimus.delivery.queue_reaper_wrong_verdicts={_wrong()}")


def test_reaper_is_not_triggered_by_each_push():
    workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/queue-reaper.yml").read_text()
    trigger = workflow.split("on:\n", 1)[1].split("permissions:", 1)[0]
    assert "push:" not in trigger
    assert "schedule:" in trigger and "workflow_dispatch:" in trigger
    assert "cancel-in-progress: false" in workflow


def test_lightspeed_driver_only_allocates_for_pr_wakes_or_explicit_dispatch():
    root = Path(__file__).resolve().parents[1]
    source = (root / ".github/workflows/lightspeed-land.yml").read_text()
    assert "branches-ignore: [main, 'queue/**', 'ls-scratch/**']" in source
    assert "github.event.workflow_run.event == 'pull_request'" in source
    assert "repository_dispatch:" in source and "workflow_dispatch:" in source


def test_lightspeed_release_reclaims_both_ephemeral_credentials():
    root = Path(__file__).resolve().parents[1]
    source = (root / ".github/workflows/lightspeed-promoter-release.yml").read_text()
    assert 'echo "probe_id=$probe_id" >> "$GITHUB_OUTPUT"' in source
    assert 'echo "token_id=$token_id" >> "$GITHUB_OUTPUT"' in source
    cleanup = source.split("- name: Reclaim ephemeral Cloudflare credentials", 1)[1]
    assert "if: always()" in cleanup
    assert 'revoke "$PROBE_ID"' in cleanup
    assert 'revoke "$TOKEN_ID"' in cleanup
    assert '.success == true' in cleanup


def test_landing_controllers_bind_actuation_to_observed_head():
    root = Path(__file__).resolve().parents[1]
    for filename in ("deploy-when-green.yml", "merge-when-green.yml"):
        source = (root / ".github/workflows" / filename).read_text()
        assert "headRefOid" in source
        assert "--match-head-commit" in source
        assert 'expected_head_sha="$head"' in source
        assert 'refreshed=$((refreshed + 1))' in source


def test_unrelated_main_completions_do_not_allocate_landing_or_seal_jobs():
    root = Path(__file__).resolve().parents[1]
    for filename in ("deploy-when-green.yml", "founder-seal-request.yml"):
        source = (root / ".github/workflows" / filename).read_text()
        assert "branches-ignore: [main, 'queue/**', 'ls-scratch/**']" in source


def test_test_selection_scans_literal_patterns_as_one_union():
    source = (Path(__file__).resolve().parents[1] / "bin/idp-tests-for").read_text()
    assert source.count("grep -rlF --include='*.py'") == 1
    assert '-f "$patterns"' in source
    assert "count[$NF]==1" in source
    assert "TESTS_FOR_ALL" in source
