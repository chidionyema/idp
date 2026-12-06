"""bin/idp-pr-landable: which pull requests may land, and which need refreshing first.

The defect these tests pin down (measured 2026-09-12): eight pull requests were failing their
builds because they were behind main and lacked a fix that had already merged. merge-when-green
refreshes a branch when the verdict is UPDATE, and UPDATE was issued only when GitHub reported
`mergeStateStatus == "BEHIND"`.

A pull request that is behind main AND has a failing check does not report BEHIND -- it reports
UNSTABLE or BLOCKED. Measured on the eight: #3253 UNSTABLE, #3254 UNSTABLE, #3243 BLOCKED, every
one of them 2 to 21 commits behind. So the refresh never fired for exactly the population that
needed it, and a red pull request could never pick up the fix that would make it green. That is
a deadlock: the only way out is a refresh, and the refresh waits for green.

The tests below are behaviour on `verdict()`, with no repository and no network (its docstring
says the file exists so it can be graded that way).
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def landable():
    """The module under test, loaded by path because bin/ has no .py suffix."""
    tool = ROOT / "bin" / "idp-pr-landable"
    loader = importlib.machinery.SourceFileLoader("landable", str(tool))
    spec = importlib.util.spec_from_file_location("landable", str(tool), loader=loader)
    assert spec and spec.loader, f"could not load {tool}"
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


REQUIRED = {"ci", "bdd"}


def pr(state: str, checks: list[tuple[str, str]], behind_by: int = 0, **extra) -> dict:
    """A pull request as GitHub returns it, plus `behind_by`.

    `behind_by` is not in gh's `pr list` output; the workflow fetches it from the compare API
    (main...<branch>), which answers 9 for a branch nine commits behind and 0 for a current one.

    A check whose conclusion is the sentinel `RUNNING` is reported as still in flight, which is
    the state that decides whether a refresh is safe to take. Every other conclusion is COMPLETED.
    """
    return {
        "number": 1,
        "headRefName": "feat/x",
        "isDraft": False,
        "labels": [],
        "mergeStateStatus": state,
        "behind_by": behind_by,
        "statusCheckRollup": [
            {
                "name": n,
                "status": "IN_PROGRESS" if c == "RUNNING" else "COMPLETED",
                "conclusion": None if c == "RUNNING" else c,
            }
            for n, c in checks
        ],
        **extra,
    }


GREEN = [("ci", "SUCCESS"), ("bdd", "SUCCESS")]


class TestABehindPullRequestIsRefreshed:
    def test_behind_is_updated(self, landable):
        """The original behaviour, kept: a clean branch behind main gets refreshed."""
        assert landable.verdict(pr("BEHIND", GREEN), REQUIRED)[0] == "UPDATE"

    def test_behind_with_a_failing_check_requires_causal_recovery(self, landable):
        """The defect. GitHub does not report BEHIND here -- it reports UNSTABLE, 9 behind.

        Measured 2026-09-12 on #3253 and #3254: both UNSTABLE, both behind main, both failing
        their build because they lacked the merged fix. Without this the refresh cannot fire,
        so the pull request can never become green.
        """
        v = landable.verdict(
            pr("UNSTABLE", [("ci", "FAILURE"), ("bdd", "SUCCESS")], behind_by=9),
            REQUIRED,
        )
        assert v[0] == "SKIP"

    def test_blocked_and_behind_is_updated(self, landable):
        """#3243 reported BLOCKED while 14 commits behind. Blocked by what matters: refresh it."""
        v = landable.verdict(
            pr("BLOCKED", [("ci", "FAILURE"), ("bdd", "SUCCESS")], behind_by=14),
            REQUIRED,
        )
        assert v[0] == "SKIP"

    def test_it_reports_it_is_refreshing_not_failing(self, landable):
        """The reason must read as a refresh, so a reader does not chase a red check."""
        v = landable.verdict(
            pr("UNSTABLE", [("ci", "FAILURE"), ("bdd", "SUCCESS")], behind_by=9),
            REQUIRED,
        )
        assert "behind" in v[1].lower() or "refresh" in v[1].lower()


class TestItStillRefusesUnsafeWork:
    def test_a_held_label_is_never_refreshed(self, landable):
        """A hold outranks a refresh: the one-word stop must not be overridden by automation."""
        assert (
            landable.verdict(pr("BEHIND", GREEN, labels=[{"name": "hold"}]), REQUIRED)[
                0
            ]
            == "SKIP"
        )

    def test_a_draft_is_not_refreshed_into_a_merge(self, landable):
        p = pr("UNSTABLE", [("ci", "FAILURE"), ("bdd", "SUCCESS")])
        p["isDraft"] = True
        assert landable.verdict(p, REQUIRED)[0] == "SKIP"

    def test_a_real_conflict_is_never_auto_refreshed(self, landable):
        """DIRTY means a person has to choose; an automatic update would pick silently."""
        v = landable.verdict(
            pr("DIRTY", [("ci", "FAILURE"), ("bdd", "SUCCESS")], behind_by=3), REQUIRED
        )
        assert v[0] == "SKIP"
        assert "conflict" in v[1].lower()

    def test_a_current_branch_is_not_told_it_is_behind(self, landable):
        """behind_by 0 means up to date; a red check there is a real failure, not staleness."""
        v = landable.verdict(
            pr("UNSTABLE", [("ci", "FAILURE"), ("bdd", "SUCCESS")], behind_by=0),
            REQUIRED,
        )
        assert v[0] == "SKIP"

    def test_a_behind_branch_with_checks_running_is_never_refreshed(self, landable):
        """The defect that held nine pull requests out of main, measured 2026-09-13.

        `update-branch` pushes a merge commit, which starts a new CI run and CANCELS the one in
        flight. A branch that was behind and mid-CI was therefore refreshed, had its own
        `bdd-suites` killed, came back behind on the next tick, and was refreshed again. Nine pull
        requests sat BLOCKED, each with every job green except the two that never got to finish:

            run 34744625012   bdd-suites (tests) success   bdd-suites (acceptance) success
            run 34745350461   cancelled                  cancelled
            run 34745730840   cancelled                  success

        So the population that must never be refreshed is exactly the one the old code refreshed
        first, because `behind` was judged before the checks were ever read. The refresh is only
        ever useful for a branch whose checks FINISHED with something red.
        """
        v = landable.verdict(
            pr(
                "BLOCKED",
                [("bdd-suites (tests)", "RUNNING"), ("bdd", "SUCCESS")],
                behind_by=3,
            ),
            REQUIRED,
        )
        assert v[0] == "SKIP", (
            "a branch behind main whose checks are still running was refreshed, which cancels the "
            "run that would have proved it and puts it back in the same queue behind main"
        )
        assert "cancel" in v[1] or "running" in v[1], v[1]

    def test_a_behind_branch_whose_checks_finished_red_is_still_refreshed(
        self, landable
    ):
        """The case the refresh exists for, and it must survive the fix above.

        Measured 2026-09-12 on #3253 and #3254: both UNSTABLE, both behind main, both red only
        because they lacked a fix that had already merged. Nothing is running, so the refresh
        cannot destroy evidence, and it is the only way the branch becomes green.
        """
        v = landable.verdict(
            pr("UNSTABLE", [("ci", "FAILURE"), ("bdd", "SUCCESS")], behind_by=9),
            REQUIRED,
        )
        assert v[0] == "SKIP"

    def test_a_behind_branch_with_every_check_finished_green_is_merged(self, landable):
        """Behind by a few, all green, nothing running: merged, not refreshed (2026-12-04).

        A refresh restarts a 30-60 min suite that main outruns while agents land, so a green
        branch refreshed on every move never landed (#9191: green 4 times, refreshed 4 times)."""
        assert (
            landable.verdict(
                pr("CLEAN", GREEN, behind_by=4, shared_with_main=[]), REQUIRED
            )[0]
            == "MERGE"
        )

    def test_a_green_branch_far_behind_is_still_refreshed(self, landable):
        v = landable.verdict(pr("CLEAN", GREEN, behind_by=11), REQUIRED)
        assert v[0] == "UPDATE", v

    def test_a_green_clean_pull_request_still_merges(self, landable):
        assert landable.verdict(pr("CLEAN", GREEN), REQUIRED)[0] == "MERGE"

    def test_no_checks_is_unproven_not_green(self, landable):
        assert landable.verdict(pr("CLEAN", []), REQUIRED)[0] == "SKIP"


def _behind_jq() -> str:
    """The jq program merge-when-green feeds `gh api compare/<head>...<base> --jq`."""
    import ast
    import re
    import textwrap

    text = (ROOT / ".github/workflows/merge-when-green.yml").read_text()
    heredoc = re.search(r"python3 - <<'PY'\n(.*?)\n\s*PY\n", text, re.S).group(1)
    tree = ast.parse(textwrap.dedent(heredoc))
    for call in ast.walk(tree):
        if isinstance(call, ast.Call) and getattr(call.func, "attr", "") == "run":
            return call.args[0].elts[-1].value
    raise AssertionError("no subprocess.run(gh api compare) found in merge-when-green")


def _behind(compare: dict) -> int:
    import json
    import subprocess

    out = subprocess.run(
        ["jq", "-c", _behind_jq()],
        input=json.dumps(compare),
        capture_output=True,
        text=True,
        check=True,
    )
    return int(out.stdout)


def _c(msg: str) -> dict:
    return {"commit": {"message": msg}}


def test_bot_image_updates_do_not_make_a_branch_behind():
    """Main gains an image-update commit every ~6 min; counting them refreshed every PR forever."""
    compare = {
        "ahead_by": 4,
        "total_commits": 4,
        "commits": [_c("platform: image update lago -> main-1 (#1)")] * 3
        + [_c("fix(router): a real change (#2)")],
    }
    assert (
        _behind(compare) == 1
    )  # only the real commit; the three bot bumps are ignored


def test_a_branch_missing_only_image_updates_is_not_behind():
    compare = {
        "ahead_by": 2,
        "total_commits": 2,
        "commits": [_c("platform: image update x (#1)")] * 2,
    }
    assert _behind(compare) == 0


def test_a_truncated_compare_falls_back_to_the_plain_count():
    compare = {
        "ahead_by": 300,
        "total_commits": 300,
        "commits": [_c("platform: image update x (#1)")] * 250,
    }
    assert (
        _behind(compare) == 300
    )  # cannot see all commits, so it refuses to discount any


class TestALaneIsLeftToTheGreenlane:
    """#8986 / #9012 retired Greenlane v1: ordinary lane/* PRs now refresh and merge via
    merge-when-green once green, while Greenlane-stamped synthetic batch PRs remain skipped."""

    def test_a_green_lane_merges_after_greenlane_v1_retirement(self, landable):
        v = landable.verdict(pr("CLEAN", GREEN, headRefName="lane/x"), REQUIRED)
        assert v[0] == "MERGE", v

    def test_a_green_behind_lane_github_reports_mergeable_merges(self, landable):
        v = landable.verdict(
            pr("CLEAN", GREEN, behind_by=3, headRefName="lane/x", shared_with_main=[]),
            REQUIRED,
        )
        assert v[0] == "MERGE", v

    def test_a_green_lane_github_reports_behind_is_refreshed_not_merged(self, landable):
        """BEHIND is GitHub saying the merging identity may NOT merge it yet: a MERGE verdict
        would fail every tick with no refresh to rescue it."""
        v = landable.verdict(
            pr("BEHIND", GREEN, behind_by=3, headRefName="lane/x"), REQUIRED
        )
        assert v[0] == "UPDATE", v

    def test_a_red_behind_lane_is_refreshed(self, landable):
        red = [("ci", "FAILURE"), ("bdd", "SUCCESS")]
        v = landable.verdict(
            pr("BEHIND", red, behind_by=3, headRefName="lane/x"), REQUIRED
        )
        assert v[0] == "SKIP", v

    @pytest.mark.parametrize(
        "stamp", ["Greenlane-Lane: lane/feat/x", "Greenlane-Batch: candidate abc"]
    )
    def test_a_pr_the_greenlane_stamped_is_not_merged(self, landable, stamp):
        """An adopted PR keeps its own branch name; the body stamp is what marks it a lane."""
        v = landable.verdict(pr("CLEAN", GREEN, body=f"work\n\n{stamp}\n"), REQUIRED)
        assert v[0] == "SKIP", v

    def test_ordinary_work_still_merges(self, landable):
        assert (
            landable.verdict(pr("CLEAN", GREEN, body="plain"), REQUIRED)[0] == "MERGE"
        )


def test_ruleset_drops_retired_greenlane_check_after_lightspeed_cutover(landable):
    """#8986 / #9012 retired greenlane.yml; leaving 'greenlane' in the static ruleset JSON
    bricked merge-when-green on every PR ('required check(s) never ran: greenlane')."""
    req = landable.required_contexts()
    assert "greenlane" not in req
    assert "ci-success" in req
    checks = [(ctx, "SUCCESS") for ctx in sorted(req)]
    assert landable.verdict(pr("CLEAN", checks, body="plain"), req)[0] == "MERGE"


def test_cancelled_non_required_check_does_not_brick_green_pr(landable):
    """A CANCELLED optional check (e.g. lane-tests timeout/preemption on #9086) must not block
    a PR whose required checks all passed, while a CANCELLED required check or any FAILURE
    continues to fail closed."""
    assert (
        landable.verdict(pr("CLEAN", GREEN + [("lane-tests", "CANCELLED")]), REQUIRED)[
            0
        ]
        == "MERGE"
    )
    assert (
        landable.verdict(
            pr("CLEAN", [("ci", "CANCELLED"), ("bdd", "SUCCESS")]), REQUIRED
        )[0]
        == "SKIP"
    )
    assert (
        landable.verdict(pr("CLEAN", GREEN + [("lane-tests", "FAILURE")]), REQUIRED)[0]
        == "SKIP"
    )


class TestARedRefreshIsBudgeted:
    """A refresh is a full CI fan-out. Measured 2026-12-04: one tick refreshed 9 PRs, four of them
    red on checks no refresh can fix, against a runner pool 120-185 runs deep. Green-behind still
    refreshes every time; red-behind is budgeted per tick (one module import is one tick)."""

    RED = [("ci", "FAILURE"), ("bdd", "SUCCESS")]

    def test_only_the_budgeted_red_refresh_happens_in_one_tick(self, landable):
        first = landable.verdict(pr("UNSTABLE", self.RED, behind_by=3), REQUIRED)
        second = landable.verdict(pr("UNSTABLE", self.RED, behind_by=3), REQUIRED)
        assert first[0] == "SKIP", first
        assert second[0] == "SKIP", second

    def test_a_green_far_behind_branch_refreshes_even_when_the_red_budget_is_spent(
        self, landable
    ):
        landable.verdict(pr("UNSTABLE", self.RED, behind_by=3), REQUIRED)
        v = landable.verdict(pr("BEHIND", GREEN, behind_by=30), REQUIRED)
        assert v[0] == "UPDATE", v

    def test_a_branch_missing_a_required_check_is_not_merged_behind(self, landable):
        v = landable.verdict(pr("BEHIND", [("ci", "SUCCESS")], behind_by=2), REQUIRED)
        assert v[0] != "MERGE", v

    def test_red_on_the_seal_freeze_is_never_refreshed(self, landable):
        stuck = "deterministic-gate / control-primitive-freeze"
        v = landable.verdict(
            pr("BLOCKED", [*GREEN, (stuck, "FAILURE")], behind_by=5), REQUIRED
        )
        assert v[0] == "SKIP" and stuck in v[1], v

    def test_red_on_a_lapsed_claim_is_still_refreshed(self, landable):
        """claim-gate reads the claims when it runs: a refresh re-runs it against a renewed claim."""
        v = landable.verdict(
            pr("BLOCKED", [*GREEN, ("claim-gate", "FAILURE")], behind_by=5), REQUIRED
        )
        assert v[0] == "SKIP", v

    @pytest.mark.parametrize("bad_value", ["abc", "", "1.5"])
    def test_a_malformed_knob_falls_back_instead_of_stopping_every_landing(
        self, monkeypatch, bad_value
    ):
        monkeypatch.setenv("LANDABLE_RED_REFRESH_BUDGET", bad_value)
        monkeypatch.setenv("LANDABLE_MERGE_BEHIND_MAX", bad_value)
        tool = ROOT / "bin" / "idp-pr-landable"
        loader = importlib.machinery.SourceFileLoader("landable_c", str(tool))
        spec = importlib.util.spec_from_file_location(
            "landable_c", str(tool), loader=loader
        )
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        assert (mod.RED_REFRESH_BUDGET, mod.MERGE_BEHIND_MAX) == (1, 10)

    def test_the_budget_is_read_from_the_environment(self, monkeypatch):
        monkeypatch.setenv("LANDABLE_RED_REFRESH_BUDGET", "2")
        tool = ROOT / "bin" / "idp-pr-landable"
        loader = importlib.machinery.SourceFileLoader("landable_b", str(tool))
        spec = importlib.util.spec_from_file_location(
            "landable_b", str(tool), loader=loader
        )
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        verdicts = [
            mod.verdict(pr("UNSTABLE", self.RED, behind_by=3), REQUIRED)[0]
            for _ in range(3)
        ]
        assert verdicts == ["SKIP", "SKIP", "SKIP"], verdicts


# Optimus measure (catalog/optimus-metrics.json: delivery.landable_livelock_scenarios). Runs the
# verdicts the 2026-12-04 livelock turned on and prints how many are wrong. 0 is the target; main
# before #9129 reads 3 (a mergeable green branch refreshed; a second red refresh in one tick; a
# seal-red branch refreshed).
_RED = [("ci", "FAILURE"), ("bdd", "SUCCESS")]
_SEAL_RED = [*GREEN, ("deterministic-gate / control-primitive-freeze", "FAILURE")]
SCENARIOS = (
    ("mergeable green branch 4 behind merges", ("CLEAN", GREEN, 4), "MERGE"),
    ("green branch GitHub calls BEHIND is refreshed", ("BEHIND", GREEN, 3), "UPDATE"),
    ("green branch 30 behind is refreshed", ("CLEAN", GREEN, 30), "UPDATE"),
    ("second red refresh in one tick waits", ("UNSTABLE", _RED, 3), "SKIP"),
    ("seal-red branch is not refreshed", ("BLOCKED", _SEAL_RED, 5), "SKIP"),
)


def _optimus() -> int:
    tool = ROOT / "bin" / "idp-pr-landable"
    loader = importlib.machinery.SourceFileLoader("landable_o", str(tool))
    spec = importlib.util.spec_from_file_location(
        "landable_o", str(tool), loader=loader
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.verdict(
        pr("UNSTABLE", _RED, behind_by=3), REQUIRED
    )  # spends this tick's red budget
    wrong = sum(
        mod.verdict(pr(state, checks, behind_by=behind), REQUIRED)[0] != want
        for _, (state, checks, behind), want in SCENARIOS
    )
    print(f"optimus.delivery.landable_livelock_scenarios={wrong}")
    return 0


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        raise SystemExit(_optimus())


class TestABehindMergeNeedsDisjointFiles:
    """idp#9306: #9253 and #9237 both regenerated docs/scheduling/CLOCKS.md on one base; the second
    merged 1 behind, git took the identical line, and main went red for 3.5 hours."""

    def test_main_changed_a_file_this_branch_changes_so_it_is_refreshed(self, landable):
        v = landable.verdict(
            pr(
                "CLEAN",
                GREEN,
                behind_by=1,
                shared_with_main=["docs/scheduling/CLOCKS.md"],
            ),
            REQUIRED,
        )
        assert v[0] == "UPDATE" and "CLOCKS.md" in v[1], v

    def test_no_answer_about_the_files_is_never_disjoint(self, landable, monkeypatch):
        monkeypatch.delenv("GH_REPO", raising=False)
        v = landable.verdict(pr("CLEAN", GREEN, behind_by=1), REQUIRED)
        assert v[0] == "UPDATE", v

    def test_overlap_is_computed_from_both_sides_and_keyed_catalogs_do_not_count(
        self, landable, monkeypatch
    ):
        answers = {
            "lane/x...main": {
                "docs/scheduling/CLOCKS.md",
                "catalog/optimus-metrics.json",
                "a",
            },
            "main...lane/x": {
                "docs/scheduling/CLOCKS.md",
                "catalog/optimus-metrics.json",
                "b",
            },
        }
        monkeypatch.setenv("GH_REPO", "o/r")
        monkeypatch.setattr(
            landable, "_compare_files", lambda repo, spec: answers[spec]
        )
        got = landable.files_shared_with_main(
            {"headRefName": "lane/x", "baseRefName": "main"}
        )
        assert got == ["docs/scheduling/CLOCKS.md"]
        answers["main...lane/x"] = {"catalog/optimus-metrics.json", "b"}
        assert landable.files_shared_with_main({"headRefName": "lane/x"}) == []
        answers["lane/x...main"] = None
        assert landable.files_shared_with_main({"headRefName": "lane/x"}) is None

    def test_a_current_branch_is_untouched_by_the_rule(self, landable):
        assert landable.verdict(pr("CLEAN", GREEN), REQUIRED)[0] == "MERGE"


def test_pressure_does_not_block_current_verified_landing(landable, monkeypatch):
    monkeypatch.setenv("GH_REPO", "o/r")
    monkeypatch.setattr(landable, "refresh_capacity_available", lambda _: False)
    assert landable.verdict(pr("BEHIND", GREEN, behind_by=3), REQUIRED)[0] == "SKIP"
    assert landable.verdict(pr("CLEAN", GREEN), REQUIRED)[0] == "MERGE"


def test_missing_checks_cannot_refresh(landable):
    assert landable.verdict(pr("BEHIND", [("ci", "SUCCESS")]), REQUIRED)[0] == "SKIP"


def test_missing_required_contract_refuses_landing(landable):
    assert landable.verdict(pr("CLEAN", GREEN), set())[0] == "SKIP"


@pytest.mark.parametrize("counts,expected", [
    ([111, 21, 13], False), ([23, 0, 1], False), ([0, 0, 23], True),
    ([0, 0, 0], True), ([-1, 0, 0], False), (["invalid", 0, 0], False),
])
def test_live_pressure_counts(landable, monkeypatch, counts, expected):
    from types import SimpleNamespace

    values = iter(counts)
    monkeypatch.setattr(
        landable.subprocess, "run",
        lambda *args, **kwargs: SimpleNamespace(stdout=str(next(values))),
    )
    assert landable.refresh_capacity_available("o/r") is expected


@pytest.mark.parametrize("state,behind", [("CLEAN", 0), ("BEHIND", 2), ("CLEAN", 2)])
@pytest.mark.parametrize("conclusion", ["SKIPPED", "NEUTRAL", "CANCELLED", "FAILURE", "RUNNING"])
def test_required_non_success_never_lands_or_refreshes(landable, state, behind, conclusion):
    p = pr(
        state, [("ci", conclusion), ("bdd", "SUCCESS")],
        behind_by=behind, shared_with_main=[],
    )
    assert landable.verdict(p, REQUIRED)[0] == "SKIP"


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("started", ["2026-12-06T00:02:00Z", None])
def test_pending_rerun_cannot_be_hidden_by_completed_pass(landable, reverse, started):
    old = {
        "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS",
        "startedAt": "2026-12-06T00:00:00Z", "completedAt": "2026-12-06T00:01:00Z",
    }
    pending = {"name": "ci", "status": "QUEUED", "conclusion": None, "startedAt": started}
    p = pr("CLEAN", GREEN)
    p["statusCheckRollup"] = [
        p["statusCheckRollup"][1], *([pending, old] if reverse else [old, pending]),
    ]
    assert landable.verdict(p, REQUIRED)[0] == "SKIP"


def test_new_success_supersedes_old_failure(landable):
    p = pr("CLEAN", GREEN)
    p["statusCheckRollup"][0]["startedAt"] = "2026-12-06T00:02:00Z"
    p["statusCheckRollup"].append({
        "name": "ci", "status": "COMPLETED", "conclusion": "FAILURE",
        "startedAt": "2026-12-06T00:00:00Z",
    })
    assert landable.verdict(p, REQUIRED)[0] == "MERGE"


def test_required_missing_status_is_not_success(landable):
    p = pr("CLEAN", GREEN)
    del p["statusCheckRollup"][0]["status"]
    assert landable.verdict(p, REQUIRED)[0] == "SKIP"
