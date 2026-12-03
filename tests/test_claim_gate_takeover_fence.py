"""A takeover lands only behind a fence on the old agent's lease (idp#9125, founder 2026-12-03).

The permanent correction for an agent that runs out of capacity mid-obligation is: preserve its
state, fence its lease, let an eligible worker resume the exact obligation, verify the effect.
Before this, claim-gate refused any range naming two agents, so a successor had only two moves:
erase the predecessor's commits (history rewrite) or start again (lost work). Now the successor
posts `HANDOVER from=<old> to=<new> head=<old's last sha>` on the claim issue, and the range
passes only when every one of the old agent's commits is at or behind that fence.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
from datetime import datetime, timedelta, timezone
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "bin" / "claim-gate"
NOW = datetime(2026, 12, 3, 19, 0, tzinfo=timezone.utc)
OLD, NEW = "antigravity-legion-p0", "claude-forge"
A1, A2, B1 = "a" * 40, "b" * 40, "c" * 40
FILES = ["bin/idp-cf-token-lease.mjs", "tests/test_cf_token_conservation.mjs"]
CONTRACT = (
    "SHIP-CONTRACT\n"
    "accept: GET https://lightspeed.example.test/health expect 200 within 30m\n"
    "optimus: cloudflare.token_lease_falsifiers_failing baseline=5 target=0\n"
    "failure-classes: ephemeral-credential-never-revoked\n"
    "debug-pack: DBG-045"
)
TEXT = (
    f"fix: finish\n\nClaim: chidionyema/idp#9125\nAgent: {NEW}\n"
    f"feat: start\n\nClaim: chidionyema/idp#9125\nAgent: {OLD}\n"
)


def _gate():
    loader = importlib.machinery.SourceFileLoader("claim_gate", str(SCRIPT))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _claim(agent=NEW):
    hb = (NOW - timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return f"CLAIM agent={agent} paths=bin/idp-cf-token-lease.mjs,tests/test_cf_token_conservation.mjs heartbeat={hb}"


def _run(comments, authors, ancestry=frozenset()):
    g = _gate()
    issue = {"state": "open", "labels": [], "body": CONTRACT}
    bodies = [{"body": b} for b in comments]
    return g.verdict(
        TEXT,
        FILES,
        "chidionyema/idp",
        lambda r, n: (issue, bodies),
        NOW,
        authors=authors,
        is_ancestor=lambda a, b: (a, b) in ancestry,
    )


def test_a_fenced_takeover_lands():
    fence = f"HANDOVER from={OLD} to={NEW} head={A1}"
    assert _run([fence, _claim()], [(A1, OLD), (B1, NEW)]) == []


def test_a_takeover_without_a_fence_is_refused_and_says_how_to_fence():
    out = _run([_claim()], [(A1, OLD), (B1, NEW)])
    assert out and "HANDOVER from=antigravity-legion-p0 to=claude-forge" in out[0]


def test_a_fenced_agent_that_resumes_is_refused():
    # A2 came after the fence at A1 and is not its ancestor: the old lease was used after it ended.
    fence = f"HANDOVER from={OLD} to={NEW} head={A1}"
    out = _run([fence, _claim()], [(A1, OLD), (A2, OLD), (B1, NEW)])
    assert any("after its lease was fenced" in p for p in out), out


def test_commits_behind_the_fence_are_admitted():
    fence = f"HANDOVER from={OLD} to={NEW} head={A2}"
    out = _run([fence, _claim()], [(A1, OLD), (A2, OLD), (B1, NEW)], {(A1, A2)})
    assert out == []


def test_a_fence_to_someone_else_does_not_admit_this_successor():
    fence = f"HANDOVER from={OLD} to=some-other-agent head={A1}"
    out = _run([fence, _claim()], [(A1, OLD), (B1, NEW)])
    assert out and "no HANDOVER" in out[0]


def test_the_successor_still_needs_the_live_claim():
    # The fence moves the obligation; it does not replace the claim. The old agent's claim is the
    # newest one, so the successor does not hold the files.
    fence = f"HANDOVER from={OLD} to={NEW} head={A1}"
    out = _run([fence, _claim(OLD)], [(A1, OLD), (B1, NEW)])
    assert out, "a successor without its own live CLAIM must not land"


def test_without_authorship_two_agents_are_still_refused():
    g = _gate()
    issue = {"state": "open", "labels": [], "body": CONTRACT}
    fence = f"HANDOVER from={OLD} to={NEW} head={A1}"
    out = g.verdict(
        TEXT,
        FILES,
        "chidionyema/idp",
        lambda r, n: (issue, [{"body": fence}, {"body": _claim()}]),
        NOW,
    )
    assert out and "names 2 agents" in out[0]


# --- overlap with another agent's open pull request (the duplicate-work class) ---------------


def _other(number, files, agent, head="d" * 40, shas=()):
    return {
        "number": number,
        "files": files,
        "agent": agent,
        "head": head,
        "shas": list(shas),
    }


def test_another_agents_open_pr_on_the_same_files_is_refused():
    g = _gate()
    out = g.overlap_problems(
        ["bin/idp-ci", "tests/test_x.py"],
        {B1},
        B1,
        NEW,
        [_other(9123, ["bin/idp-ci"], "auto")],
    )
    assert out and "open PR #9123 (auto) already changes bin/idp-ci" in out[0]


def test_the_shared_registry_files_never_count_as_overlap():
    g = _gate()
    reg = ["catalog/issue-classes.json", "docs/debugging-packs.json"]
    assert g.overlap_problems(reg, {B1}, B1, NEW, [_other(1, reg, "auto")]) == []


def test_a_dependency_either_way_is_not_duplicate_work():
    g = _gate()
    f = ["bin/idp-cf-token-lease.mjs"]
    # their head is inside this range (we merged them) ...
    assert g.overlap_problems(f, {A1, B1}, B1, NEW, [_other(1, f, OLD, head=A1)]) == []
    # ... or this head is inside theirs (they merged us)
    assert g.overlap_problems(f, {B1}, B1, NEW, [_other(2, f, OLD, shas=[B1])]) == []


def test_the_same_agents_parallel_lane_is_allowed():
    g = _gate()
    f = ["bin/idp-ci"]
    assert g.overlap_problems(f, {B1}, B1, NEW, [_other(3, f, NEW)]) == []


def test_an_open_pr_whose_owner_claim_has_lapsed_frees_the_files():
    g = _gate()
    stale = _other(9092, ["bin/idp-ci"], "antigravity-gemini")
    stale["live"] = False
    assert g.overlap_problems(["bin/idp-ci"], {B1}, B1, NEW, [stale]) == []
    stale["live"] = True
    assert g.overlap_problems(["bin/idp-ci"], {B1}, B1, NEW, [stale])
