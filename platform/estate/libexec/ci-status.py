#!/usr/bin/env python3
"""ci-status — structured CI status for a PR or SHA."""

import json, subprocess, sys


def gh_json(path):
    r = subprocess.run(["gh", "api", path], capture_output=True, text=True, timeout=15)
    if r.returncode != 0:
        print(json.dumps({"error": r.stderr.strip()}))
        sys.exit(1)
    return json.loads(r.stdout)


repo = "chidionyema/idp"
sha = ""
pr_num = 0

for arg in sys.argv[1:]:
    if arg.startswith("pr="):
        pr_num = int(arg.split("=", 1)[1])
    elif arg.startswith("sha="):
        sha = arg.split("=", 1)[1]
    elif arg.startswith("repo="):
        repo = arg.split("=", 1)[1]

if pr_num and not sha:
    d = gh_json(f"repos/{repo}/pulls/{pr_num}")
    sha = d["head"]["sha"]
    branch = d["head"]["ref"]
    title = d["title"]
    is_draft = d.get(
        "draft", False
    )  # REST says "draft"; "isDraft" is the GraphQL/gh name
elif not sha:
    # "check ci status" out loud names no PR: the question is main's head (2026-10-13).
    d = gh_json(f"repos/{repo}/commits/main")
    sha = d["sha"]
    branch = "main"
    title = d["commit"]["message"].splitlines()[0]
    is_draft = False
else:
    branch = "?"
    title = "?"
    is_draft = False

# per_page=100: the default page is 30, and a PR here carries more checks than that
runs = gh_json(f"repos/{repo}/commits/{sha}/check-runs?per_page=100")["check_runs"]
pending = [r for r in runs if r.get("conclusion") is None]
# Only these conclusions are not a defect. A CANCELLED, timed_out, action_required, stale or
# startup_failure check never judged the commit, so it is a failure here, never merge_ready:
# a gate that cannot judge must refuse (AGENTS.md section 9 R1; measured 2026-12-01, lane-tests
# CANCELLED at its 25-minute limit printed passed 2 / failed 0 / merge_ready true).
OK = ("success", "skipped", "neutral")
failed = [r for r in runs if r.get("conclusion") not in (None, *OK)]
skipped = [r for r in runs if r.get("conclusion") == "skipped"]
passed = [r for r in runs if r.get("conclusion") == "success"]

where = f"PR {pr_num}" if pr_num else ("main" if branch == "main" else sha[:8])
if failed:
    verdict = f"{len(failed)} failed: " + ", ".join(
        r["name"]
        + ("" if r.get("conclusion") == "failure" else f" ({r['conclusion']})")
        for r in failed[:3]
    )
elif pending:
    verdict = f"no failures, {len(pending)} still running"
else:
    verdict = "all green"
# One sentence a voice can say; the rest of this JSON is for agents (voice_intents._spoken_result).
summary = f"CI on {where}: {len(passed)} passed, {verdict}."

result = {
    "summary": summary,
    "sha": sha[:8],
    "branch": branch,
    "title": title,
    "draft": is_draft,
    "repo": repo,
    "total": len(runs),
    "passed": len(passed),
    "failed": len(failed),
    "skipped": len(skipped),
    "running": len(pending),
    "failures": [
        {
            "name": r["name"],
            "conclusion": r.get("conclusion"),
            "url": r.get("html_url", ""),
        }
        for r in failed
    ],
    "running_names": [r["name"] for r in pending],
    "merge_ready": len(failed) == 0 and len(pending) == 0,
}
print(json.dumps(result, indent=2))
