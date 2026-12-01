"""Evidence-based Greenlane batch policy and exact-root-cause failure memory.

Only advises candidate formation and repeats. Has no merge authority, external
state, credentials, model decisions, or ability to bypass required checks.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Mapping, Sequence

_HISTORY = 120
_SIZES = (1, 2, 4, 8)
_GATE = re.compile(r"\b(?:fast-gate|offline-gate|claim-gate|dof-gate|executes-gate)\b")
_URL = re.compile(r"https?://\S+")
_SHA = re.compile(r"\b[0-9a-f]{12,40}\b")
_DIAGNOSIS = re.compile(
    r"\b(?:FAIL|ERROR|violation|invalid|refused|missing|coverage)\b", re.I
)


@dataclass(frozen=True)
class Decision:
    size: int
    observed: int
    pass_probability: float
    predicted_ci_per_lane: float

    def receipt(self) -> dict:
        return {
            "mode": "adaptive",
            "size": self.size,
            "observed": self.observed,
            "pass_probability": round(self.pass_probability, 3),
            "predicted_ci_per_lane": round(self.predicted_ci_per_lane, 3),
        }


def fingerprint(reason: str) -> str:
    """Only stable, specific gate diagnoses qualify; bare red checks do not."""
    if not reason or "--" not in reason:
        return ""
    lower = reason.lower()
    if any(
        w in lower for w in ("flaky", "timed out", "timeout", "rate limit", "http 405")
    ):
        return ""
    gate = _GATE.search(lower)
    if not gate:
        return ""
    diagnosis = reason.rsplit("--", 1)[-1].strip()
    diagnosis = _URL.sub("", diagnosis)
    diagnosis = _SHA.sub("<sha>", diagnosis)
    diagnosis = " ".join(diagnosis.lower().split())
    if len(diagnosis) < 25 or not _DIAGNOSIS.search(diagnosis):
        return ""
    return hashlib.sha256((gate.group() + "\0" + diagnosis).encode()).hexdigest()[:20]


def repeated_exact_failure(
    history: Sequence[Mapping], lane: str, head: str, base: str, cause: str
) -> bool:
    """Never equate different heads, main baselines or failure signatures."""
    return bool(cause) and any(
        row.get("base_full") == base
        and row.get("members") == [lane]
        and row.get("heads") == [head]
        and row.get("failure_id") == cause
        and row.get("outcome") in ("red", "land-refused")
        for row in history[-_HISTORY:]
    )


def _expected_checks(batch: int, p: float) -> float:
    """Proxy for CI executions, including a failed batch's bisection tree."""
    checks = 1.0
    depth = 1
    while (1 << depth) <= batch:
        children = 1 << depth
        parent_size = batch // (children // 2)
        checks += children * (1.0 - p**parent_size)
        depth += 1
    return checks


BASE_BLAME_LANES = 3
_JOB = re.compile(r"--\s*([A-Za-z0-9_./ -]+?)\s*>")


def failing_job(reason: str) -> str:
    """The job a red candidate failed in ("security-scan", "lane-tests"), or "" when unnamed."""
    m = _JOB.search(reason or "")
    return m.group(1).strip().lower() if m else ""


def base_blamed(history: Sequence[Mapping]) -> frozenset[tuple[str, str]]:
    """(base, failing job) pairs whose reds measure the base, not the lanes (2026-12-01).

    Main froze at 064bf0a04 for 35 hours: 31 single-lane candidates went red on that one base,
    most in the same job (security-scan, once the base's trivy waivers expired), and none
    landed on it. Counted as lane failures they taught the policy pass_probability 0.605 and a
    batch of 2, and the queue drained mostly one lane at a time (53 of the last 60 batches).
    When at least BASE_BLAME_LANES distinct lanes fail ALONE in the SAME job on the SAME base
    and nothing landed on that base, the common cause is the base: those reds say nothing
    about any lane. A lane failing a job no other lane fails still counts against itself, and
    one landing on the base clears it, because then the base could pass.
    """
    lanes: dict[tuple[str, str], set[str]] = {}
    landed: set[str] = set()
    for row in history:
        base, names = row.get("base_full"), row.get("members")
        if not isinstance(base, str) or not isinstance(names, list) or not names:
            continue
        if row.get("outcome") == "landed":
            landed.add(base)
        elif row.get("outcome") in ("red", "land-refused") and len(names) == 1:
            job = failing_job(str(row.get("reason") or ""))
            if job:
                lanes.setdefault((base, job), set()).add(str(names[0]))
    return frozenset(
        key
        for key, ls in lanes.items()
        if len(ls) >= BASE_BLAME_LANES and key[0] not in landed
    )


def choose_batch_size(
    history: Sequence[Mapping], waiting: int, ceiling: int, overhead: float = 0.30
) -> Decision:
    """Evaluate bounded alternative sizes on one observation per exact lane/head/base.

    Historical states lacking exact member SHAs cannot train the policy. A
    conservative two-lane cold start collects new evidence; no training sample
    is fabricated by counting retries as independent outcomes.
    """
    cap = max(1, min(waiting, ceiling))
    observations: dict[tuple[str, str, str], bool] = {}
    blamed = base_blamed(history[-_HISTORY:])
    for row in history[-_HISTORY:]:
        names, heads, base = row.get("members"), row.get("heads"), row.get("base_full")
        if (
            not isinstance(names, list)
            or not names
            or not isinstance(heads, list)
            or len(heads) != len(names)
            or not isinstance(base, str)
            or len(base) != 40
        ):
            continue
        outcome = row.get("outcome")
        if outcome == "landed":
            # A passing combined candidate proves ALL participating heads
            # succeeded in context. Ignoring these positives caused severe
            # survivor/selection bias: only isolated failure-heads trained.
            for name, head in zip(names, heads):
                observations.setdefault((str(name), str(head), base), True)
        elif (
            outcome in ("red", "land-refused")
            and len(names) == 1
            and (base, failing_job(str(row.get("reason") or ""))) not in blamed
        ):
            # A failing multi-head batch does NOT identify which head failed.
            observations.setdefault((str(names[0]), str(heads[0]), base), False)
    n = len(observations)
    p = (sum(observations.values()) + 3.0) / (n + 4.0)
    if n < 8:
        # Until the current source's evidence is large enough, retain the
        # proven fixed-batch baseline. Cold-start at two doubled ticks on a
        # reliable workload in the first measured tournament.
        size = cap
    else:
        # A batch has non-CI scheduling/landing overhead too. A transparent
        # 0.30 candidate-equivalent preference for lower latency balances
        # expected CI volume with release throughput; the tournament checks
        # whether that trade-off actually wins across reliability regimes.
        size = min(
            (v for v in _SIZES if v <= cap),
            key=lambda v: ((_expected_checks(v, p) + overhead) / v, v),
        )
    return Decision(size, n, p, _expected_checks(size, p) / size)
