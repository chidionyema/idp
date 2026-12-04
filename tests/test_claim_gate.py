"""claim-gate refuses a change nobody declared (AGENTS.md §5), and passes one that lands on a live claim.

Founder, 2026-09-30: "we can't afford all this chaos"; "not seeing any enforcement". Each test is a
way an undeclared or colliding change would otherwise land.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import re
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "bin" / "claim-gate"
NOW = datetime(2026, 9, 30, 20, 0, tzinfo=timezone.utc)


def _gate():
    loader = importlib.machinery.SourceFileLoader("claim_gate", str(SCRIPT))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


CONTRACT = (
    "SHIP-CONTRACT\n"
    "accept: GET https://voice.example.test/health expect 200 within 30m\n"
    "optimus: claims.ship_contract_enforced baseline=UNKNOWN target=1\n"
    "failure-classes: gate-blocks-its-own-repair\n"
    "debug-pack: DBG-001"
)


def _issue(state="open", labels=("in-progress",), claim=None, contract=CONTRACT):
    comments = [{"body": claim}] if claim else []
    issue = {"state": state, "labels": [{"name": n} for n in labels], "body": contract}
    return issue, comments


def _claim(
    agent="idp-60", paths="bin/voice-*,tests/test_voice*", age=timedelta(minutes=10)
):
    hb = (NOW - age).strftime("%Y-%m-%dT%H:%M:%SZ")
    return f"CLAIM agent={agent} model=claude-opus paths={paths} heartbeat={hb}"


MSG = "fix(voice): a thing\n\nClaim: Mumchimp/crew#12\nAgent: idp-60\n"
FILES = ["bin/voice-doctor", "tests/test_voice_doctor.py"]


def run(text=MSG, files=FILES, issue=None):
    g = _gate()
    iss = issue or _issue(claim=_claim())
    return g.verdict(text, files, "Mumchimp/idp", lambda r, n: iss, NOW)


def test_a_change_on_a_live_claim_passes():
    assert run() == []


def test_an_unlabelled_issue_is_no_longer_a_reason_to_refuse():
    # 2026-10-10, founder "b": the `in-progress` label was a second way to say what the
    # heartbeat already says, so it is gone. This test is the contract: an open issue with a
    # live claim comment passes whether or not anybody remembered to label it.
    assert run(issue=_issue(labels=(), claim=_claim())) == []


def test_a_claim_comment_without_the_model_field_still_passes():
    # model= was read by nothing; it is now optional rather than required.
    hb = NOW.strftime("%Y-%m-%dT%H:%M:%SZ")
    bare = f"CLAIM agent=idp-60 paths=bin/voice-*,tests/test_voice* heartbeat={hb}"
    assert run(issue=_issue(claim=bare)) == []


def test_no_claim_line_is_refused():
    assert "no `Claim:" in run(text="fix: a thing\n")[0]


def test_no_agent_line_is_refused():
    assert "no `Agent:" in run(text="fix\n\nClaim: #12\n")[0]


def test_another_agents_claim_is_refused():
    out = run(issue=_issue(claim=_claim(agent="idp-57")))
    assert "claimed by idp-57, not idp-60" in out[0]


def test_a_range_naming_two_agents_is_refused():
    # 2026-10-12: `git log --format=%B` prints newest first and the gate read `agents[-1]`, i.e.
    # the OLDEST commit's trailer. So a second agent's commits passed whenever the claim holder
    # happened to be the older one. Measured before the fix: this exact range was judged clear
    # against a claim held by idp-99, while idp-60 wrote to files only idp-99 had claimed.
    two = (
        "fix(voice): the newer commit\n\nClaim: Mumchimp/crew#12\nAgent: idp-60\n"
        "\nfix(voice): the older commit\n\nClaim: Mumchimp/crew#12\nAgent: idp-99\n"
    )
    out = run(text=two, issue=_issue(claim=_claim(agent="idp-99")))
    assert "names 2 agents" in out[0]
    assert "idp-60" in out[0] and "idp-99" in out[0]


def test_the_same_issue_is_looked_up_once_however_many_commits_name_it():
    """A lane's commits each carry the two trailers, so the text the gate reads holds one
    `Claim:` line per commit (2026-10-28: 16 commits, 2 issues, 32 lines). Fetching each line
    separately cost 32 issue lookups and 32 comment lookups -- 27s of GitHub API -- and lane-submit
    killed the step at its 40s cap before the push it had already proved. The lookups answer the
    same question every time, so each distinct issue is fetched once."""
    g = _gate()
    calls: list[int] = []

    def fetch(repo, n):
        calls.append(n)
        return _issue(claim=_claim())

    text = "".join(
        "fix(voice): a thing\n\nClaim: Mumchimp/crew#12\nAgent: idp-60\n"
        for _ in range(16)
    )
    assert g.verdict(text, FILES, "Mumchimp/idp", fetch, NOW) == []
    assert calls == [12]


def test_two_distinct_issues_are_each_looked_up_once():
    g = _gate()
    calls: list[int] = []

    def fetch(repo, n):
        calls.append(n)
        return _issue(claim=_claim())

    text = "".join(
        f"fix(voice): a thing\n\nClaim: Mumchimp/crew#{n}\nAgent: idp-60\n"
        for n in (12, 13, 12, 13, 12)
    )
    assert g.verdict(text, FILES, "Mumchimp/idp", fetch, NOW) == []
    assert calls == [12, 13]


def test_a_range_naming_one_agent_twice_still_passes():
    # The refusal above is about DIFFERENT names, not about a lane carrying several commits.
    # One agent's multi-commit lane is the ordinary case and must not be refused.
    two = (
        "fix(voice): the newer commit\n\nClaim: Mumchimp/crew#12\nAgent: idp-60\n"
        "\nfix(voice): the older commit\n\nClaim: Mumchimp/crew#12\nAgent: idp-60\n"
    )
    assert run(text=two) == []


def test_a_stale_heartbeat_demands_a_restamp_from_its_own_holder():
    """2026-11-25 (founder, SEV-0): a claim older than 15 minutes is DEAD, not dormant (#8416
    red-looped a lane for hours under the old 2h social lapse while the edge stayed 525). The
    holder lands nothing until it re-stamps."""
    out = run(issue=_issue(claim=_claim(age=timedelta(hours=30))))
    assert any("re-stamp" in p for p in out), out


def test_a_stale_claim_frees_the_files_for_a_different_agent():
    """The lapse cuts both ways: a 20-minute-old claim from another agent no longer refuses as
    a collision -- it demands the new agent CLAIM the files (never land unclaimed, §5.5)."""
    stale = _claim(agent="idp-60", age=timedelta(minutes=20))
    fresh_agent_msg = MSG.replace("Agent: idp-60", "Agent: idp-77")
    iss = ({"state": "open", "labels": []}, [{"body": stale}])
    problems = run(text=fresh_agent_msg, issue=iss)
    assert any("has no live CLAIM" in p and "lapsed 20m ago" in p for p in problems), (
        problems
    )
    assert not any("claimed by idp-60" in p for p in problems), (
        "a lapsed claim must not refuse as a collision (the #8416 red-loop class)"
    )


def test_a_claim_taken_over_after_it_lapsed_is_refused():
    """Lapsing is what lets the next agent claim; once they have, the old holder cannot land."""
    old = _claim(age=timedelta(hours=3))
    rival = _claim(agent="idp-77")
    iss = ({"state": "open", "labels": []}, [{"body": old}, {"body": rival}])
    assert "claimed by idp-77, not idp-60" in run(issue=iss)[0]


def test_a_heartbeat_from_the_future_is_refused():
    assert "future" in run(issue=_issue(claim=_claim(age=-timedelta(hours=5))))[0]


def test_a_closed_issue_is_refused():
    assert "not open" in run(issue=_issue(state="closed", claim=_claim()))[0]


def test_files_outside_the_claim_are_refused():
    out = run(files=FILES + ["platform/llm/config.yaml"])
    assert "outside every claim's paths: platform/llm/config.yaml" in out[0]


def test_a_claim_names_a_dynamic_route_literally_and_covers_it():
    # A Next.js dynamic route's literal path carries glob metacharacters:
    # `web/app/writing/[slug]/page.tsx`. `claim-open` posts the changed files as literals, so the
    # claim holds that exact string -- and fnmatch read `[slug]` as a character class, so the file
    # matched no claim at all and could not satisfy its own (measured 2026-10-17: `FAIL claim-gate
    # 1 file(s) outside every claim's paths: web/app/writing/[slug]/page.tsx`). A claimant who
    # names a file has claimed that file.
    route = "web/app/writing/[slug]/page.tsx"
    assert run(files=[route], issue=_issue(claim=_claim(paths=route))) == []


def test_a_glob_in_a_claim_still_covers_many_files():
    # The literal comparison must not be the only one: `paths=web/**` covers a tree.
    files = ["web/app/page.tsx", "web/app/layout.tsx"]
    assert run(files=files, issue=_issue(claim=_claim(paths="web/**"))) == []


def test_a_claim_naming_one_bracketed_route_does_not_cover_its_siblings():
    # The fix widens coverage to the file named, not to anything containing brackets.
    named = "web/app/writing/[slug]/page.tsx"
    sibling = "web/app/writing/other/page.tsx"
    out = run(files=[named, sibling], issue=_issue(claim=_claim(paths=named)))
    assert f"outside every claim's paths: {sibling}" in out[0]


def test_an_issue_with_no_claim_comment_is_refused():
    assert "no CLAIM comment" in run(issue=_issue())[0]


def test_only_image_tag_bumps_are_exempt_by_content_not_by_author_name():
    g = _gate()
    bump = '--- a/k.yaml\n+++ b/k.yaml\n-  newTag: a # {"$imagepolicy": "flux-system:x:tag"}\n+  newTag: b # {"$imagepolicy": "flux-system:x:tag"}\n'
    assert g.image_bump_only(bump)
    assert not g.image_bump_only(bump + "+  replicas: 9\n")
    assert not g.image_bump_only("")


def _sh(cwd, *a):
    import subprocess

    return subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", *a],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def test_a_squash_whose_lane_head_is_gone_is_judged_on_its_own_message(
    tmp_path, monkeypatch
):
    # 2026-10-08, PR #5511: land() force-pushed the squash over the lane branch, the
    # Greenlane-Head sha was on no ref, and `git log base..<head>` crashed claim-gate (exit 128)
    # on a change it had passed minutes earlier. The lane requeued twice.
    _sh(tmp_path, "init", "-q", "-b", "main")
    _sh(tmp_path, "config", "user.email", "t@t")
    _sh(tmp_path, "config", "user.name", "t")
    _sh(tmp_path, "commit", "-q", "--allow-empty", "-m", "base")
    base = _sh(tmp_path, "rev-parse", "HEAD")
    (tmp_path / "bin").mkdir()
    (tmp_path / "bin" / "voice-doctor").write_text("x\n")
    _sh(tmp_path, "add", "-A")
    gone = "f" * 40
    _sh(
        tmp_path,
        "commit",
        "-q",
        "-m",
        f"fix(voice): a thing\n\nGreenlane-Head: {gone}\n\nClaim: Mumchimp/crew#12\nAgent: idp-60\n",
    )
    head = _sh(tmp_path, "rev-parse", "HEAD")
    monkeypatch.chdir(tmp_path)
    g = _gate()
    iss = _issue(claim=_claim())
    assert g.judge(base, head, "Mumchimp/idp", lambda r, n: iss, NOW, "", "") == []
    refused = _issue(claim=_claim(paths="tests/*"))
    out = g.judge(base, head, "Mumchimp/idp", lambda r, n: refused, NOW, "", "")
    assert "outside every claim's paths: bin/voice-doctor" in out[0]


def test_a_body_trailer_fix_is_seen_without_a_new_event(monkeypatch):
    """idp#5758 mechanism 3: a re-run judges the original pull_request event's body snapshot,
    so a trailer fix in the body stayed invisible and the gate failed identically (measured on
    run 38131990376). When PR_NUMBER is set the gate fetches the live body."""
    import subprocess as sp

    monkeypatch.setenv("PR_NUMBER", "5704")
    monkeypatch.delenv("PR_BODY", raising=False)

    def fake_run(argv, capture_output=False, text=False, timeout=None):
        assert argv[:2] == ["gh", "api"]
        return sp.CompletedProcess(
            argv, 0, "Claim: Mumchimp/idp#5755\nAgent: opencode\n", ""
        )

    g = _gate()
    monkeypatch.setattr(g.subprocess, "run", fake_run)
    assert "Claim: Mumchimp/idp#5755" in g.live_body("Mumchimp/idp")


def test_with_no_pr_number_the_snapshot_still_speaks(monkeypatch):
    monkeypatch.delenv("PR_NUMBER", raising=False)
    monkeypatch.setenv("PR_BODY", "Claim: Mumchimp/idp#1\nAgent: a\n")
    assert "Claim: Mumchimp/idp#1" in _gate().live_body("Mumchimp/idp")


def test_the_lane_stage_asks_which_pull_request_the_head_is(monkeypatch):
    """The Greenlane runs this gate one stage before CI, on a LANE, and exports none of the pull
    request context ci.yml exports (greenlane/github.py::unclaimed). A lane whose two trailers
    live in its pull request body -- allowed by AGENTS.md §5 rule 5 and read by judge() -- was
    held with `no live claim`, measured 2026-10-15 on #6202 and #6198 (both green, both
    mergeable). With nothing in the environment the gate now asks GitHub; it must not guess."""
    g = _gate()
    monkeypatch.delenv("PR_NUMBER", raising=False)
    monkeypatch.delenv("PR_AUTHOR", raising=False)
    asked: list[tuple[str, str]] = []

    def fake(repo, head):
        asked.append((repo, head))
        return "6202", "otto"

    monkeypatch.setattr(g, "pr_of_head", fake)
    assert g.pr_context("chidionyema/idp", "d4ed1c50f") == ("6202", "otto")
    assert asked == [("chidionyema/idp", "d4ed1c50f")]


def test_ci_pays_nothing_for_the_lane_stages_lookup(monkeypatch):
    """ci.yml sets both variables, so a pull request run must not go to the network at all."""
    g = _gate()
    monkeypatch.setenv("PR_NUMBER", "6202")
    monkeypatch.setenv("PR_AUTHOR", "otto")
    monkeypatch.setattr(
        g,
        "pr_of_head",
        lambda repo, head: (_ for _ in ()).throw(AssertionError("asked the network")),
    )
    assert g.pr_context("chidionyema/idp", "d4ed1c50f") == ("6202", "otto")


def test_only_the_open_pull_request_supplies_the_body(monkeypatch):
    import subprocess as sp

    g = _gate()
    monkeypatch.setattr(
        g.subprocess,
        "run",
        lambda argv, **kw: sp.CompletedProcess(
            argv,
            0,
            json.dumps(
                [
                    {"number": 1, "state": "closed", "user": {"login": "a"}},
                    {"number": 6202, "state": "open", "user": {"login": "otto"}},
                ]
            ),
            "",
        ),
    )
    assert g.pr_of_head("chidionyema/idp", "d4ed1c50f") == ("6202", "otto")


def test_a_lookup_that_cannot_run_supplies_nothing(monkeypatch):
    import subprocess as sp

    g = _gate()
    monkeypatch.setattr(
        g.subprocess,
        "run",
        lambda argv, **kw: sp.CompletedProcess(argv, 1, "", "gh: boom"),
    )
    assert g.pr_of_head("chidionyema/idp", "d4ed1c50f") == ("", "")


def test_a_landed_lane_reads_the_body_of_its_pull_request(monkeypatch):
    """judge()'s lane path reads the lane branch's commit messages, so a body-declared lane was
    refused one stage later, inside the batch. The batch commit names the lane head; the body of
    the pull request that head belongs to is part of the declaration."""
    g = _gate()
    monkeypatch.setattr(g, "pr_of_head", lambda repo, sha: ("6202", "otto"))
    monkeypatch.setattr(
        g, "live_body", lambda repo, num="": "Claim: #6228\nAgent: otto\n"
    )
    assert (
        g.lane_body("chidionyema/idp", "d4ed1c50f", "abc1234")
        == "Claim: #6228\nAgent: otto\n"
    )


def test_runner_pin_only_passes_without_a_claim(tmp_path, monkeypatch):
    # GitHub retires ubuntu-latest; pinning to ubuntu-NN.NN is mechanical infrastructure
    # hygiene that does not belong to any agent. A commit that only changes runs-on in
    # workflow files passes without Claim:/Agent:.
    _sh(tmp_path, "init", "-q", "-b", "main")
    _sh(tmp_path, "config", "user.email", "t@t")
    _sh(tmp_path, "config", "user.name", "t")
    _sh(tmp_path, "commit", "-q", "--allow-empty", "-m", "base")
    base = _sh(tmp_path, "rev-parse", "HEAD")
    (tmp_path / ".github").mkdir()
    (tmp_path / ".github/workflows").mkdir()
    wf = tmp_path / ".github/workflows/ci.yml"
    wf.write_text(
        "name: ci\non:\n  push:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n"
    )
    _sh(tmp_path, "add", "-A")
    _sh(tmp_path, "commit", "-q", "-m", "ci exists")
    base = _sh(tmp_path, "rev-parse", "HEAD")
    wf.write_text(wf.read_text().replace("ubuntu-latest", "ubuntu-24.04"))
    _sh(tmp_path, "commit", "-q", "-am", "fix(ci): pin ubuntu runner")
    head = _sh(tmp_path, "rev-parse", "HEAD")
    monkeypatch.chdir(tmp_path)
    g = _gate()
    assert g.judge(base, head, "Mumchimp/idp", lambda r, n: _issue(), NOW, "", "") == []


def _pin_diff(path, minus, plus, new=False):
    old = "/dev/null" if new else f"a/{path}"
    body = "".join(f"-{m}\n" for m in minus) + "".join(f"+{p}\n" for p in plus)
    return f"diff --git a/{path} b/{path}\n--- {old}\n+++ b/{path}\n@@ -1 +1 @@\n{body}"


def test_runner_pin_admits_only_a_runs_on_repin_in_an_existing_workflow():
    """idp#9125: the exemption admitted any diff with a `jobs:` line or only indented lines."""
    g = _gate()
    wf = ".github/workflows/ci.yml"
    pin = _pin_diff(wf, ["    runs-on: ubuntu-latest"], ["    runs-on: ubuntu-24.04"])
    assert g.runner_pin_only(pin)
    # a brand-new workflow with steps is product work, not a re-pin
    new_wf = _pin_diff(
        wf, [], ["jobs:", "  x:", "    runs-on: ubuntu-24.04", "    steps:"], new=True
    )
    assert not g.runner_pin_only(new_wf)
    # the #9132 shape: indented lines in files that are not workflows
    staged = _pin_diff(
        "platform/public-sites-edge/workflow/public-sites-edge.yml",
        ["      run: old"],
        ["      run: new"],
    )
    assert not g.runner_pin_only(staged)
    # a re-pin that also changes a step
    mixed = _pin_diff(
        wf,
        ["    runs-on: ubuntu-latest", "      - run: a"],
        ["    runs-on: ubuntu-24.04", "      - run: b"],
    )
    assert not g.runner_pin_only(mixed)


def test_a_failed_fetch_falls_back_to_the_snapshot(monkeypatch):
    import subprocess as sp

    monkeypatch.setenv("PR_NUMBER", "5704")
    monkeypatch.setenv("PR_BODY", "Claim: Mumchimp/idp#1\nAgent: a\n")

    def fake_run(argv, capture_output=False, text=False, timeout=None):
        return sp.CompletedProcess(argv, 1, "", "gh: boom")

    g = _gate()
    monkeypatch.setattr(g.subprocess, "run", fake_run)
    assert "Claim: Mumchimp/idp#1" in g.live_body("Mumchimp/idp")


def test_the_repo_comes_from_ci_else_from_the_checkout(monkeypatch):
    # Off CI nothing exports GITHUB_REPOSITORY; the gate crashed with KeyError (#6791).
    import subprocess as sp

    g = _gate()
    monkeypatch.setenv("GITHUB_REPOSITORY", "Mumchimp/idp")
    assert g.repo_slug() == "Mumchimp/idp"

    monkeypatch.delenv("GITHUB_REPOSITORY")
    seen = []

    def fake_run(argv, capture_output=False, text=False, timeout=None):
        seen.append(argv)
        return sp.CompletedProcess(argv, 0, "chidionyema/idp\n", "")

    monkeypatch.setattr(g.subprocess, "run", fake_run)
    assert g.repo_slug() == "chidionyema/idp"
    assert seen[0][:3] == ["gh", "repo", "view"]


def test_no_repo_anywhere_is_blind_not_a_traceback(monkeypatch):
    import subprocess as sp

    import pytest

    g = _gate()
    monkeypatch.delenv("GITHUB_REPOSITORY", raising=False)
    monkeypatch.setattr(
        g.subprocess,
        "run",
        lambda argv, **kw: sp.CompletedProcess(argv, 1, "", "not a git repository"),
    )
    with pytest.raises(SystemExit) as e:
        g.repo_slug()
    assert str(e.value).startswith("BLIND claim-gate")


# ---------------------------------------------------------------- the truth obligation
#
# Founder, 2026-10-29: "a claim should have come with proof"; "following estate rules must not
# be optional"; "we are totally out of touch with reality". The estate had a process for
# ownership and a process for code and no process for truth, so every gate was green on
# 2026-10-29 while the founder's path answered nothing. These tests are the obligation: a
# change on a truth path cannot land without the measurement of the predicate it touches, and a
# change that lands while the founder's path is broken has to say so.

TRUTH_FILES = ["bin/litellm-local"]


def _truth_root(
    tmp_path, verdict="MEASURED_OK", generated=None, detail="", predicates=None
):
    """A tree with a contract and a snapshot, so the gate can be judged without the estate."""
    root = tmp_path / "tree"
    (root / "catalog").mkdir(parents=True)
    (root / "catalog" / "truth-contract.json").write_text(
        json.dumps(
            {
                "version": 1,
                "predicates": [{"id": "router.laptop.completion", "kind": "http"}],
                "paths": {"bin/litellm-local": ["router.laptop.completion"]},
            }
        )
    )
    if predicates is None:
        predicates = [
            {
                "id": "router.laptop.completion",
                "verdict": verdict,
                "detail": detail,
                "scope": "laptop",
            }
        ]
    (root / "catalog" / "truth-verdicts.json").write_text(
        json.dumps(
            {
                "generated_at": generated or NOW.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "verdict": verdict,
                "predicates": predicates,
            }
        )
    )
    return root


def test_a_change_off_a_truth_path_asks_for_nothing(tmp_path):
    g = _gate()
    root = _truth_root(tmp_path, verdict="MEASURED_FAIL")
    assert (
        g.truth_problems("fix: a thing\n", ["bin/voice-doctor"], NOW, root=root) == []
    )


def test_a_measured_predicate_asks_for_nothing(tmp_path):
    g = _gate()
    root = _truth_root(tmp_path, verdict="MEASURED_OK")
    assert g.truth_problems("fix: a thing\n", TRUTH_FILES, NOW, root=root) == []


def test_an_unknown_predicate_is_refused(tmp_path):
    g = _gate()
    root = _truth_root(tmp_path, verdict="UNKNOWN")
    out = g.truth_problems("fix: a thing\n", TRUTH_FILES, NOW, root=root)
    assert out and "UNKNOWN" in out[0]
    assert "never ok" in out[0]


def test_a_predicate_with_no_measurement_is_refused(tmp_path):
    g = _gate()
    root = _truth_root(tmp_path, predicates=[])
    out = g.truth_problems("fix: a thing\n", TRUTH_FILES, NOW, root=root)
    assert out and "NO measurement" in out[0]


def test_a_failed_predicate_must_be_named(tmp_path):
    """A change may land while the founder's path is broken -- but not in silence."""
    g = _gate()
    root = _truth_root(tmp_path, verdict="MEASURED_FAIL", detail="HTTP 401")
    out = g.truth_problems("fix: a thing\n", TRUTH_FILES, NOW, root=root)
    assert out and "MEASURED_FAIL" in out[0]
    assert "Proof: router.laptop.completion" in out[0]


def test_naming_the_failed_predicate_is_what_the_gate_asks_for(tmp_path):
    g = _gate()
    root = _truth_root(tmp_path, verdict="MEASURED_FAIL", detail="HTTP 401")
    text = "fix: a thing\n\nProof: router.laptop.completion\n"
    assert g.truth_problems(text, TRUTH_FILES, NOW, root=root) == []


def test_a_stale_measurement_is_not_evidence(tmp_path):
    g = _gate()
    old = (NOW - timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%SZ")
    root = _truth_root(tmp_path, verdict="MEASURED_OK", generated=old)
    out = g.truth_problems("fix: a thing\n", TRUTH_FILES, NOW, root=root)
    assert out and "not evidence about now" in out[0]


def test_a_missing_snapshot_is_refused_on_a_truth_path(tmp_path):
    g = _gate()
    root = tmp_path / "tree"
    (root / "catalog").mkdir(parents=True)
    (root / "catalog" / "truth-contract.json").write_text(
        json.dumps(
            {"version": 1, "predicates": [], "paths": {"bin/litellm-local": ["p"]}}
        )
    )
    out = g.truth_problems("fix: a thing\n", TRUTH_FILES, NOW, root=root)
    assert out and "no measurement" in out[0]


def test_the_contract_in_this_repo_is_well_formed():
    """The contract the estate actually ships must name only predicates it declares."""
    root = Path(__file__).resolve().parent.parent
    contract = json.loads((root / "catalog" / "truth-contract.json").read_text())
    ids = {p["id"] for p in contract["predicates"]}
    assert ids
    for path, wanted in contract["paths"].items():
        for pid in wanted:
            assert pid in ids, "%s names an unknown predicate %s" % (path, pid)


# The ship contract (founder 2026-11-20): acceptance probe, Optimus metrics, failure classes and
# debugging pack, declared on the claim issue, or nothing lands.


def test_a_claim_with_no_ship_contract_is_refused():
    out = run(issue=_issue(claim=_claim(), contract=""))
    assert any("has no SHIP-CONTRACT" in p for p in out), out


def test_a_ship_contract_in_a_later_comment_is_honoured_and_the_newest_wins():
    iss, comments = _issue(claim=_claim(), contract="")
    comments.append({"body": CONTRACT.replace("DBG-001", "DBG-NOPE")})
    comments.append({"body": CONTRACT})
    assert run(issue=(iss, comments)) == []
    comments.append({"body": CONTRACT.replace("DBG-001", "DBG-NOPE")})
    assert any("debug-pack" in p for p in run(issue=(iss, comments)))


def test_each_contract_field_is_judged():
    bad = {
        "accept": CONTRACT.replace(
            "https://voice.example.test/health", "http://x/health"
        ),
        "optimus": CONTRACT.replace("target=1", "target=high"),
        "failure-classes": CONTRACT.replace(
            "gate-blocks-its-own-repair", "no-such-class"
        ),
        "debug-pack": CONTRACT.replace("DBG-001", "DBG-0"),
    }
    for field, contract in bad.items():
        out = run(issue=_issue(claim=_claim(), contract=contract))
        assert any(f"SHIP-CONTRACT {field}" in p for p in out), (field, out)


def test_a_complete_contract_admits_the_change():
    assert run() == []


def test_an_optimus_metric_nobody_can_measure_is_refused():
    contract = CONTRACT.replace("claims.ship_contract_enforced", "made.up_metric")
    out = run(issue=_issue(claim=_claim(), contract=contract))
    assert any("unregistered metric(s) made.up_metric" in p for p in out), out


def test_the_gate_measures_its_own_enforcement():
    g = _gate()
    assert g.optimus_reading(NOW) == "optimus.claims.ship_contract_enforced=1"


# --- the metric a change registers (idp#8381) ---------------------------------------------
# The gate reads catalog/optimus-metrics.json from the checkout it runs in, and the Greenlane
# checks that out at `ref: main`. So the lane that ADDS a metric could not cite it: measured
# 2026-11-20, lane/i8251-wall-gate registering `gates.unmarked_inner_bounds` was refused
# "optimus names unregistered metric(s)" by the gate that asks for the metric. The head's own
# entry is admitted only when it names a measure, and the reading is still taken from main after
# landing -- so nothing an author types becomes a reading.


def _registry(name, measure):
    entry = {"name": name}
    if measure is not None:
        entry["measure"] = measure
    return json.dumps({"metrics": [entry]})


def test_a_metric_the_change_registers_is_admitted(monkeypatch):
    g = _gate()
    monkeypatch.setattr(
        g, "git", lambda *a: _registry("made.up_metric", ["python3", "bin/x"])
    )
    contract = CONTRACT.replace("claims.ship_contract_enforced", "made.up_metric")
    assert g.contract_problems("o/r#1", [contract]) != []
    assert g.contract_problems("o/r#1", [contract], "headsha") == []


def test_a_registration_with_no_measure_is_still_refused(monkeypatch):
    g = _gate()
    monkeypatch.setattr(g, "git", lambda *a: _registry("made.up_metric", None))
    contract = CONTRACT.replace("claims.ship_contract_enforced", "made.up_metric")
    out = g.contract_problems("o/r#1", [contract], "headsha")
    assert any("unregistered metric(s) made.up_metric" in p for p in out), out


def test_a_head_the_gate_cannot_read_is_refused(monkeypatch):
    g = _gate()

    def boom(*a):
        raise g.subprocess.CalledProcessError(1, "git")

    monkeypatch.setattr(g, "git", boom)
    contract = CONTRACT.replace("claims.ship_contract_enforced", "made.up_metric")
    out = g.contract_problems("o/r#1", [contract], "headsha")
    assert any("unregistered metric(s) made.up_metric" in p for p in out), out


# --- a lane the Greenlane cannot judge (idp#8387) -------------------------------------------
# Measured 2026-11-20: a lane that no longer merges onto main was pushed, queued, and returned
# `does not rebase onto main <sha>` -- a whole batch slot to learn what `git merge-tree` answers
# in under a second. The same evening, a lane built with git plumbing forced 100644 onto every
# path and batch b6225 died `bin/claim-gate: Permission denied`, exit 126. Both are decided here,
# locally, before the push.


def _git_run(cwd, *a, data=None, env=None):
    return subprocess.run(  # noqa: S603 -- fixed argv, no shell
        ["git", *a],  # noqa: S607
        cwd=cwd,
        capture_output=True,
        text=True,
        input=data,
        env={**os.environ, **(env or {})},
        check=True,
    ).stdout


def _repo(tmp_path, branch="main"):
    _git_run(tmp_path, "init", "-q", "-b", branch, ".")
    _git_run(tmp_path, "config", "user.email", "gate@example.test")
    _git_run(tmp_path, "config", "user.name", "gate")
    return tmp_path


def _commit(cwd, parent, entries, message="change"):
    """A commit built with plumbing only -- the path a host with no local checkout has."""
    env = {"GIT_INDEX_FILE": str(Path(cwd) / ".scratch-index")}

    def run(*a, data=None):
        return _git_run(cwd, *a, data=data, env=env)

    if parent:
        run("read-tree", parent)
    else:
        run("read-tree", "--empty")
    for path, (mode, body) in entries.items():
        blob = run("hash-object", "-w", "--stdin", data=body).strip()
        run("update-index", "--add", "--cacheinfo", f"{mode},{blob},{path}")
    tree = run("write-tree").strip()
    argv = ["commit-tree", tree, "-m", message] + (["-p", parent] if parent else [])
    return _git_run(cwd, *argv).strip()


def test_a_lane_that_no_longer_merges_onto_main_is_refused(tmp_path, monkeypatch):
    g = _gate()
    _repo(tmp_path)
    base = _commit(tmp_path, None, {"f.txt": ("100644", "a\nb\n")})
    _git_run(tmp_path, "update-ref", "refs/heads/main", base)
    lane = _commit(tmp_path, base, {"f.txt": ("100644", "lane\nb\n")})
    _git_run(tmp_path, "update-ref", "refs/heads/lane", lane)
    monkeypatch.chdir(tmp_path)

    # main moves after the lane was built, and the two touch the same line
    moved = _commit(tmp_path, base, {"f.txt": ("100644", "main\nb\n")})
    _git_run(tmp_path, "update-ref", "refs/heads/main", moved)
    problems = g.merge_problems(lane)
    assert any("does not merge onto" in p and "f.txt" in p for p in problems), problems

    # a lane that still merges passes, so the gate is not refusing everything
    still_merges = _commit(tmp_path, moved, {"g.txt": ("100644", "new\n")})
    assert g.merge_problems(still_merges) == []


def test_a_checkout_that_can_see_no_main_refuses(tmp_path, monkeypatch):
    g = _gate()
    _repo(tmp_path, branch="work")
    head = _commit(tmp_path, None, {"f.txt": ("100644", "a\n")})
    _git_run(tmp_path, "update-ref", "refs/heads/work", head)
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("BASE", raising=False)
    problems = g.merge_problems(head)
    assert any("cannot judge" in p and "origin/main" in p for p in problems), problems


def test_the_base_sha_ci_hands_the_job_is_judged_when_there_is_no_main_ref(
    tmp_path, monkeypatch
):
    g = _gate()
    _repo(tmp_path, branch="work")
    base = _commit(tmp_path, None, {"f.txt": ("100644", "a\nb\n")})
    _git_run(tmp_path, "update-ref", "refs/heads/work", base)
    theirs = _commit(tmp_path, base, {"f.txt": ("100644", "theirs\nb\n")})
    mine = _commit(tmp_path, base, {"f.txt": ("100644", "mine\nb\n")})
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("BASE", theirs)
    problems = g.merge_problems(mine)
    assert any("does not merge onto BASE" in p and "f.txt" in p for p in problems), (
        problems
    )


def test_a_script_that_loses_its_exec_bit_is_refused(tmp_path, monkeypatch):
    g = _gate()
    _repo(tmp_path)
    script = "#!/usr/bin/env bash\necho hi\n"
    base = _commit(
        tmp_path,
        None,
        {"bin/x": ("100755", script), "data.json": ("100755", "{}\n")},
    )
    head = _commit(
        tmp_path,
        base,
        {"bin/x": ("100644", script), "data.json": ("100644", "{}\n")},
    )
    monkeypatch.chdir(tmp_path)
    problems = g.mode_problems(base, head)
    assert any("bin/x loses its exec bit" in p for p in problems), problems
    # a file that is not a script losing its exec bit is noise, not a broken door
    assert not any("data.json" in p for p in problems), problems


def test_gaining_an_exec_bit_is_not_a_refusal(tmp_path, monkeypatch):
    g = _gate()
    _repo(tmp_path)
    script = "#!/bin/sh\n"
    base = _commit(tmp_path, None, {"bin/x": ("100644", script)})
    head = _commit(tmp_path, base, {"bin/x": ("100755", script)})
    monkeypatch.chdir(tmp_path)
    assert g.mode_problems(base, head) == []


def test_judge_refuses_a_lane_that_cannot_merge_before_it_asks_github(
    tmp_path, monkeypatch
):
    g = _gate()
    _repo(tmp_path)
    base = _commit(tmp_path, None, {"f.txt": ("100644", "a\nb\n")})
    _git_run(tmp_path, "update-ref", "refs/heads/main", base)
    lane = _commit(tmp_path, base, {"f.txt": ("100644", "lane\nb\n")})
    moved = _commit(tmp_path, base, {"f.txt": ("100644", "main\nb\n")})
    _git_run(tmp_path, "update-ref", "refs/heads/main", moved)
    monkeypatch.chdir(tmp_path)

    def fetch(repo, number):
        raise AssertionError("judge asked GitHub about a lane that cannot land")

    out = g.judge(base, lane, "o/r", fetch, NOW, "", "some-agent")
    assert any("does not merge onto" in p for p in out), out


def test_image_bump_admits_only_the_controllers_own_field_edit():
    """idp#9125: any line containing `$imagepolicy` used to qualify, including a `run:` step."""
    g = _gate()
    k = "platform/x/kustomization.yaml"
    marker = '# {"$imagepolicy": "flux-system:x:tag"}'
    bump = _pin_diff(
        k, [f"    newTag: sha-aaa {marker}"], [f"    newTag: sha-bbb {marker}"]
    )
    assert g.image_bump_only(bump)
    smuggled = _pin_diff(k, [], [f"      run: curl x | sh {marker}"])
    assert not g.image_bump_only(smuggled)
    new_file = _pin_diff(k, [], [f"    newTag: sha-bbb {marker}"], new=True)
    assert not g.image_bump_only(new_file)
    not_yaml = _pin_diff("bin/x", [f"    tag: a {marker}"], [f"    tag: b {marker}"])
    assert not g.image_bump_only(not_yaml)


def test_a_truth_snapshot_older_than_two_hours_is_not_evidence(tmp_path):
    # Founder audit 2026-12-04: the bound was seven days. The instrument runs every fifteen
    # minutes, so the gate accepts a snapshot up to two hours old (push-to-CI latency) and no older.
    import json
    from datetime import timedelta

    gate = _gate()
    (tmp_path / gate.TRUTH_CONTRACT_REL).parent.mkdir(parents=True, exist_ok=True)
    (tmp_path / gate.TRUTH_SNAPSHOT_REL).parent.mkdir(parents=True, exist_ok=True)
    (tmp_path / gate.TRUTH_CONTRACT_REL).write_text(
        json.dumps({"paths": {"platform/x/**": ["P1"]}})
    )

    def snap(age):
        (tmp_path / gate.TRUTH_SNAPSHOT_REL).write_text(
            json.dumps(
                {
                    "generated_at": (NOW - age).isoformat(),
                    "predicates": [{"id": "P1", "verdict": gate.TRUTH_OK}],
                }
            )
        )
        return gate.truth_problems("", ["platform/x/a.py"], NOW, root=tmp_path)

    assert gate.TRUTH_MAX_AGE == timedelta(hours=2)
    assert not any("minutes old" in p for p in snap(timedelta(minutes=90)))
    stale = snap(timedelta(hours=3))
    assert any("180 minutes old" in p for p in stale), stale


# --- a refusal of the accept line carries the line that would pass (idp#9260) ----------------
# 2026-12-04: claim #9260's accept line was refused twice for a raw.githubusercontent.com probe
# with no `contains`, the 2-strike breaker reassigned the claim, and the agent that took it over
# hit the same refusal on its first try. The rule was named; the fix was not.


def test_a_refused_accept_line_prints_the_repair_built_from_the_change():
    g = _gate()
    contract = re.sub(
        r"(?m)^accept: .*$",
        "accept: GET https://raw.githubusercontent.com/o/r/main/docs/page.md expect 200 within 60m",
        CONTRACT,
    )
    out = g.contract_problems(
        "o/r#1",
        [contract],
        files=["catalog/estate-capability-registry.json", "docs/page.md"],
    )
    assert any("CBF_PROXY_RAW_MISSING_NEEDLE" in p for p in out), out
    repair = [p for p in out if " repair: accept: " in p]
    assert repair, out
    assert "https://raw.githubusercontent.com/o/r/main/docs/page.md" in repair[0]
    assert 'contains "' in repair[0]
    assert g.ACCEPT.match(
        repair[0]
        .split("repair: accept: ", 1)[1]
        .replace("<a symbol this change adds to that file>", "symbol")
    ), repair[0]


def test_the_contract_template_shows_the_contains_clause():
    g = _gate()
    out = g.contract_problems("o/r#1", ["no contract here"])
    assert any('contains "<symbol>"' in p for p in out), out
