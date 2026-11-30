"""idp#8331: an agent's call that opens a pull request is refused before it runs.

10 PRs opened as the founder's account in 24 h (2026-11-29/30), each closed by the Greenlane
only after pull_request CI had already run red under his identity.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location(
    "estate_plan_pr", ROOT / "platform" / "estate" / "memory" / "plan.py"
)
plan = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(plan)

PLAN = plan.replay(
    [("declare_plan", {"goal": "g", "subgoals": [{"id": "goal_1", "text": "t"}]})]
)

OPENS = [
    "gh pr create --base main --head lane/x --title t --body b",
    "cd /w/idp && gh pr create -f",
    "GH_TOKEN=x gh pr create --fill",
    "gh api repos/chidionyema/idp/pulls -f title=t -f head=lane/x -f base=main",
    "curl -sS -X POST -H 'Authorization: Bearer t' https://api.github.com/repos/o/r/pulls -d '{}'",
]
SAFE = [
    "rg -n 'gh pr create' bin",
    "gh pr view 8916 --json state",
    "gh api repos/chidionyema/idp/pulls?state=open",
    "git push origin HEAD:refs/heads/lane/x",
    "bin/lane-push-api --lane lane/x --claim chidionyema/idp#1 --agent a --message-file m f",
]


def test_every_pr_opening_command_is_refused_with_the_lane_route():
    for cmd in OPENS:
        v = plan.authorize("Bash", PLAN, {"command": cmd})
        assert not v["ok"], cmd
        assert "lane-push-api" in v["reason"]


def test_reading_searching_and_lane_pushes_pass_the_pr_rule():
    for cmd in SAFE:
        assert not plan.opens_pull_request("Bash", {"command": cmd}), cmd


def test_a_pr_tool_is_refused_and_a_search_tool_is_not():
    assert plan.opens_pull_request("mcp__github__create_pull_request", {"head": "x"})
    assert not plan.opens_pull_request("Grep", {"pattern": "gh pr create"})


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        # refused for some other reason (no plan, plan lock) is still a PR the gate would
        # admit once that reason clears: only the PR rule counts
        verdicts = [plan.authorize("Bash", PLAN, {"command": c}) for c in OPENS]
        admitted = sum("pull request" not in v.get("reason", "") for v in verdicts)
        print(f"optimus.plan.pr_open_calls_admitted={admitted}")
