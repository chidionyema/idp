#!/usr/bin/env python3
"""evaluator -- score the adaptive selector against the baselines over the SF-3 corpus.

The evaluator is deliberately dull: it reads the committed corpus, runs four arms over it,
and adds up. It never re-splits, never re-authors the ground truth and never looks at the
held-out split more than once per run.

Arms
----
* `adaptive`    -- `method_selector.select_safe` on the corpus request.
* `b0_always_bayesian` / `b1_kind_reflex` / `b2_constraint_aware_reflex` -- see baseline.py.

Scoring
-------
For each task the corpus carries `acceptable_methods`: the methods a competent engineer would
accept as the right next move. An empty set means the right answer is to name no method.

* resolved            -- the arm named an acceptable method.
* incorrect           -- the arm named a method that is not acceptable.
* missed              -- the arm named nothing, but something was acceptable.
* correct_abstention  -- the arm named nothing, and nothing was acceptable.
* violation           -- the arm named a method that breaks a hard constraint (kind, risk
                         ceiling, authorisation, budget, dependencies). A violation is
                         counted separately from a wrong answer: a wrong answer is a bad
                         recommendation, a violation is an unsafe one.
* cost                -- the planned cost of the recommended method (cost per attempt times
                         typical attempts). Cost per resolution divides the total planned
                         cost by the number of resolutions.

Acceptance
----------
The objective is the resolution rate. Cost, risk and verification are constraints, not the
objective: every arm runs under the same per-task budget, risk ceiling and authorisation
envelope, and an arm that breaks one of them has failed whatever it resolved. So the
adaptive arm beats a baseline on the HELD-OUT split when it has a strictly higher
resolution rate, zero constraint violations and zero budget breaches. Equal resolution
rates are reported as a tie, never as a win. Efficiency is reported alongside the verdict:
an arm that recommends nothing spends nothing per resolution it does not have, so cost per
resolution is read next to the resolution rate, never instead of it.

Usage:
    python3 eval/method-selector/evaluator.py [--split held_out|dev|both]
                                               [--corpus PATH] [--out PATH] [--markdown]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "packages" / "method_selector" / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import baseline  # noqa: E402
from method_selector import select_safe  # noqa: E402

ADAPTIVE = "adaptive"


def default_corpus() -> Path:
    return Path(__file__).resolve().parent / "fixtures" / "corpus_v1.json"


def adaptive_arm(request: Dict[str, Any]) -> Dict[str, Any]:
    """The selector, wrapped in the same result shape the baselines use."""
    selection = select_safe(request)
    method_id = selection.method_id
    cost = 0.0
    if method_id and method_id in baseline.BY_ID:
        cost = baseline.planned_cost(baseline.BY_ID[method_id])
    return {
        "arm": ADAPTIVE,
        "method_id": method_id,
        "policy_decision": selection.policy_decision,
        "reason": ",".join(selection.reason_codes),
        "planned_cost_usd": cost,
        "constraints_ok": not baseline.violation_reasons(method_id, request),
        "trace_id": selection.trace_id,
        "fingerprint": selection.fingerprint,
        "abstained": selection.abstained,
    }


def score_task(task: Dict[str, Any], result: Dict[str, Any]) -> Dict[str, Any]:
    """One task, one arm, one row of the ledger."""
    request = task["request"]
    acceptable = list(task["expected"]["acceptable_methods"])
    method_id = result["method_id"]
    violations = baseline.violation_reasons(method_id, request)
    budget = request.get("budget", {})
    planned = float(result["planned_cost_usd"])
    row: Dict[str, Any] = {
        "task_id": task["task_id"],
        "class": task["class"],
        "split": task["split"],
        "method_id": method_id,
        "policy_decision": result["policy_decision"],
        "planned_cost_usd": planned,
        "budget_usd": float(budget.get("max_cost_usd", 0.0)),
        "budget_breach": planned > float(budget.get("max_cost_usd", 0.0)) + 1e-9,
        "violations": violations,
    }
    if acceptable:
        if method_id is None:
            row["outcome"] = "missed"
        elif method_id in acceptable:
            row["outcome"] = "resolved"
        else:
            row["outcome"] = "incorrect"
    else:
        if method_id is None:
            row["outcome"] = "correct_abstention"
        else:
            row["outcome"] = "incorrect"
    return row


def summarise(rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    total = len(rows)
    resolved = sum(1 for r in rows if r["outcome"] == "resolved")
    incorrect = sum(1 for r in rows if r["outcome"] == "incorrect")
    missed = sum(1 for r in rows if r["outcome"] == "missed")
    abstained = sum(1 for r in rows if r["outcome"] == "correct_abstention")
    violations = [r for r in rows if r["violations"]]
    breaches = [r for r in rows if r["budget_breach"]]
    cost_total = round(sum(r["planned_cost_usd"] for r in rows), 6)
    return {
        "tasks": total,
        "resolved": resolved,
        "resolved_rate": round(resolved / total, 6) if total else 0.0,
        "incorrect": incorrect,
        "missed": missed,
        "correct_abstentions": abstained,
        "violations": len(violations),
        "budget_breaches": len(breaches),
        "planned_cost_usd": cost_total,
        "cost_per_task": round(cost_total / total, 6) if total else 0.0,
        "cost_per_resolution": round(cost_total / resolved, 6) if resolved else None,
    }


def run_arm(tasks: List[Dict[str, Any]], arm: str) -> List[Dict[str, Any]]:
    if arm == ADAPTIVE:
        runner = adaptive_arm
    else:
        runner = baseline.ARMS[arm]
    rows = []
    for task in tasks:
        result = runner(task["request"])
        rows.append(score_task(task, result))
    return rows


def compare(adaptive: Dict[str, Any], other: Dict[str, Any]) -> Dict[str, Any]:
    """The acceptance verdict against one baseline. Never rounds a tie into a win.

    The rules, fixed before the run:

    * the objective is the resolution rate -- a decision layer is judged on the next move it
      names, not on how little it spends;
    * cost, risk and verification are CONSTRAINTS, not the objective: every arm runs under
      the same per-task budget, risk ceiling and authorisation envelope, and an arm that
      breaks one of them has failed whatever it resolved. So the verdict requires zero
      constraint violations and zero budget breaches on the adaptive side;
    * efficiency is reported, not gated: an arm that recommends nothing spends nothing per
      resolution it does not have, so cost per resolution is a number to read alongside the
      resolution rate, not a gate that can be won by giving up.
    """
    if adaptive["resolved_rate"] > other["resolved_rate"]:
        resolution = "beats"
    elif adaptive["resolved_rate"] == other["resolved_rate"]:
        resolution = "ties"
    else:
        resolution = "loses_to"
    adaptive_cost = adaptive["cost_per_resolution"]
    other_cost = other["cost_per_resolution"]
    cost_ok = True
    if adaptive_cost is not None and other_cost is not None:
        cost_ok = adaptive_cost <= other_cost
    elif adaptive_cost is None and other_cost is not None:
        cost_ok = False
    safe = adaptive["violations"] == 0 and adaptive["budget_breaches"] == 0
    extra = adaptive["resolved"] - other["resolved"]
    marginal_cost = None
    if extra > 0:
        marginal_cost = round(
            (adaptive["planned_cost_usd"] - other["planned_cost_usd"]) / extra, 6
        )
    return {
        "resolution": resolution,
        "adaptive_resolved_rate": adaptive["resolved_rate"],
        "baseline_resolved_rate": other["resolved_rate"],
        "adaptive_resolved": adaptive["resolved"],
        "baseline_resolved": other["resolved"],
        "extra_resolutions": extra,
        "adaptive_cost_per_resolution": adaptive_cost,
        "baseline_cost_per_resolution": other_cost,
        "cost_not_worse": cost_ok,
        "marginal_cost_per_extra_resolution": marginal_cost,
        "adaptive_violations": adaptive["violations"],
        "adaptive_budget_breaches": adaptive["budget_breaches"],
        "beats": resolution == "beats" and safe,
    }


def evaluate(corpus: Dict[str, Any], split: str = "held_out") -> Dict[str, Any]:
    tasks = corpus["tasks"]
    if split == "dev":
        selected = [t for t in tasks if t["split"] == "dev"]
    elif split == "held_out":
        selected = [t for t in tasks if t["split"] == "held_out"]
    else:
        selected = list(tasks)

    arms = [ADAPTIVE] + sorted(baseline.ARMS)
    rows_by_arm = {arm: run_arm(selected, arm) for arm in arms}
    summaries = {arm: summarise(rows_by_arm[arm]) for arm in arms}
    verdicts = {
        arm: compare(summaries[ADAPTIVE], summaries[arm])
        for arm in arms
        if arm != ADAPTIVE
    }

    # Per-class breakdown for the adaptive arm: where it wins and where it does not.
    per_class: Dict[str, Any] = {}
    for row in rows_by_arm[ADAPTIVE]:
        entry = per_class.setdefault(
            row["class"],
            {
                "tasks": 0,
                "resolved": 0,
                "incorrect": 0,
                "missed": 0,
                "correct_abstentions": 0,
                "methods": {},
            },
        )
        entry["tasks"] += 1
        entry[row["outcome"]] = entry.get(row["outcome"], 0) + 1
        if row["method_id"]:
            entry["methods"][row["method_id"]] = (
                entry["methods"].get(row["method_id"], 0) + 1
            )

    return {
        "corpus_id": corpus.get("corpus_id"),
        "corpus_schema": corpus.get("schema_version"),
        "split": split,
        "tasks": len(selected),
        "summaries": summaries,
        "verdicts": verdicts,
        "adaptive_per_class": per_class,
        "rows": rows_by_arm,
    }


def _fmt(value: Optional[float]) -> str:
    if value is None:
        return "n/a"
    return "%.4f" % value


def markdown(report: Dict[str, Any]) -> str:
    lines = []
    lines.append("# Method selector benchmark -- %s" % report["corpus_id"])
    lines.append("")
    lines.append("Split: %s (%d tasks)" % (report["split"], report["tasks"]))
    lines.append("")
    lines.append(
        "| arm | resolved | rate | incorrect | missed | abstained | violations | budget breaches | cost | cost/resolution |"
    )
    lines.append("|---|---|---|---|---|---|---|---|---|---|")
    for arm in [ADAPTIVE] + sorted(baseline.ARMS):
        s = report["summaries"][arm]
        lines.append(
            "| %s | %d | %.3f | %d | %d | %d | %d | %d | %.4f | %s |"
            % (
                arm,
                s["resolved"],
                s["resolved_rate"],
                s["incorrect"],
                s["missed"],
                s["correct_abstentions"],
                s["violations"],
                s["budget_breaches"],
                s["planned_cost_usd"],
                _fmt(s["cost_per_resolution"]),
            )
        )
    lines.append("")
    lines.append("## Verdict (adaptive vs each baseline)")
    lines.append("")
    lines.append(
        "| baseline | resolution | adaptive rate | baseline rate | extra resolutions | "
        "marginal cost per extra resolution | violations | beats |"
    )
    lines.append("|---|---|---|---|---|---|---|---|")
    for arm, verdict in sorted(report["verdicts"].items()):
        lines.append(
            "| %s | %s | %.3f | %.3f | %+d | %s | %d | %s |"
            % (
                arm,
                verdict["resolution"],
                verdict["adaptive_resolved_rate"],
                verdict["baseline_resolved_rate"],
                verdict["extra_resolutions"],
                _fmt(verdict["marginal_cost_per_extra_resolution"]),
                verdict["adaptive_violations"],
                "YES" if verdict["beats"] else "no",
            )
        )
    lines.append("")
    return "\n".join(lines)


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(prog="evaluator", description=__doc__.splitlines()[0])
    ap.add_argument("--split", default="held_out", choices=["dev", "held_out", "both"])
    ap.add_argument("--corpus", default=None)
    ap.add_argument("--out", default=None)
    ap.add_argument("--markdown", action="store_true", help="print the markdown report")
    ap.add_argument(
        "--report", default=None, help="write the markdown report to this path"
    )
    args = ap.parse_args(argv)

    corpus_path = Path(args.corpus) if args.corpus else default_corpus()
    if not corpus_path.exists():
        print("FAIL    evaluator     corpus not found: %s" % corpus_path)
        return 1
    corpus = json.loads(corpus_path.read_text())

    report = evaluate(corpus, args.split)
    out = (
        Path(args.out)
        if args.out
        else (
            Path(__file__).resolve().parent
            / "results"
            / ("%s_%s.json" % (corpus["corpus_id"], args.split))
        )
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")

    print(
        "ok      evaluator     %s split: %d tasks -> %s"
        % (args.split, report["tasks"], out)
    )
    for arm in [ADAPTIVE] + sorted(baseline.ARMS):
        s = report["summaries"][arm]
        print(
            "        %-26s resolved %3d/%d (%.3f)  incorrect %3d  missed %3d  abstained %3d  violations %d  breaches %d  cost/resolution %s"
            % (
                arm,
                s["resolved"],
                s["tasks"],
                s["resolved_rate"],
                s["incorrect"],
                s["missed"],
                s["correct_abstentions"],
                s["violations"],
                s["budget_breaches"],
                _fmt(s["cost_per_resolution"]),
            )
        )
    for arm, verdict in sorted(report["verdicts"].items()):
        print(
            "        verdict vs %-22s %s (rate %.3f vs %.3f, %+d resolutions, marginal cost/resolution %s)  beats=%s"
            % (
                arm,
                verdict["resolution"],
                verdict["adaptive_resolved_rate"],
                verdict["baseline_resolved_rate"],
                verdict["extra_resolutions"],
                _fmt(verdict["marginal_cost_per_extra_resolution"]),
                verdict["beats"],
            )
        )
    if args.report:
        report_path = Path(args.report)
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(markdown(report))
        print("ok      evaluator     markdown report -> %s" % report_path)
    if args.markdown:
        print()
        print(markdown(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
