"""Collect CI outcome observations; never infer causal training labels from censored data.

Until an independent evidence-admission adapter establishes counterfactual cause
and workflow/environment equivalence, this collector writes metadata-only
observations beside the requested dataset and refuses to publish binary rows.
No raw log or legacy proxy label is promoted through this route.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import pathlib
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

TAIL_LINES = 40
LINE_CHARS = 200
INPUT_CHARS = 2400
TS = re.compile(r"^\d{4}-\d{2}-\d{2}T[0-9:.]+Z ?")
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
NOISE = re.compile(
    r"^(##\[(group|endgroup|section)\]|Post job cleanup\.?|Cleaning up orphan processes)"
)
SECRETS = re.compile(
    r"(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}"
    r"|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}"
    r"|(?i:bearer)\s+[A-Za-z0-9._-]{16,})"
)


def gh(path: str) -> str:
    out = subprocess.run(  # noqa: S603,S607 - gh's own auth, no token here
        ["gh", "api", path], capture_output=True, text=True, check=False
    )
    if out.returncode != 0:
        raise RuntimeError(f"GitHub observation failed: exit {out.returncode}")
    return out.stdout


def gh_bytes(path: str) -> bytes:
    out = subprocess.run(  # noqa: S603,S607
        ["gh", "api", "--allow-escape-sequences", path],
        capture_output=True,
        check=False,
    )
    return out.stdout if out.returncode == 0 else b""


def rate_remaining() -> int:
    core = json.loads(gh("rate_limit") or "{}").get("resources", {}).get("core", {})
    return int(core.get("remaining", 0))


def list_failed(
    repo: str, since: dt.date, until: dt.date, coverage: list[dict] | None = None
) -> list[dict]:
    """Retain observations and report incomplete pages instead of treating them as empty."""
    if coverage is None:
        coverage = []
    runs = {}
    day = until
    while day >= since:
        for page in range(1, 11):
            try:
                body = gh(
                    f"repos/{repo}/actions/runs?status=failure&per_page=100&page={page}&created={day}"
                )
                batch = json.loads(body)["workflow_runs"]
                if not isinstance(batch, list) or any(
                    not isinstance(r, dict) or not r.get("id") for r in batch
                ):
                    raise ValueError("invalid failed-run listing")
            except (RuntimeError, ValueError, KeyError, TypeError):
                coverage.append({"day": str(day), "page": page, "status": "query_failed"})
                break
            for run in batch:
                runs[(run["id"], run.get("run_attempt"))] = run
            if len(batch) < 100:
                coverage.append({"day": str(day), "page": page, "status": "observed"})
                break
        else:
            coverage.append({"day": str(day), "page": 10, "status": "query_censored"})
        day -= dt.timedelta(days=1)
    return list(runs.values())


def stratify(failed: list[dict], per_workflow: int, limit: int) -> list[dict]:
    """Newest `per_workflow` runs of each workflow, then the newest `limit` overall, so one noisy
    scheduled workflow cannot be the whole dataset."""
    seen: dict[str, int] = {}
    kept = []
    for run in failed:
        name = str(run.get("name") or run.get("workflow_id") or "unknown")
        n = seen.get(name, 0)
        if n < per_workflow:
            seen[name] = n + 1
            kept.append(run)
    return kept[:limit] if limit else kept


def outcome_evidence(repo: str, run: dict) -> dict:
    """Observe outcomes, not counterfactual causes; no binary label is inferred."""
    result = {"output": "unknown", "disposition": "unverified_identity", "witness": None}
    fields = ("workflow_id", "path", "event", "head_sha")
    if not all(run.get(k) for k in (*fields, "id", "created_at")):
        return result
    try:
        for page in range(1, 11):
            body = json.loads(
                gh(
                    f"repos/{repo}/actions/runs?head_sha={run['head_sha']}"
                    f"&status=success&per_page=100&page={page}"
                )
            )
            batch = body["workflow_runs"]
            if not isinstance(batch, list) or any(not isinstance(g, dict) for g in batch):
                raise ValueError("invalid run listing")
            for green in batch:
                if (
                    green.get("id")
                    and green.get("id") != run["id"]
                    and green.get("conclusion") == "success"
                    and all(green.get(k) == run[k] for k in fields)
                    and isinstance(green.get("created_at"), str)
                    and green["created_at"] > run["created_at"]
                ):
                    return {
                        "output": "unknown",
                        "disposition": "later_matching_success_unproven_environment",
                        "witness": {
                            "run_id": green["id"],
                            "url": green.get("html_url"),
                            "created_at": green["created_at"],
                        },
                    }
            if len(batch) < 100:
                return {**result, "disposition": "no_matching_success_observed"}
        return {**result, "disposition": "query_censored"}
    except (RuntimeError, ValueError, KeyError, TypeError):
        return {**result, "disposition": "query_failed"}


def label(repo: str, run: dict) -> str:
    return outcome_evidence(repo, run)["output"]


def clean_tail(log: str) -> str:
    lines = []
    for raw in log.splitlines():
        line = ANSI.sub("", TS.sub("", raw)).rstrip()
        if not line or NOISE.match(line):
            continue
        lines.append(SECRETS.sub("<redacted>", line)[:LINE_CHARS])
    return "\n".join(lines[-TAIL_LINES:])


def failed_step(repo: str, run_id: int) -> tuple[dict | None, dict | None]:
    """The first failed job and its first failed step, from the jobs API."""
    jobs = json.loads(gh(f"repos/{repo}/actions/runs/{run_id}/jobs?per_page=100")).get(
        "jobs", []
    )
    for job in jobs:
        if job.get("conclusion") == "failure":
            step = next(
                (s for s in job.get("steps", []) if s.get("conclusion") == "failure"),
                None,
            )
            return job, step
    return None, None


def step_log(repo: str, job: dict, step: dict | None) -> str:
    """The failed step's own lines from the job log: every line the API returns carries a UTC
    timestamp, and the jobs API gives the step's started_at and completed_at, so the slice between
    them is that step and not the checkout cleanup that follows it. (The run's log archive stopped
    carrying per-step files, measured 2026-09-06.)"""
    text = gh_bytes(f"repos/{repo}/actions/jobs/{job['id']}/logs").decode(
        "utf-8", "replace"
    )
    if not step or not step.get("started_at") or not step.get("completed_at"):
        return text
    lo, hi = step["started_at"][:19], step["completed_at"][:19]
    kept = [line for line in text.splitlines() if lo <= line[:19] <= hi]
    # the API's step clock is whole seconds and the post-job cleanup runs inside the same second,
    # so cut at the step's own failure line, else at the first cleanup line
    errors = [i for i, line in enumerate(kept) if "##[error]" in line]
    if errors:
        kept = kept[: errors[-1] + 1]
    else:
        cleanup = [
            i
            for i, line in enumerate(kept)
            if "Post job cleanup" in line or "##[group]Post " in line
        ]
        if cleanup:
            kept = kept[: cleanup[0]]
    return "\n".join(kept) if kept else text


def observation_identity(repo: str, run: dict) -> dict:
    return {
        "source": run.get("html_url"),
        "repo": repo,
        "run_id": run.get("id"),
        "run_attempt": run.get("run_attempt"),
        "head_sha": run.get("head_sha"),
        "workflow_id": run.get("workflow_id"),
        "workflow_path": run.get("path"),
        "event": run.get("event"),
        "created_at": run.get("created_at"),
    }


def row_for(repo: str, run: dict) -> dict:
    return {**observation_identity(repo, run), **outcome_evidence(repo, run)}


def write_rows(rows: list[dict], output: pathlib.Path) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


def top_up(args) -> int:
    print(
        "Refusal: legacy proxy-labelled rows cannot be topped up into a certified dataset",
        file=sys.stderr,
    )
    return 2


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--repo", required=True)
    ap.add_argument("--since", type=dt.date.fromisoformat, required=True)
    ap.add_argument("--until", type=dt.date.fromisoformat, default=dt.date.today())
    ap.add_argument("--output", type=pathlib.Path, required=True)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument(
        "--limit",
        type=int,
        default=800,
        help="failed runs read, newest first (0 = all)",
    )
    ap.add_argument(
        "--per-workflow", type=int, default=150, help="cap per workflow name"
    )
    ap.add_argument(
        "--smoke", action="store_true", help="legacy flag; does not waive independent evidence admission"
    )
    ap.add_argument(
        "--top-up",
        action="store_true",
        help="refuse legacy proxy-label top-up pending independent evidence admission",
    )
    args = ap.parse_args()

    if args.top_up:
        return top_up(args)
    if args.until < args.since or args.workers < 1 or args.limit < 0:
        ap.error("invalid collection interval or limits")
    coverage = []
    observed = list_failed(args.repo, args.since, args.until, coverage)
    # Selection limits determine enrichment, never whether an observation survives.
    candidates = stratify(observed, args.per_workflow, args.limit)
    try:
        have = rate_remaining()
    except (RuntimeError, ValueError, KeyError, TypeError):
        have = 0
    # At most 10 calls per candidate; retain the unsampled and budget-censored records.
    count = max(0, (have - 50) // 10)
    selected = candidates[:count]
    with ThreadPoolExecutor(args.workers) as pool:
        enriched = list(pool.map(lambda run: row_for(args.repo, run), selected))
    known = {
        (r["run_id"], r["run_attempt"]): r for r in enriched
    }
    rows = [
        known.get(
            (r["id"], r.get("run_attempt")),
            {
                **observation_identity(args.repo, r),
                "output": "unknown",
                "disposition": "not_enriched_sampling_or_budget",
                "witness": None,
            },
        )
        for r in observed
    ]
    target = args.output.with_name(args.output.name + ".observations.jsonl")
    write_rows(rows, target)
    report = {
        "schema": "forge-ci-observation/v1",
        "observed": len(observed),
        "retained": len(rows),
        "enriched": len(enriched),
        "unknown": len(rows),
        "training_eligible": 0,
        "coverage": coverage,
        "output": target.name,
        "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
        "verdict": "refused_unproven_causal_labels",
    }
    report_path = target.with_suffix(".receipt.json")
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k != "coverage"}))
    # Keep the requested dataset untouched; a smoke run is not a rights/causal waiver.
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
