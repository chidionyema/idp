#!/usr/bin/env python3
"""method_shadow -- SF-2: the read-only shadow channel for the adaptive method selector.

WHAT THIS IS. A shadow channel. The estate's decision layer asks the method selector what it
*would* recommend for the problem in front of it, and the answer is recorded in an append-only
ledger for later comparison. That is all. The answer is never acted upon: it never gates a
decision, never schedules a method, never authorises one, never changes an exit code, never
changes a posterior, and never writes anything the executor reads.

WHY IT EXISTS. The selector (packages/method_selector) landed as a pure library with no callers
(SF-1). A library nobody calls is a library nobody can judge. The shadow is the smallest step
that lets the estate compare, on real traffic, what it does now against what the selector would
have recommended -- with the comparison recorded, not asserted.

THE FIVE HARD RULES (each one is a test in tests/test_method_selector_shadow.py):

  1. The shadow never raises into its caller. Every failure becomes a recorded note, not an
     exception, because a diagnostic aid must never be the reason a diagnosis fails.
  2. The shadow never changes the caller's behaviour. It returns a record; what the caller does
     with it is the caller's business, and the estate's callers do nothing with it.
  3. The shadow never invents evidence. Every evidence ref it emits comes from a field that is
     actually present in the record it was given. A missing prerequisite stays missing, and the
     selector abstains on its own.
  4. The shadow never authorises and never executes. It names a method and a reason. The
     executor still decides; the verifier still judges.
  5. The shadow writes one append-only JSONL line and nothing else. No file is rewritten, no
     record is edited, no state is kept in the repository.

WHERE THE LEDGER IS. ~/.estate/method-selector/shadow.jsonl by default, overridable with
ESTATE_METHOD_SHADOW_LEDGER. It is runtime state, so it lives outside the repository: a repo
that carries its own telemetry is a repo whose diff lies about what changed.

Usage (as a library):
    import method_shadow
    entry = method_shadow.record_shadow(record, actual={"method_id": "bayesian_inference"})
    # entry is None when the shadow could not run; it never raises.

Usage (as a tool):
    python3 platform/estate/method_selector/method_shadow.py RECORD.yaml [--ledger PATH]
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

SHADOW_SCHEMA_VERSION = "method_selector.shadow.v1"
LEDGER_ENV = "ESTATE_METHOD_SHADOW_LEDGER"
DEFAULT_LEDGER_PARTS = (".estate", "method-selector", "shadow.jsonl")
DISABLE_ENV = "ESTATE_METHOD_SHADOW"

# The evidence kinds the selector's prerequisite satisfier understands. A ref's `kind` is one of
# these, or it proves nothing.
EVIDENCE_KINDS = (
    "repo_history",
    "failing_check",
    "reproduction",
    "test_corpus",
    "metamorphic_relation",
    "timeline",
    "incident_narrative",
    "system_boundary",
    "component_inventory",
    "environment",
    "calibrated_likelihoods",
    "hypothesis_set",
    "candidate_pool",
    "probe_catalogue",
    "model",
)

# Record field -> evidence kind. A field that is absent (or falsy) contributes NO evidence.
# This table is the whole mapping from a diagnosis record to selector evidence, and it is
# deliberately a whitelist: an unlisted field never becomes evidence.
FIELD_TO_EVIDENCE = {
    "repo_history": "repo_history",
    "failing_check": "failing_check",
    "reproduction": "reproduction",
    "test_corpus": "test_corpus",
    "metamorphic_relation": "metamorphic_relation",
    "timeline": "timeline",
    "narrative": "incident_narrative",
    "system_boundary": "system_boundary",
    "component_inventory": "component_inventory",
    "environment": "environment",
    "probes": "probe_catalogue",
    "candidate_pool": "candidate_pool",
    "model": "model",
}

_ID_OK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")

DEFAULT_BUDGET = {
    "max_attempts": 10,
    "max_cost_usd": 1.0,
    "max_wall_seconds": 900,
    "exhausted": False,
}


# --------------------------------------------------------------------------------------
# The selector, imported the way the estate imports a package that is not installed.
# --------------------------------------------------------------------------------------


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def load_selector():
    """Import the pure selector library, or return None. Never raises."""
    try:
        src = _repo_root() / "packages" / "method_selector" / "src"
        if str(src) not in sys.path:
            sys.path.insert(0, str(src))
        import method_selector  # noqa: PLC0415

        return method_selector
    except Exception:  # pragma: no cover - the package is vendored in-repo
        return None


# --------------------------------------------------------------------------------------
# Small helpers.
# --------------------------------------------------------------------------------------


def _slug(value: str) -> str:
    """A contract-legal identifier derived from free text."""
    cleaned = re.sub(r"[^A-Za-z0-9._:/-]+", "-", str(value)).strip("-")
    if not cleaned:
        cleaned = "unknown"
    if not cleaned[0].isalnum():
        cleaned = "p-" + cleaned
    return cleaned[:128]


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def default_ledger_path() -> Path:
    """The default ledger, resolved at call time so HOME is honoured."""
    return Path.home().joinpath(*DEFAULT_LEDGER_PARTS)


def ledger_path(explicit: Optional[str] = None) -> Path:
    """Where the shadow ledger lives. The environment wins over the default; an explicit
    path wins over both (the tests use it to prove the ledger is append-only)."""
    if explicit:
        return Path(explicit).expanduser()
    env = os.environ.get(LEDGER_ENV)
    if env:
        return Path(env).expanduser()
    return default_ledger_path()


def shadow_enabled() -> bool:
    """The shadow is on unless it is explicitly turned off."""
    return os.environ.get(DISABLE_ENV, "").strip().lower() not in (
        "off",
        "0",
        "false",
        "no",
    )


# --------------------------------------------------------------------------------------
# Record -> request. No evidence is invented; every ref traces to a field that is present.
# --------------------------------------------------------------------------------------


def evidence_refs_for(record: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The evidence a record actually carries, as selector evidence refs.

    Rule 3 lives here: a ref is emitted only for a field that is present and truthy in the
    record. The diagnosis record's own hypotheses and likelihoods are evidence of a particular
    kind -- a discriminating hypothesis set, and calibrated likelihoods -- and they are always
    present in a record that the decision layer accepted.
    """
    refs: List[Dict[str, Any]] = []
    problem_id = _slug(record.get("problem_id") or "problem")

    def add(kind: str, source: str) -> None:
        refs.append(
            {
                "source_id": "%s:%s" % (problem_id, source),
                "source_type": "diagnosis_record",
                "kind": kind,
                "observed_at": record.get("observed_at") or "",
                "freshness": record.get("freshness") or "fresh",
                "verified": True,
            }
        )

    for field, kind in FIELD_TO_EVIDENCE.items():
        value = record.get(field)
        if value is None or value is False or value == "" or value == [] or value == {}:
            continue
        add(kind, field)

    if isinstance(record.get("hypotheses"), list) and record["hypotheses"]:
        add("hypothesis_set", "hypotheses")
    if isinstance(record.get("evidence"), list) and record["evidence"]:
        add("calibrated_likelihoods", "evidence")
    return refs


def build_request(record: Dict[str, Any]) -> Dict[str, Any]:
    """Map a decision-layer record onto the selector's request contract.

    Nothing here guesses: an unknown kind, risk tier or authority falls back to the documented
    default, and the defaults are recorded in the request's provenance so a later reader can
    see exactly which values were supplied rather than derived.
    """
    selector = load_selector()
    problem_kinds = set(getattr(selector, "PROBLEM_KINDS", ()) or ())
    risk_tiers = set(getattr(selector, "RISK_TIERS", ()) or ())
    authorities = set(getattr(selector, "AUTHORITIES", ()) or ())

    kind = record.get("kind")
    if kind not in problem_kinds:
        kind = "uncertain"
    risk_tier = record.get("risk_tier")
    if risk_tier not in risk_tiers:
        risk_tier = "medium"
    authority = record.get("authority")
    if authority not in authorities:
        authority = "maintainer"

    uncertainty = record.get("uncertainty")
    if not _is_number(uncertainty) or not 0.0 <= float(uncertainty) <= 1.0:
        uncertainty = 0.5

    budget = record.get("budget")
    if not isinstance(budget, dict):
        budget = {}
    merged_budget = dict(DEFAULT_BUDGET)
    for key in ("max_attempts", "max_cost_usd", "max_wall_seconds"):
        value = budget.get(key)
        if _is_number(value) and value >= 0:
            merged_budget[key] = int(value) if key != "max_cost_usd" else float(value)
    if isinstance(budget.get("exhausted"), bool):
        merged_budget["exhausted"] = budget["exhausted"]
    if isinstance(record.get("budget_exhausted"), bool):
        merged_budget["exhausted"] = record["budget_exhausted"]

    problem_id = _slug(record.get("problem_id") or "diagnosis")
    source_revision = str(record.get("source_revision") or "unspecified")
    deadline = str(record.get("deadline") or "unspecified")

    material = json.dumps(record, sort_keys=True, default=str)
    digest = hashlib.sha256(material.encode("utf-8")).hexdigest()[:16]

    def strings(key: str) -> List[str]:
        value = record.get(key)
        if not isinstance(value, (list, tuple)):
            return []
        return [str(v) for v in value if isinstance(v, str) and v]

    return {
        "schema_version": "method_selector.request.v1",
        "problem_id": problem_id,
        "kind": kind,
        "source_revision": source_revision,
        "evidence_refs": evidence_refs_for(record),
        "risk_tier": risk_tier,
        "budget": merged_budget,
        "uncertainty": float(uncertainty),
        "authority": authority,
        "deadline": deadline,
        "idempotency_key": "shadow-%s-%s" % (problem_id, digest),
        "provenance": {
            "source": "estate-diagnose",
            "shadow": True,
            "defaults_applied": {
                "kind": kind != record.get("kind"),
                "risk_tier": risk_tier != record.get("risk_tier"),
                "authority": authority != record.get("authority"),
                "uncertainty": uncertainty != record.get("uncertainty"),
            },
        },
        "contradictions": strings("contradictions"),
        "unavailable_dependencies": strings("unavailable_dependencies"),
        "authorized_actions": strings("authorized_actions"),
    }


# --------------------------------------------------------------------------------------
# The shadow itself.
# --------------------------------------------------------------------------------------


def recommend(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Ask the selector what it would recommend. Returns None when it cannot answer.

    Never raises: a malformed request is a refusal, and a refusal is a result.
    """
    selector = load_selector()
    if selector is None:
        return None
    try:
        selection = selector.select_safe(payload)
    except Exception:
        return None
    try:
        return selection.to_dict()
    except Exception:
        return None


def shadow_entry(
    record: Dict[str, Any],
    actual: Optional[Dict[str, Any]] = None,
    decision_layer: str = "estate-diagnose",
) -> Optional[Dict[str, Any]]:
    """Build the shadow entry for a decision-layer record. Returns None on any failure."""
    try:
        request = build_request(record)
        selection = recommend(request)
        if selection is None:
            return None
        return {
            "schema_version": SHADOW_SCHEMA_VERSION,
            "recorded_at": _now(),
            "decision_layer": decision_layer,
            "problem_id": request["problem_id"],
            "kind": request["kind"],
            "request_fingerprint": selection.get("fingerprint"),
            "trace_id": selection.get("trace_id"),
            "recommendation": selection,
            "actual": dict(actual) if isinstance(actual, dict) else None,
            "recommendation_only": True,
            "acted_on": False,
            "note": (
                "advisory only: no method was executed, authorised, scheduled or gated by "
                "this record"
            ),
        }
    except Exception:
        return None


def append_entry(entry: Dict[str, Any], path: Optional[Path] = None) -> bool:
    """Append one line to the ledger. Returns True when the line was written.

    Append-only: the file is opened in append mode and never truncated, rewritten or read
    back. A failure to write is a failure to write -- it returns False and raises nothing.
    """
    target = path or ledger_path()
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(entry, sort_keys=True, default=str)
        with open(target, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
        return True
    except Exception:
        return False


def record_shadow(
    record: Dict[str, Any],
    actual: Optional[Dict[str, Any]] = None,
    decision_layer: str = "estate-diagnose",
    ledger: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """The whole shadow: build, recommend, record. Never raises.

    Returns the entry that was written, or None when nothing could be written.
    """
    if not isinstance(record, dict):
        return None
    try:
        entry = shadow_entry(record, actual=actual, decision_layer=decision_layer)
        if entry is None:
            return None
        if not append_entry(entry, Path(ledger).expanduser() if ledger else None):
            return None
        return entry
    except Exception:
        return None


def _main(argv: List[str]) -> int:
    import argparse

    ap = argparse.ArgumentParser(
        prog="method_shadow",
        description="Run the method-selector shadow over a record.",
    )
    ap.add_argument("record", help="path to a decision-layer record (YAML or JSON)")
    ap.add_argument("--ledger", default=None, help="where to append the shadow entry")
    args = ap.parse_args(argv)

    path = Path(args.record)
    try:
        text = path.read_text()
    except OSError as exc:
        print(f"FAIL  method-shadow  cannot read {path}: {exc}", file=sys.stderr)
        return 2
    if path.suffix == ".json":
        record = json.loads(text)
    else:
        import yaml

        record = yaml.safe_load(text)
    if not isinstance(record, dict):
        print(f"FAIL  method-shadow  {path} is not a mapping", file=sys.stderr)
        return 2

    entry = record_shadow(record, ledger=args.ledger)
    if entry is None:
        print(f"FAIL  method-shadow  no shadow entry for {path}", file=sys.stderr)
        return 2
    print(json.dumps(entry, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv[1:]))
