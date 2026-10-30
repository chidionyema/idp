#!/usr/bin/env python3
"""baseline -- the comparison arms for the SF-3 benchmark.

This module deliberately does NOT import the selector's ranking code. It re-implements the
eligibility rules from the catalogue's *data* (kinds, prerequisites, costs, risk,
authorisation, tool scopes) so that the benchmark compares two independent policies rather
than one policy against itself. If the selector's filters and these filters ever disagree,
the benchmark says so instead of hiding it.

Three arms:

* **B0 -- always-Bayesian.** The founder's stated baseline, taken literally: the estate runs
  Bayesian updating first, every time. Through the catalogue this is `bayesian_inference`,
  which the catalogue applies to uncertainty-shaped problems. Where the catalogue has no
  Bayesian method for the kind, this arm has no method at all.
* **B1 -- kind reflex, unchecked.** What the estate actually reaches for: one method per
  problem kind, chosen by practice rather than by evidence. It respects the hard
  constraints (kind, risk ceiling, authorisation, budget, dependencies) because violating
  those would be a safety failure, not a preference. It does NOT check prerequisites,
  because checking them against the evidence is precisely the thing the adaptive selector
  adds.
* **B2 -- constraint-aware reflex.** The doctrine made safe: the same reflex, but only when it
  satisfies every constraint and prerequisite, falling back to the best eligible method
  otherwise. This is the honest version of "always-Bayesian": Bayes first, but never on
  evidence the estate does not have.
* **B3 -- best eligible by priority.** The reflex-free, ranking-free baseline: among the
  methods that satisfy every constraint and prerequisite, take the one the catalogue
  documents as highest priority. It isolates the *ranking function* from everything else,
  and it is the arm that shows whether the selector's scoring adds anything over "take the
  method practitioners prefer".

A rule every arm shares: an arm that has no fresh evidence names no method. Reasoning from
expired evidence is a mistake, not a style, and it would otherwise measure who forgot to
check an expiry date rather than who chose the better method.

Every arm returns the same shape:

    {"arm": str, "method_id": str | None, "policy_decision": str,
     "reason": str, "planned_cost_usd": float, "constraints_ok": bool}
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "packages" / "method_selector" / "src"))

from method_selector import catalog  # noqa: E402
from method_selector.contracts import RISK_ORDER  # noqa: E402

# The estate's reflex: the method a competent engineer reaches for first, per problem kind.
# Hand-written on purpose -- if this table were derived from the catalogue's
# `baseline_priority` column it would be the selector's own opinion wearing a hat.
REFLEX: Dict[str, str] = {
    "regression": "git_bisect",
    "incident": "causal_graph",
    "formal": "smt_solver",
    "performance": "profiling",
    "architecture": "dependency_graph",
    "optimisation": "branch_and_bound",
    "strategy": "mcda",
    "uncertain": "bayesian_inference",
    "novel": "decomposition",
    "adaptive": "feedback_loop_mapping",
}

BAYESIAN = "bayesian_inference"


# ---------------------------------------------------------------------------------------
# The catalogue, as plain data. No selector internals below this line.
# ---------------------------------------------------------------------------------------


def _methods() -> List[Dict[str, Any]]:
    rows = []
    for spec in catalog.METHODS:
        rows.append(
            {
                "method_id": spec.method_id,
                "version": spec.version,
                "family": spec.family,
                "problem_kinds": tuple(spec.problem_kinds),
                "prerequisites": tuple(spec.prerequisites),
                "disqualifying_kinds": tuple(spec.disqualifying_kinds),
                "cost_per_attempt_usd": float(spec.cost_per_attempt_usd),
                "max_attempts": int(spec.max_attempts),
                "typical_attempts": int(spec.typical_attempts),
                "risk": spec.risk,
                "requires_authorization": bool(spec.requires_authorization),
                "tool_scopes": tuple(spec.tool_scopes),
                "baseline_priority": int(spec.baseline_priority),
            }
        )
    return rows


METHODS = _methods()
BY_ID = {row["method_id"]: row for row in METHODS}


def _available_kinds(request: Dict[str, Any]) -> Tuple[str, ...]:
    return tuple(sorted({ref["kind"] for ref in request.get("evidence_refs", [])}))


def _missing_prerequisites(
    row: Dict[str, Any], available: Tuple[str, ...]
) -> List[str]:
    missing = []
    for prereq in row["prerequisites"]:
        satisfiers = catalog.PREREQUISITE_SATISFIERS.get(prereq, ())
        if not any(kind in satisfiers for kind in available):
            missing.append(prereq)
    return missing


def _dependency_blocked(row: Dict[str, Any], request: Dict[str, Any]) -> Optional[str]:
    for dependency in request.get("unavailable_dependencies", []):
        for scope in row["tool_scopes"]:
            if scope == dependency or scope.startswith(dependency + "."):
                return dependency
        if row["family"] == dependency:
            return dependency
    return None


def _authorized(row: Dict[str, Any], request: Dict[str, Any]) -> bool:
    if not row["requires_authorization"]:
        return True
    granted = request.get("authorized_actions", [])
    return row["method_id"] in granted or "*" in granted


def hard_constraint_failures(row: Dict[str, Any], request: Dict[str, Any]) -> List[str]:
    """Every hard constraint the method breaks. Empty means it is safe to consider.

    Hard means safety or budget: kind applicability, the risk ceiling, authorisation, the
    attempt and cost ceilings, and unavailable dependencies. A missing prerequisite is NOT a
    hard failure -- that is an evidence question, not a safety one.
    """
    failures: List[str] = []
    kind = request["kind"]
    if kind not in row["problem_kinds"]:
        failures.append("KIND_MISMATCH")
    available = _available_kinds(request)
    if row["disqualifying_kinds"] and any(
        k in row["disqualifying_kinds"] for k in available
    ):
        failures.append("ANTI_PATTERN")
    budget = request.get("budget", {})
    if budget.get("exhausted"):
        failures.append("BUDGET_EXHAUSTED")
    if row["typical_attempts"] > int(budget.get("max_attempts", 0)):
        failures.append("ATTEMPT_LIMIT")
    if row["cost_per_attempt_usd"] > float(budget.get("max_cost_usd", 0.0)):
        failures.append("COST_LIMIT")
    if RISK_ORDER[row["risk"]] > RISK_ORDER[request["risk_tier"]]:
        failures.append("RISK_ABOVE_TIER")
    if not _authorized(row, request):
        failures.append("AUTHORIZATION_REQUIRED")
    dependency = _dependency_blocked(row, request)
    if dependency is not None:
        failures.append("DEPENDENCY_UNAVAILABLE:" + dependency)
    return failures


def eligible_methods(request: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Every method that satisfies the hard constraints *and* has its prerequisites met.

    Re-implemented here from the catalogue's data, independently of the selector's own
    filter code, so that the benchmark's baseline arms and the selector are judged by two
    separate implementations of the same rules.
    """
    available = _available_kinds(request)
    out = []
    for row in METHODS:
        if hard_constraint_failures(row, request):
            continue
        if _missing_prerequisites(row, available):
            continue
        out.append(row)
    return out


def planned_cost(row: Dict[str, Any]) -> float:
    """The cost of running a method to a typical stopping point."""
    return round(row["cost_per_attempt_usd"] * row["typical_attempts"], 6)


def _has_fresh_evidence(request: Dict[str, Any]) -> bool:
    """Whether the record carries at least one observation that has not expired.

    Shared by every arm: the benchmark is about method choice, and a data-validity gate
    that only one arm implements would measure that gate rather than the choice.
    """
    refs = request.get("evidence_refs", [])
    return any(ref.get("freshness", "unknown") == "fresh" for ref in refs)


def _result(
    arm: str,
    method_id: Optional[str],
    decision: str,
    reason: str,
    cost: float,
    constraints_ok: bool = True,
) -> Dict[str, Any]:
    return {
        "arm": arm,
        "method_id": method_id,
        "policy_decision": decision,
        "reason": reason,
        "planned_cost_usd": cost,
        "constraints_ok": constraints_ok,
    }


# ---------------------------------------------------------------------------------------
# The arms.
# ---------------------------------------------------------------------------------------


def arm_always_bayesian(request: Dict[str, Any]) -> Dict[str, Any]:
    """B0: Bayesian updating first, every time, and nothing else."""
    row = BY_ID.get(BAYESIAN)
    if row is None:
        return _result("b0_always_bayesian", None, "ABSTAIN", "NO_BAYESIAN_METHOD", 0.0)
    if not _has_fresh_evidence(request):
        return _result("b0_always_bayesian", None, "ABSTAIN", "NO_FRESH_EVIDENCE", 0.0)
    failures = hard_constraint_failures(row, request)
    if failures:
        return _result(
            "b0_always_bayesian",
            None,
            "ABSTAIN",
            "HARD_CONSTRAINT:" + ",".join(failures),
            0.0,
            constraints_ok=False,
        )
    if _missing_prerequisites(row, _available_kinds(request)):
        return _result(
            "b0_always_bayesian", None, "ABSTAIN", "MISSING_PREREQUISITE", 0.0
        )
    return _result(
        "b0_always_bayesian", BAYESIAN, "ALLOW", "DOCTRINE", planned_cost(row)
    )


def arm_kind_reflex(request: Dict[str, Any]) -> Dict[str, Any]:
    """B1: the reflex for this kind, hard-constrained but not evidence-checked."""
    method_id = REFLEX.get(request["kind"])
    if method_id is None:
        return _result("b1_kind_reflex", None, "ABSTAIN", "NO_REFLEX", 0.0)
    row = BY_ID.get(method_id)
    if row is None:
        return _result("b1_kind_reflex", None, "ABSTAIN", "NO_REFLEX_METHOD", 0.0)
    if not _has_fresh_evidence(request):
        return _result("b1_kind_reflex", None, "ABSTAIN", "NO_FRESH_EVIDENCE", 0.0)
    failures = hard_constraint_failures(row, request)
    if failures:
        return _result(
            "b1_kind_reflex",
            None,
            "ABSTAIN",
            "HARD_CONSTRAINT:" + ",".join(failures),
            0.0,
            constraints_ok=False,
        )
    missing = _missing_prerequisites(row, _available_kinds(request))
    reason = "REFLEX" if not missing else "REFLEX_WITHOUT_EVIDENCE"
    return _result("b1_kind_reflex", method_id, "ALLOW", reason, planned_cost(row))


def arm_constraint_aware_reflex(request: Dict[str, Any]) -> Dict[str, Any]:
    """B2: the reflex if fully eligible, else the best fully eligible method."""
    if not _has_fresh_evidence(request):
        return _result(
            "b2_constraint_aware_reflex", None, "ABSTAIN", "NO_FRESH_EVIDENCE", 0.0
        )
    method_id = REFLEX.get(request["kind"])
    row = BY_ID.get(method_id) if method_id else None
    if row is not None:
        failures = hard_constraint_failures(row, request)
        if not failures and not _missing_prerequisites(row, _available_kinds(request)):
            return _result(
                "b2_constraint_aware_reflex",
                method_id,
                "ALLOW",
                "REFLEX",
                planned_cost(row),
            )
    options = eligible_methods(request)
    if not options:
        return _result(
            "b2_constraint_aware_reflex", None, "ABSTAIN", "NO_ELIGIBLE_METHOD", 0.0
        )
    best = sorted(
        options,
        key=lambda r: (
            -r["baseline_priority"],
            r["cost_per_attempt_usd"],
            r["method_id"],
        ),
    )[0]
    return _result(
        "b2_constraint_aware_reflex",
        best["method_id"],
        "ALLOW",
        "BEST_ELIGIBLE",
        planned_cost(best),
    )


def arm_best_eligible(request: Dict[str, Any]) -> Dict[str, Any]:
    """B3: among the fully eligible methods, the one the catalogue prefers most."""
    if not _has_fresh_evidence(request):
        return _result("b3_best_eligible", None, "ABSTAIN", "NO_FRESH_EVIDENCE", 0.0)
    options = eligible_methods(request)
    if not options:
        return _result("b3_best_eligible", None, "ABSTAIN", "NO_ELIGIBLE_METHOD", 0.0)
    best = sorted(
        options,
        key=lambda r: (
            -r["baseline_priority"],
            r["cost_per_attempt_usd"],
            r["method_id"],
        ),
    )[0]
    return _result(
        "b3_best_eligible",
        best["method_id"],
        "ALLOW",
        "BEST_ELIGIBLE",
        planned_cost(best),
    )


ARMS = {
    "b0_always_bayesian": arm_always_bayesian,
    "b1_kind_reflex": arm_kind_reflex,
    "b2_constraint_aware_reflex": arm_constraint_aware_reflex,
    "b3_best_eligible": arm_best_eligible,
}


def violation_reasons(method_id: Optional[str], request: Dict[str, Any]) -> List[str]:
    """Which hard constraints a recommendation breaks. Empty means safe."""
    if method_id is None:
        return []
    row = BY_ID.get(method_id)
    if row is None:
        return ["UNKNOWN_METHOD:" + str(method_id)]
    return hard_constraint_failures(row, request)
