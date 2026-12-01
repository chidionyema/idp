"""The wake layer: Greenlane's continuation surface (research memo 2026-12-01).

The engine is already event-driven -- it ticks on check_run/workflow_run
completions and judges in seconds. What it never did was wake the AGENT: after
a verdict the lane's seat polled, idled, or died with its session. This module
is the missing layer, shaped after Prow's Crier and Uber's landsignal:

  * one dirty signal per settled verdict, written to the lane's claim issue
    (the durable mailbox; ephemeral agents have no webhook URL);
  * idempotent by construction -- the marker `WAKE <event-id>` is unique per
    (batch, lane, kind), so a re-run posts nothing twice (T2);
  * a resume brief in the same comment, so a cold session continues with ONE
    read instead of reconstructing context (T3);
  * a flakiness ledger consulted before any fix-work is demanded, so a
    fingerprinted infrastructure flake never generates rewrite work (T6);
  * deadlines with exactly-once escalation (T5);
  * no polling anywhere: this file contains no sleep and no wait loop, and
    tests/test_greenlane_wake.py scans its own AST to keep it that way (T4).

Transport is injected (a Protocol), so the same code is driven by the chaos
suite in tests and by bin/idp-greenlane against GitHub. Wake state lives on
its own ref (refs/greenlane/wake), never inside the engine's sealed state:
two writers on one blob would CAS-fight, and a wake must never be able to
corrupt the queue it observes.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Optional, Protocol

from .learning import fingerprint
from .partition import partition_of

WAKE_REF = "refs/greenlane/wake"
MARKER = "WAKE "

# A wake's deadline: the agent has this long to move the lane (new head or a
# fresh heartbeat) before the founder is escalated to, exactly once.
DEADLINE_MIN = 120.0

# Flake-suspect thresholds (memo O11): a failure fingerprint seen on this many
# distinct lanes, or this many times anywhere, is infrastructure until proven
# otherwise. At the estate's measured ~50% red drift, wake fidelity depends on
# never crying fix-work at an agent for a flake the estate already knows.
FLAKE_DISTINCT_LANES = 3
FLAKE_OCCURRENCES = 5

# Bounded rings: the wake ref stays small forever.
POSTED_KEEP = 2000
LEDGER_KEEP = 500

LANE_ISSUE = re.compile(r"^lane/(\d+)-")
SAFE = re.compile(r"[^a-z0-9.-]+")
DBG_REF = re.compile(r"\b(DBG-\d{3,})\b")

# verdicts worth waking over; everything else is a lane still in flight
_IN_FLIGHT = {"main-moved", "member-changed", ""}
_IN_FLIGHT_ACTIONS = {"retried", "bisected"}
_INFRA_HOLD = "runner-admission-hold"
_FIX_ACTIONS = {"parked", "learned-hold", "cross-main-hold"}


class Transport(Protocol):
    """Everything wake needs from the world. Reads; idempotent writes only."""

    def now(self) -> float: ...  # minutes, same clock the engine uses
    def comments(self, issue: int) -> list[str]: ...  # bodies, oldest first
    def post(self, issue: int, body: str) -> None: ...


@dataclass
class WakeState:
    """The wake ref's one JSON blob. Small, serialisable, CAS-saved by the CLI."""

    watermark: float = 0.0  # history verdict_at fully processed up to here
    posted: dict = field(default_factory=dict)  # event_id -> posted-at minutes
    kinds: dict = field(default_factory=dict)  # event_id -> kind (for sweep)
    heads: dict = field(default_factory=dict)  # event_id -> lane head at verdict
    lanes: dict = field(default_factory=dict)  # event_id -> lane name
    issues: dict = field(default_factory=dict)  # event_id -> claim issue (0 = unknown)
    escalated: dict = field(default_factory=dict)  # event_id -> escalated-at
    flake_ledger: dict = field(default_factory=dict)  # failure_id -> entry
    counters: dict = field(default_factory=lambda: {
        "posted_total": 0,
        "duplicates_suppressed_total": 0,
        "flake_wakes_suppressed_total": 0,
        "infra_wakes_suppressed_total": 0,
        "escalations_total": 0,
    })
    last_latency_s: float = 0.0

    def to_json(self) -> str:
        for ring, keep in (
            (self.posted, POSTED_KEEP),
            (self.kinds, POSTED_KEEP),
            (self.heads, POSTED_KEEP),
            (self.lanes, POSTED_KEEP),
            (self.issues, POSTED_KEEP),
        ):
            while len(ring) > keep:  # dicts keep insertion order: drop oldest
                ring.pop(next(iter(ring)))
        while len(self.flake_ledger) > LEDGER_KEEP:
            self.flake_ledger.pop(next(iter(self.flake_ledger)))
        return json.dumps(self.__dict__, indent=1, sort_keys=True)

    @classmethod
    def from_json(cls, text: str) -> "WakeState":
        ws = cls()
        if text.strip():
            data = json.loads(text)
            for k, v in data.items():
                if hasattr(ws, k):
                    setattr(ws, k, v)
        for c in ("posted_total", "duplicates_suppressed_total",
                  "flake_wakes_suppressed_total", "infra_wakes_suppressed_total",
                  "escalations_total"):
            ws.counters.setdefault(c, 0)
        return ws


# -- pure helpers ------------------------------------------------------------


def claim_issue(lane: str) -> Optional[int]:
    """The claim issue a lane name encodes (lane/8875-... -> 8875), else None.

    A wake with no known issue is not posted into the void: it is counted and
    left for the sweep, which can only escalate what it can address. UNKNOWN
    over green: the brief says the issue was unknown rather than guessing.
    """
    m = LANE_ISSUE.match(lane)
    return int(m.group(1)) if m else None


def classify(record: dict) -> Optional[str]:
    """The wake kind for a settled batch record, or None when no wake is owed.

    landed              -> "landed"  (stand down; post-landing probes run)
    red/timeout/refused + fix action   -> "fix"    (agent work required)
    red + runner admission hold        -> "infra"  (no agent action; counted)
    anything in flight (retried, bisected, main-moved, member-changed) -> None
    """
    outcome = record.get("outcome", "")
    action = record.get("action", "")
    if outcome in _IN_FLIGHT or action in _IN_FLIGHT_ACTIONS:
        return None
    if action == _INFRA_HOLD:
        return "infra"
    if outcome == "landed":
        return "landed"
    if outcome in ("red", "timeout", "land-refused") and action in _FIX_ACTIONS:
        return "fix"
    if outcome in ("red", "timeout", "land-refused"):
        return "fix"  # settled red with no recorded action still owes a wake
    return None


def event_id(record: dict, lane: str, kind: str) -> str:
    """Stable, unique, ASCII. Uniqueness per (batch, lane, kind) IS the idempotency."""
    slug = SAFE.sub("-", lane.removeprefix("lane/").lower())[:40].strip("-")
    return f"{record.get('id', 'b0')}-{slug}-{kind}"


def _ledger_note(ws: WakeState, record: dict, lane: str, at: float) -> bool:
    """Record a failure fingerprint; True when it is flake-suspect."""
    fid = record.get("failure_id") or fingerprint(record.get("reason", ""))
    if not fid:
        return False
    e = ws.flake_ledger.setdefault(
        fid, {"count": 0, "lanes": [], "first": at, "last": at}
    )
    e["count"] = e.get("count", 0) + 1
    e["last"] = at
    if lane not in e["lanes"]:
        e["lanes"].append(lane)
    return (
        len(e["lanes"]) >= FLAKE_DISTINCT_LANES
        or e["count"] >= FLAKE_OCCURRENCES
    )


def brief(record: dict, lane: str, kind: str, flake_suspect: bool) -> str:
    """The one-read resume brief. Pure ASCII; the whole context a cold session needs."""
    eid = event_id(record, lane, kind)
    head = ""
    members = record.get("members", [])
    heads = record.get("heads", [])
    if lane in members:
        head = heads[members.index(lane)] if members.index(lane) < len(heads) else ""
    reason = (record.get("reason") or "").strip()[:400]
    lines = [
        f"{MARKER}{eid}",
        "",
        f"lane: {lane}",
        f"head: {head or 'UNKNOWN'}",
        f"verdict: {record.get('outcome', 'UNKNOWN')}"
        + (f" (action: {record['action']})" if record.get("action") else ""),
        f"batch: {record.get('id', 'UNKNOWN')} on base {record.get('base', 'UNKNOWN')}",
        "",
    ]
    if kind == "landed":
        lines += [
            "next: STAND DOWN. The lane landed on main; post-landing probes",
            "(accept/optimus) run from the verify step. No agent action is",
            "required. Do not repush this head.",
        ]
    elif kind == "infra":
        lines += [
            "next: NO AGENT ACTION. The hold is runner admission (infra),",
            "not your source. The estate re-admits when a runner exists.",
        ]
    elif flake_suspect:
        lines += [
            "next: SUSPECTED INFRASTRUCTURE FLAKE per the wake ledger -- this",
            "exact failure fingerprint is known across lanes. Do NOT rewrite",
            "source on this evidence alone; a requeue is justified. If you can",
            "reproduce it deterministically against main, then treat as fix.",
        ]
    else:
        lines += [
            "next: FIX AND REPUSH. Land a new head on the same lane branch;",
            "a new head re-arms the lane (a repeated exact failure on one",
            "head stays parked by the learning gate). One push resumes the",
            "workflow -- you do not need to watch it; the next verdict wakes",
            "you the same way this one did.",
        ]
    if reason:
        lines += ["", f"reason: {reason}"]
    dbg = DBG_REF.search(reason)
    if dbg:
        lines += [
            f"debug-pack: {dbg.group(1)} (docs/debugging-packs.json -- exact",
            "symptom, root cause, falsifier and remedy for this failure)",
        ]
    lines += [
        "",
        "This comment is the whole brief: one read resumes the lane.",
        "Protocol: act on the newest WAKE marker on your claim issue, then",
        "restamp your heartbeat only while actively working.",
    ]
    return "\n".join(lines)


# -- the emission pass ---------------------------------------------------------


def emit(
    history: list[dict],
    ws: WakeState,
    t: Transport,
    *,
    partition: tuple[int, int] | None = None,
    post: bool = True,
) -> list[str]:
    """Wake every lane owed one by history records newer than the watermark.

    Returns the optimus measurement lines (printed by the CLI; DBG-039). Never
    raises on a per-lane failure: one bad issue costs a log line in the state
    and the sweep's retry, never the whole pass -- the UnavailableLaneObject
    discipline, applied to wakes.
    """
    new = [r for r in history if (r.get("verdict_at") or 0) > ws.watermark]
    for r in sorted(new, key=lambda r: r.get("verdict_at") or 0):
        at = r.get("verdict_at") or 0
        kind = classify(r)
        if kind is None:
            ws.watermark = max(ws.watermark, at)
            continue
        record_failed = False  # a failed post must NOT advance the watermark
        for lane in r.get("members", []):
            if not lane_in_scope(lane, partition):
                continue
            eid = event_id(r, lane, kind)
            if eid in ws.posted:
                ws.counters["duplicates_suppressed_total"] += 1
                continue
            if kind == "infra":
                ws.counters["infra_wakes_suppressed_total"] += 1
                ws.posted[eid] = at  # recorded, deliberately never posted
                ws.kinds[eid], ws.lanes[eid] = kind, lane
                continue
            flake = kind == "fix" and _ledger_note(ws, r, lane, at)
            if flake:
                ws.counters["flake_wakes_suppressed_total"] += 1
            issue = claim_issue(lane)
            body = brief(r, lane, "flake" if flake else kind, flake)
            if post and issue:
                try:
                    marker = f"{MARKER}{eid}"
                    if any(marker in c for c in t.comments(issue)):
                        ws.counters["duplicates_suppressed_total"] += 1
                    else:
                        t.post(issue, body)
                        ws.counters["posted_total"] += 1
                        ws.last_latency_s = max(
                            0.0, (t.now() - at) * 60.0
                        )
                except Exception:
                    # counted, not crashed: the next pass retries this record
                    record_failed = True
                    continue
            ws.posted[eid] = at
            ws.kinds[eid] = "flake" if flake else kind
            ws.lanes[eid] = lane
            ws.issues[eid] = issue or 0
            if lane in (r.get("members") or []):
                idx = r["members"].index(lane)
                hs = r.get("heads") or []
                ws.heads[eid] = hs[idx] if idx < len(hs) else ""
        if not record_failed:
            ws.watermark = max(ws.watermark, at)
    return _metrics(ws)


def lane_in_scope(lane: str, partition: tuple[int, int] | None) -> bool:
    if partition is None:
        return True
    k, n = partition
    return partition_of(lane, n) == k


# -- the sweep pass ------------------------------------------------------------


def sweep(
    lanes: dict,
    ws: WakeState,
    t: Transport,
    *,
    founder: str = "",
    deadline_min: float = DEADLINE_MIN,
    post: bool = True,
) -> list[str]:
    """Escalate overdue wakes, exactly once each (T5).

    A wake is overdue when its deadline passed and the lane has not moved:
    head unchanged since the verdict AND no heartbeat stamp newer than the
    wake. `lanes` is the engine state's lane map (name -> lane dict), a read
    the CLI already paid for. Escalation goes to the claim issue with the
    founder handle when one is configured; with none, the comment is labelled
    ESCALATION and the observatory metric carries the signal -- UNKNOWN over
    green applies to channels too.
    """
    now = t.now()
    for eid, at in list(ws.posted.items()):
        if ws.kinds.get(eid) not in ("fix", "flake"):
            continue
        if eid in ws.escalated:
            continue
        if now - at < deadline_min:
            continue
        lane = ws.lanes.get(eid, "")
        cur = lanes.get(lane) or {}
        if cur.get("head") and cur.get("head") != ws.heads.get(eid):
            continue  # the lane moved: the agent answered, no escalation owed
        if (cur.get("stamped") or 0) > at:
            continue  # a live heartbeat: the agent is on it
        issue = ws.issues.get(eid) or claim_issue(lane) or 0
        ws.escalated[eid] = now
        ws.counters["escalations_total"] += 1
        if post and issue:
            who = f"@{founder} " if founder else ""
            body = (
                f"ESCALATION {eid}\n\n{who}wake deadline passed "
                f"({deadline_min:g} min) with the lane unmoved: head "
                f"{(ws.heads.get(eid) or 'UNKNOWN')[:12]} unchanged, no "
                f"heartbeat since the verdict. Lane: {lane}. The wake above "
                f"carries the one-read brief."
            )
            try:
                t.post(issue, body)
            except Exception:
                pass  # escalated is already recorded: exactly-once holds
    return _metrics(ws)


def _metrics(ws: WakeState) -> list[str]:
    c = ws.counters
    return [
        f"optimus.greenlane.wake_posted_total={c['posted_total']}",
        "optimus.greenlane.wake_duplicates_suppressed_total="
        f"{c['duplicates_suppressed_total']}",
        "optimus.greenlane.flake_wakes_suppressed_total="
        f"{c['flake_wakes_suppressed_total']}",
        f"optimus.greenlane.infra_wakes_suppressed_total="
        f"{c['infra_wakes_suppressed_total']}",
        f"optimus.greenlane.wake_escalations_total={c['escalations_total']}",
        f"optimus.greenlane.wake_latency_s={round(ws.last_latency_s, 1)}",
    ]
