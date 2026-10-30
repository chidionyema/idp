#!/usr/bin/env python3
"""audit -- read the committed corpus and show, class by class, what each arm answered.

This is the falsifier for the corpus's ground truth. If the acceptable-method sets had been
derived from the selector's own ranking, this table would show the adaptive arm and the
baseline arms agreeing everywhere the ground truth is generous, and disagreeing exactly
where it is strict -- the signature of a corpus rigged to flatter the selector. What it
should show instead is the arms differing in the places where the *semantics* differ (a
posterior with a probe catalogue in front of it, a narrative with no timeline), and the
baselines failing the classes whose acceptable set is empty for reasons the evidence makes
obvious.

Usage:
    python3 eval/method-selector/audit.py [--split held_out|dev|both] [--classes a,b]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[1] / "packages" / "method_selector" / "src"))

import baseline  # noqa: E402
from evaluator import ADAPTIVE, adaptive_arm, default_corpus  # noqa: E402


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(prog="audit", description=__doc__.splitlines()[0])
    ap.add_argument("--split", default="both", choices=["dev", "held_out", "both"])
    ap.add_argument("--corpus", default=None)
    ap.add_argument("--classes", default=None, help="comma separated class names")
    args = ap.parse_args(argv)

    corpus_path = Path(args.corpus) if args.corpus else default_corpus()
    corpus = json.loads(corpus_path.read_text())
    wanted = set(args.classes.split(",")) if args.classes else None

    tasks = corpus["tasks"]
    if args.split != "both":
        tasks = [t for t in tasks if t["split"] == args.split]

    grouped: Dict[str, List[Dict[str, Any]]] = {}
    for task in tasks:
        if wanted and task["class"] not in wanted:
            continue
        grouped.setdefault(task["class"], []).append(task)

    print("corpus %s (%s)" % (corpus["corpus_id"], corpus_path))
    print()
    header = "%-34s %-26s %-22s %-22s %-22s %-22s" % (
        "class",
        "acceptable",
        "adaptive",
        "b1 reflex",
        "b2 constraint-aware",
        "b3 best eligible",
    )
    print(header)
    print("-" * len(header))
    for name in sorted(grouped):
        rows = grouped[name]
        acceptable = sorted(
            {m for r in rows for m in r["expected"]["acceptable_methods"]}
        )
        picks: Dict[str, set] = {ADAPTIVE: set(), "b1": set(), "b2": set(), "b3": set()}
        for task in rows:
            request = task["request"]
            picks[ADAPTIVE].add(adaptive_arm(request)["method_id"] or "(none)")
            picks["b1"].add(baseline.arm_kind_reflex(request)["method_id"] or "(none)")
            picks["b2"].add(
                baseline.arm_constraint_aware_reflex(request)["method_id"] or "(none)"
            )
            picks["b3"].add(
                baseline.arm_best_eligible(request)["method_id"] or "(none)"
            )
        print(
            "%-34s %-26s %-22s %-22s %-22s %-22s"
            % (
                name,
                ",".join(acceptable) or "(abstain)",
                ",".join(sorted(picks[ADAPTIVE])),
                ",".join(sorted(picks["b1"])),
                ",".join(sorted(picks["b2"])),
                ",".join(sorted(picks["b3"])),
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
