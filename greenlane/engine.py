"""The Greenlane engine: a serial gated trunk (the "not rocket science rule", Rust's bors 2013;
Uber's SubmitQueue, EuroSys'19) with batching and bisection, written so the same code is driven
by an in-memory chaos simulation and by GitHub.

Invariants the engine keeps, and the simulation proves under 500 concurrent lanes:

  I1  main only ever moves to a sha whose required checks all passed at that exact sha.
  I2  nothing but the engine moves main (the backend refuses everyone else).
  I3  a pull request exists only for a lane that is already proven green on top of the current
      main, and it is landed in the same act it is raised: there is never an open red PR.
  I4  no work is lost: a lane that cannot land keeps its branch and carries a reason.
  I5  a lane that is green on its own lands within a bounded number of batches, whatever the
      other lanes do (bisection isolates a red lane instead of blocking the batch forever).

The state is small and serialisable (`State`), because every GitHub tick is a fresh process.
"""

from __future__ import annotations

import json
import math
import os

from .ferrari import FORMAT_REFUSAL
from .cross_main_breaker import LIMIT, normalize_epochs, prune_epochs, record_failure
from .learning import choose_batch_size, fingerprint, repeated_exact_failure
from dataclasses import asdict, dataclass, field
from typing import Optional, Protocol

PENDING, TESTING, LANDED, RED, CONFLICT = (
    "pending",
    "testing",
    "landed",
    "red",
    "conflict",
)

DEFAULT_BATCH = (
    8  # lanes stacked into one candidate; a red batch is bisected, never blocked
)
DEFAULT_RETRIES = (
    2  # a lone red lane is re-tested twice before it is called red (flaky checks)
)
DEFAULT_TIMEOUT = (
    90  # minutes a candidate may sit without a verdict before it counts as red
)
# bin/claim-gate lapses a claim 15 minutes after its heartbeat (MAX_AGE, founder SEV-0 2026-11-25).
# tests/test_a_claim_is_stamped_within_the_gates_lapse.py reads that number from the gate's own
# source and fails if this one drifts: the stamp cadence was left at 45-50 minutes under a comment
# that still said "the gate's limit is 2h", so a held lane's claim lapsed for most of every wait.
CLAIM_LAPSE_MIN = 15
# Stamp at twice the lapse rate: a tick that runs late still lands inside the window.
HEARTBEAT_EVERY_MIN = CLAIM_LAPSE_MIN // 2
REJUDGE_LIMIT = (
    8  # consecutive main moves a CONFLICT lane is re-queued across before it is parked
)
RETIRE_AFTER_MIN = 1440  # 24 hours: a lane held this long without moving is parked; I4 keeps the branch
HISTORY_KEEP = (
    200  # batch verdicts and landings kept for the latency read; the state is one blob
)
BOT_LANE = "flux/image-updates"  # the platform's own image lane: written by the image controller


FAULT_LIMIT = 3  # consecutive identical faults of one phase/subject before it is quarantined (idp#8936)


class UnavailableLaneObject(RuntimeError):
    """Expected exact lane SHA unavailable to this runner; no merge conflict was proven."""


@dataclass
class Lane:
    name: str
    head: str
    status: str = PENDING
    reason: str = ""
    attempts: int = 0
    seq: int = 0  # arrival order; the queue is FIFO by this
    judged_on: str = (
        ""  # main sha a verdict is void against once main moves off it; "" = final
    )
    rejudged: int = (
        0  # CONSECUTIVE failed conflicts against successive mains; not a lifetime cap
    )
    stamped: float = (
        0.0  # backend clock (minutes) the engine last stamped this lane's claim
    )
    arrived: float = 0.0  # backend clock (minutes) the engine first saw this lane; 0.0 = before this field


@dataclass
class Batch:
    id: str
    base: str  # main sha the candidate was built on
    tip: str  # candidate sha, the one thing under test
    members: list[
        tuple[str, str, str]
    ]  # (lane, head as pushed, head rebased onto the stack)
    started: float  # backend clock, minutes
    policy: dict = field(default_factory=dict)


@dataclass
class State:
    lanes: dict[str, Lane] = field(default_factory=dict)
    batch: Optional[Batch] = None
    queued: list[list[str]] = field(
        default_factory=list
    )  # bisection halves, front first
    seq: int = 0
    landed: int = 0
    candidates: int = 0
    retired: dict[str, str] = field(
        default_factory=dict
    )  # lane name -> the head sha that was retired; a different head is a new claim (idp#5953)
    timed: dict[str, dict[str, float]] = field(
        default_factory=dict
    )  # lane name -> {head sha: the instant this engine first timed it}. The 24 hours belong to
    # the head, not to this state file: a lane record lost for one tick (the branch pruned as
    # landed and pushed straight back, a state write that raced another tick) came back with
    # `arrived = now`, so nothing ever reached RETIRE_AFTER_MIN (idp#5953).
    history: list[dict] = field(
        default_factory=list
    )  # one record per batch verdict, oldest first, the last HISTORY_KEEP. 2026-10-19: push to
    # live was a 19 min median with a 4 h tail, and the state could not say why -- it held the
    # batch in flight and nothing about the ones before it, and the ref keeps no history (every
    # tick rewrites its one commit). Where the time goes is read from here, not dug out of logs.
    landings: list[dict] = field(
        default_factory=list
    )  # one record per landed lane: queued (the head's arrival), landed, batch; last HISTORY_KEEP
    conflicts: int = (
        0  # lanes found not to rebase onto main at batch formation, all time
    )
    verifying: dict[str, dict] = field(
        default_factory=dict
    )  # founder 2026-11-20: landed is not operational. lane -> {head, tip, batch, landed}: a
    # landed lane stays here until its ship contract is proven live, or fails with evidence.
    failure_epochs: dict[str, dict] = field(default_factory=dict)
    phase_faults: dict[str, dict] = field(default_factory=dict)
    # "phase:subject" -> {"fp": error fingerprint, "n": consecutive count}. One persistent
    # exception for one subject used to kill every later tick before it saved (idp#8936).

    def dumps(self) -> str:
        d = asdict(self)
        return json.dumps(d, sort_keys=True)

    @classmethod
    def loads(cls, text: str) -> "State":
        if not text.strip():
            return cls()
        d = json.loads(text)
        st = cls(
            seq=d.get("seq", 0),
            landed=d.get("landed", 0),
            candidates=d.get("candidates", 0),
            conflicts=d.get("conflicts", 0),
        )
        st.lanes = {k: Lane(**v) for k, v in d.get("lanes", {}).items()}
        st.retired = {str(k): str(v) for k, v in d.get("retired", {}).items()}
        st.timed = {
            str(k): {str(h): float(v) for h, v in (seen or {}).items()}
            for k, seen in (d.get("timed") or {}).items()
        }
        st.queued = [list(x) for x in d.get("queued", [])]
        # a state written before these fields existed has neither: it loads with empty history
        st.history = [dict(r) for r in d.get("history") or []][-HISTORY_KEEP:]
        st.landings = [dict(r) for r in d.get("landings") or []][-HISTORY_KEEP:]
        st.verifying = {str(k): dict(v) for k, v in (d.get("verifying") or {}).items()}
        st.failure_epochs = normalize_epochs(d.get("failure_epochs"))
        st.phase_faults = {
            str(k): {"fp": str(v.get("fp", "")), "n": int(v.get("n", 0))}
            for k, v in (d.get("phase_faults") or {}).items()
        }
        if d.get("batch"):
            b = d["batch"]
            st.batch = Batch(
                b["id"],
                b["base"],
                b["tip"],
                [tuple(m) for m in b["members"]],
                b["started"],
                dict(b.get("policy") or {}),
            )
        return st


def _pct(xs: list[float], p: float) -> Optional[float]:
    """Nearest-rank percentile, or None for no samples."""
    if not xs:
        return None
    xs = sorted(xs)
    return round(xs[min(len(xs), max(1, math.ceil(p * len(xs)))) - 1], 1)


def latency(st: State) -> dict:
    """Where push-to-land time goes, from the records the engine keeps (minutes).

    queue_to_land: a landed lane's head first seen -> the tick that landed it.
    batch_cycle:   a candidate pushed -> its verdict collected, for every batch, whatever it was.
    outcomes:      how batches ended; anything but `landed` is a cycle its lanes run again.
    """
    waits = [
        r["landed"] - r["queued"] for r in st.landings if r.get("queued") is not None
    ]
    cycles = [r["verdict_at"] - r["started"] for r in st.history]
    outcomes: dict[str, int] = {}
    for r in st.history:
        k = r["outcome"] + (f"/{r['action']}" if r.get("action") else "")
        outcomes[k] = outcomes.get(k, 0) + 1
    return {
        "queue_to_land_min": {
            "n": len(waits),
            "p50": _pct(waits, 0.5),
            "p90": _pct(waits, 0.9),
        },
        "batch_cycle_min": {
            "n": len(cycles),
            "p50": _pct(cycles, 0.5),
            "p90": _pct(cycles, 0.9),
        },
        "outcomes": outcomes,
        "conflicts_total": st.conflicts,
    }


class Backend(Protocol):
    """Everything the engine needs from the world. Every method is a read or an idempotent write."""

    def now(self) -> float: ...  # minutes
    def main(self) -> str: ...  # sha main points to
    def lanes(self) -> dict[str, str]: ...  # lane name -> head sha
    def push_head(
        self, lane: str, sha: str
    ) -> None: ...  # force-push lane head to origin
    def rebase(
        self, head: str, onto: str, lane: str = ""
    ) -> Optional[str]: ...  # new sha, or None on conflict
    def push_candidate(
        self, batch_id: str, tip: str
    ) -> None: ...  # starts the checks on `tip`
    def checks(
        self, tip: str
    ) -> tuple[str, str]: ...  # ("pending"|"green"|"red", reason)
    def land(self, members: list[tuple[str, str, str]], tip: str) -> None: ...
    def report(self, lane: str, head: str, status: str, reason: str) -> None: ...
    def main_red(
        self, sha: str
    ) -> bool: ...  # main's own required checks failed at sha
    def foreign_prs(self) -> list[dict]: ...  # open PRs the engine did not raise
    def relane(self, pr: dict) -> None: ...  # close it, keep the branch as a lane
    def heartbeat(
        self, lane: str, head: str
    ) -> None: ...  # keep a held lane's claim alive
    def unclaimed(
        self, head: str, base: str
    ) -> str: ...  # why head may not land on a claim; "" if it may or cannot be judged


class Engine:
    def __init__(
        self,
        backend: Backend,
        state: State,
        batch_size: int = DEFAULT_BATCH,
        retries: int = DEFAULT_RETRIES,
        timeout: float = DEFAULT_TIMEOUT,
        batch_policy: str = "fixed",
    ):
        if batch_policy not in ("fixed", "adaptive", "adaptive-speed"):
            raise ValueError(f"unknown batch policy {batch_policy}")
        self.b, self.s = backend, state
        self.batch_size, self.retries, self.timeout = batch_size, retries, timeout
        self.batch_policy = batch_policy
        self.log: list[str] = []

    # -- one tick: observe, judge, act; safe to run again at any moment ---------------------
    def tick(self, judge_only: bool = False) -> State:
        if judge_only:
            # The collecting half of the tick, in its own concurrency group (idp#6520).
            # Measured 2026-10-18: candidates b3129/b3120/b2967 sat green on their shas for
            # 3h40m, 4h45m and ~20h while the single `greenlane` slot churned ~90-second
            # ticks -- the judge kept losing the slot it shares with batch formation. But
            # collecting is read-only over the world and CAS-atomic over the state ref, so
            # it can run whenever a check completion says a proof is done. A judge tick
            # never observes, forms, retires, heartbeats or relanes: the 2026-10-17 defect
            # (per-event groups letting two ticks race the batch formation, b3010..b3012
            # re-forming on different shas) cannot happen here -- a judge tick forms nothing.
            if self.s.batch is None:
                return self.s
            self._judge_batch()
            return self.s
        # idp#8936, the class: every phase below ran bare, so ONE persistent exception for ONE
        # subject (a candidate tip gone, a lane whose API call always raises, a landed lane
        # whose probe always raises) killed every later tick before it saved, and the queue
        # died with it. Each phase now runs behind a guard that counts identical faults per
        # subject and quarantines the subject at FAULT_LIMIT; the tick always reaches its save.
        self._guard("relane", "*", self._relane_foreign)
        self._guard("observe", "*", self._observe_lanes)
        self._guard("retire", "*", self._retire_stale_lanes)
        if self.s.batch is not None:
            self._guard(
                "judge",
                self.s.batch.id,
                self._judge_batch,
                lambda fp: self._void_batch(
                    "phase-fault", f"judge faulted {FAULT_LIMIT}x: {fp}"
                ),
            )
        if self.s.batch is None:
            self._guard("start", "*", self._start_batch)
        self._guard("heartbeat", "*", self._heartbeat_lanes)
        self._guard("verify", "*", self._verify_landed)
        return self.s

    def _fault(self, key: str, exc: BaseException) -> int:
        """Count one more identical fault for `key`; a different error starts again at 1."""
        fp = f"{type(exc).__name__}: {str(exc)[:200]}"
        rec = self.s.phase_faults.get(key)
        n = rec["n"] + 1 if rec and rec["fp"] == fp else 1
        self.s.phase_faults[key] = {"fp": fp, "n": n}
        self.log.append(f"fault {key} ({n}/{FAULT_LIMIT}): {fp}")
        return n

    def _clear_fault(self, key: str) -> None:
        self.s.phase_faults.pop(key, None)

    def _guard(self, phase, subject, fn, quarantine=None) -> bool:
        """Run fn(); on an exception count it per (phase, subject), quarantine at FAULT_LIMIT.

        Returns True when fn ran clean. A clean run clears the counter. Below the limit the
        fault is logged and the tick carries on to the next phase and its save.
        """
        key = f"{phase}:{subject}"
        try:
            fn()
        except Exception as exc:  # noqa: BLE001 -- the point of the guard
            n = self._fault(key, exc)
            if n >= FAULT_LIMIT:
                fp = self.s.phase_faults[key]["fp"]
                self.log.append(f"quarantine {key}: {fp}")
                if quarantine is not None:
                    quarantine(fp)
                self._clear_fault(key)
            return False
        self._clear_fault(key)
        return True

    def _guard_each(self, phase, subject, fn, quarantine) -> bool:
        """_guard for one subject inside a loop; a quarantine here is mandatory."""
        return self._guard(phase, subject, fn, quarantine)

    def _void_batch(self, outcome: str, why: str) -> None:
        """A batch whose judging faults FAULT_LIMIT times is not retried as it stands.

        One member: that lane is the cause, so it is quarantined and the queue moves on.
        Several: the batch is split in halves (the bisection the queue already knows) so the
        faulting lane is isolated in log2(n) cycles and the others still land.
        """
        b = self.s.batch
        if b is None:
            return
        live = [
            m[0]
            for m in b.members
            if m[0] in self.s.lanes and self.s.lanes[m[0]].head == m[1]
        ]
        self.log.append(f"batch {b.id}: voided ({why})")
        self._record(b, outcome)
        self.s.batch = None
        if len(live) == 1:
            self._quarantine_lane(live[0], why)
            return
        half = len(live) // 2
        for group in (live[half:], live[:half]):
            self._requeue(group)

    def _quarantine_lane(self, name: str, why: str) -> None:
        """Park one lane RED with the fault text; a new head re-arms it (I4: keep the branch)."""
        lane = self.s.lanes.get(name)
        if lane is None:
            return
        lane.status, lane.reason, lane.judged_on = RED, f"quarantined: {why}", ""
        self.log.append(f"quarantined lane {name}: {why}")
        try:
            self.b.report(name, lane.head, RED, lane.reason)
        except Exception as exc:  # noqa: BLE001 -- reporting must never undo the quarantine
            self.log.append(f"quarantine report for {name} failed: {exc}")

    def _relane_foreign(self) -> None:
        for pr in self.b.foreign_prs():
            self.b.relane(pr)
            self.log.append(
                f"refused hand-raised PR #{pr.get('number')} -> lane {pr.get('lane')}"
            )
        # idp#8331: an adopted hand-raised PR stayed open, red on its own bddproof rung until
        # landing, so every agent PR reached the founder red for the same reason. The lane
        # carries the work and landing opens its own proven PR; the adopted one is closed.
        retire = getattr(self.b, "retire_adopted_prs", None)
        if retire is not None:
            for number in retire():
                self.log.append(
                    f"closed adopted PR #{number}: its lane carries the work"
                )

    VERIFY_DEADLINE_MIN = 180.0

    def _verify_landed(self) -> None:
        """Landed is not done (founder, 2026-11-20 07:35): every landed lane is held here until
        its ship contract is proven against the live estate -- the acceptance probe answers and
        each declared Optimus metric reads -- or it fails, with the evidence, at its deadline.
        The verdict is posted where the claim lives; nothing here trusts the authoring agent.
        """
        verify = getattr(self.b, "verify_operational", None)
        if verify is None or not self.s.verifying:
            return
        now = self.b.now()
        for name in sorted(self.s.verifying):
            rec = self.s.verifying[name]
            # Both backend.now() and rec["landed"] are already in minutes.
            age = now - float(rec.get("landed", now))
            box: list = []
            if not self._guard(
                "verify",
                name,
                lambda name=name, rec=rec, box=box: box.append(verify(name, rec)),
                lambda fp, rec=rec: rec.update(
                    state="recovery_required",
                    last=f"verify faulted {FAULT_LIMIT}x: {fp}",
                    next_action="recover_via_authorised_executor",
                ),
            ):
                continue
            verdict, evidence = box[0]
            if verdict == "pending" and age < float(
                rec.get("deadline_min", self.VERIFY_DEADLINE_MIN)
            ):
                rec["last"] = evidence
                continue
            if verdict == "pending":
                verdict, evidence = "failed", f"deadline passed: {evidence}"
            if verdict == "pass":
                # A successful probe must also have a durable verdict receipt.
                # If the GitHub write is refused, preserve custody and retry it.
                if self.b.report_operational(name, rec, verdict, evidence) is False:
                    rec["last"] = (
                        f"verified but verdict receipt unavailable: {evidence}"
                    )
                    continue
                self.log.append(f"pass {name} ({rec.get('batch')}): {evidence}")
                del self.s.verifying[name]
                continue
            # No terminal failure state: the original obligation survives its
            # deadline and the next tick can independently observe a repair.
            # Never spend a second agent/CI attempt here without authorisation.
            rec["state"] = "recovery_required"
            rec["last"] = evidence
            rec.setdefault("failed_at", round(now, 2))
            rec["next_action"] = "recover_via_authorised_executor"
            if not rec.get("failure_reported"):
                posted = self.b.report_operational(name, rec, "failed", evidence)
                if posted is not False:
                    rec["failure_reported"] = True
            self.log.append(
                f"recovery_required {name} ({rec.get('batch')}): {evidence}"
            )

    def _retire_stale_lanes(self) -> None:
        """A lane held past RETIRE_AFTER_MIN without moving is parked (idp#5953).

        The branch is kept -- the work is not the engine's to delete (I4) -- but the lane is
        removed from state and from the queue, and the reason is reported once. The retirement is
        durable: the head sha goes into `State.retired`, and `_observe_lanes` will not re-add a
        lane whose head is already in it. Only a NEW head revives a parked lane -- a re-push is the
        only signal an agent has to say it is still working, and a lane held 24 hours without one
        is not being worked on. (Re-pushing the same sha is a no-op push and does not revive it;
        the RED reason stays on the head, and that is what tells the agent its lane was parked.)

        Ordering is NOT the fix. `tick` retires after it observes, and swapping those two lines
        changes nothing: the tick after any retirement would re-add the lane with a fresh
        `arrived`, overwriting the RED reason with `queued` and restarting the 24-hour timer.
        Measured 2026-10-16 on refs/greenlane/state: every lane >=24h old was present with
        `arrived` stamped seconds earlier, so the retirement lasted exactly one tick and the queue
        never shortened. The record in `State.retired` is what makes it outlive the tick -- and it
        has to survive the state file, because every tick is a fresh process reading it.

        Measured 2026-10-12 on refs/greenlane/state: 5 of the 10 PENDING lanes were 13-14
        days old, and 19 RED/CONFLICT lanes were final and would never move. None of them
        could land, and every one of them was in the queue a fresh push waited behind
        -- some for 46 minutes, while successful ticks ran every ~80s.

        Lanes loaded from a state file written before this field existed have
        `arrived == 0.0`; they are migrated to the current tick so they too get a full
        RETIRE_AFTER_MIN grace period, and a re-push is the only thing that skips retirement.
        """
        now = self.b.now()
        for name in list(self.s.lanes):
            lane = self.s.lanes[name]
            if not lane.arrived:
                # migration: lanes from before this field get a fresh timer -- and it is the
                # instant this engine first timed this head, so a re-add keeps it (idp#5953)
                lane.arrived = now
                self.s.timed.setdefault(name, {}).setdefault(lane.head, now)
                continue
            # A known policy refusal remains actionable until the actual
            # incident or trusted base changes. Aging must not silently erase
            # the HEAD or demand a new agent push for an unrelated outage.
            if lane.reason.startswith(("trusted DoF [", "learned hold [")):
                continue
            age_min = now - lane.arrived
            if age_min < RETIRE_AFTER_MIN:
                continue
            # Age is not a verdict (idp#5618, measured 2026-11-28: 129 of 153 lanes on origin
            # were retired by age alone, none landed, 53,006 of their lines on no path main
            # has, and the age message had replaced the reason each could not land). Only a
            # lane that can never move leaves the queue, and it keeps its own reason.
            if not self.final(lane):
                continue
            age_days = age_min / (60 * 24)
            cause = lane.reason or "no reason recorded"
            reason = f"refused: retired after {age_days:.0f} days, final: {cause}"
            self.s.retired[name] = lane.head
            self.b.report(name, lane.head, RED, reason)
            del self.s.lanes[name]
            self.log.append(f"retired {name}: {reason}")

    def _first_timed(self, name: str, head: str) -> float:
        """The instant this engine first timed (name, head), or now, and remember it.

        The 24 hours belong to the head, not to the lane record (idp#5953). A record can be lost
        for a tick -- `lanes()` prunes the branch of a lane whose work is already on main and
        `adopted_prs()` pushes it straight back, and a state write can race another tick -- and
        re-adding it with `arrived = now` restarted the clock, so nothing ever reached
        RETIRE_AFTER_MIN and `retired` stayed empty. Measured 2026-10-16 on refs/greenlane/state:
        45 lanes, none older than about nine hours, 33 of them carrying heads from 2026-10-01/04
        that had all been re-created in one pass at 01:10Z. Only a NEW head is a new claim.
        """
        seen = self.s.timed.setdefault(name, {})
        if head not in seen:
            seen[head] = self.b.now()
        return seen[head]

    def _park_head(self, name: str, head: str, fp: str) -> None:
        """A head whose admission always faults is parked; a different head is a new claim."""
        self.s.retired[name] = head
        self.s.lanes.pop(name, None)
        self.log.append(
            f"parked {name} {head[:12]}: observe faulted {FAULT_LIMIT}x: {fp}"
        )

    def _observe_head(self, name: str, head: str) -> None:
        if self.s.retired.get(name) == head:
            # Parked (idp#5953). This exact head was retired and the branch was kept; it is
            # not ours to work until a NEW head appears, which is a new claim. Re-adding it
            # here was the defect: `arrived` was reset to now and the RED reason overwritten
            # with `queued`, so a retirement lasted one tick and the timer restarted forever.
            return
        if name in self.s.retired:
            del self.s.retired[name]  # a different head is a new claim
        lane = self.s.lanes.get(name)
        if (
            lane is not None
            and lane.head == head
            and lane.status == RED
            and lane.reason.startswith(("trusted DoF [", "learned hold ["))
            and lane.judged_on
            and (
                lane.judged_on != self.b.main()
                or (
                    lane.reason.startswith("trusted DoF [")
                    and os.environ.get("GITHUB_EVENT_NAME") == "issues"
                )
            )
        ):
            # A changed main or incident issue event may invalidate DoF's
            # proof. Re-evaluate in the normal admission path, never assume
            # an issue change itself authorizes this lane. No re-push needed.
            lane.status, lane.reason = PENDING, ""
            lane.attempts = 0
            lane.judged_on = ""
        if lane is None or lane.head != head:
            # idp#5819: publish the lane before the work. This tick shares the single
            # `greenlane` concurrency slot with every completion on main, so it is usually
            # cancelled inside its own work (measured 2026-10-12: 82 of the last 100 runs
            # cancelled), and before this line a tick killed here left the handover with
            # nothing at all on its head -- an agent could not tell a live lane from a lost
            # one, and the backstop that should have covered it fires every 3-9 hours, not
            # every five minutes (#5918). The batch that picks the lane up overwrites this
            # with `testing in <batch> at <tip>`, so the line is replaced by the truth the
            # moment there is a truth to replace it.
            self.b.report(name, head, TESTING, "queued: the lane has not judged it yet")
        if lane is None:
            self.s.seq += 1
            self.s.lanes[name] = Lane(
                name, head, seq=self.s.seq, arrived=self._first_timed(name, head)
            )
        elif lane.head != head:
            self.s.seq += 1
            self.s.lanes[name] = Lane(
                name, head, seq=self.s.seq, arrived=self._first_timed(name, head)
            )  # a new head is a new claim
        else:
            # The lane is already here, so the arrival this engine has been carrying is the
            # clock it has been given. Handing it over is what makes a state file written
            # before `timed` existed safe from a wipe (idp#5953); a lane from before `arrived`
            # existed (0.0) is migrated by _retire_stale_lanes, the one place that reads the
            # clock, and is not timed here.
            if lane.arrived:
                self.s.timed.setdefault(name, {}).setdefault(head, lane.arrived)

    def _observe_lanes(self) -> None:
        heads = self.b.lanes()
        for name, head in heads.items():
            self._guard(
                "observe",
                name,
                lambda name=name, head=head: self._observe_head(name, head),
                lambda fp, name=name, head=head: self._park_head(name, head, fp),
            )
        for name in list(self.s.lanes):
            if name not in heads:
                del self.s.lanes[name]  # branch gone: nothing to prove
        prune_epochs(self.s.failure_epochs, heads)
        for name in list(self.s.timed):
            seen = self.s.timed[name]
            if not seen:
                del self.s.timed[name]
                continue
            newest = max(seen.items(), key=lambda kv: kv[1])
            keep = {newest[0]: newest[1]}
            if name in self.s.retired and self.s.retired[name] in seen:
                keep[self.s.retired[name]] = seen[self.s.retired[name]]
            # the head the lane is on, and the retired head it may come back on: bounded, so a
            # lane that never returns cannot grow the state file without bound.
            self.s.timed[name] = keep
        self.s.queued = [[n for n in grp if n in self.s.lanes] for grp in self.s.queued]
        self.s.queued = [g for g in self.s.queued if g]
        main = self.b.main()
        main_green: Optional[bool] = (
            None  # asked at most once a tick, and only when needed
        )
        for lane in self.s.lanes.values():
            if lane.judged_on == main:
                continue
            if not lane.judged_on and lane.status != CONFLICT:
                continue
            # A CONFLICT with no main to expire against was judged before conflicts were retried
            # (idp#5618): 6 lanes on 2026-10-09, untouched since 2026-09-28..10-01, never retried
            # and never counted towards REJUDGE_LIMIT -- stranded, not parked. It is retried like
            # any conflict, and _start_batch records the main it is judged on from then on.
            if lane.status == RED:
                # it went red while main itself was red, so the verdict says nothing about the
                # lane (2026-09-30: 9 lanes stuck this way); judge it again on a green main
                if main_green is None:
                    main_green = not self.b.main_red(main)
                if not main_green:
                    continue
            elif lane.status == CONFLICT:
                # A lane that is merely BEHIND main is not in conflict with it, and a lane whose
                # conflict is real still deserves to be retried when main moves again -- main
                # moving is the event that can dissolve a conflict, so it must not be the event
                # that ends the retries. This spent the whole budget on the FIRST move
                # (`rejudged >= 1`), because `rejudged` only ever incremented when main moved and
                # was reset nowhere: rg found `rejudged = 0` only in Lane.__init__ and one `+=`.
                # So a lane had to be graded, re-queued, re-graded and landed between two
                # consecutive main moves or be parked for good. Main moves dozens of times a day.
                # I5 says a lane that is green on its own lands within a bounded number of
                # batches; it cannot, if main moving is what parks it.
                #
                # The count is now consecutive: it is cleared the moment the lane leaves CONFLICT
                # (a fresh verdict, a re-push, or a landing), so a lane that recovers is not
                # punished for having conflicted before, and only a lane that conflicts through
                # REJUDGE_LIMIT successive mains is called stuck -- parked with its reason, as I4
                # requires. The reason is now truthful (`does not rebase onto main <sha>`), so a
                # parked lane means what it says.
                if lane.rejudged >= REJUDGE_LIMIT:
                    continue  # I4: genuine conflict; keep the branch, keep the reason
                # It is retried, not yet re-failed: the count is incremented in _start_batch when
                # the grade actually comes back CONFLICT again against main. Incrementing here
                # would charge the lane for a main move it has not even been tested against.
                pass
            else:
                continue
            # A CONFLICT lane that expired on a different main tip: refresh its effective head
            # against the current main before moving to PENDING. If the rebase succeeds the lane
            # tests cleanly against the current main; if it fails the conflict is genuine and
            # the rejudge counter will catch it on the next main move.
            try:
                effective = self.b.rebase(lane.head, main, lane.name)
            except UnavailableLaneObject as exc:
                lane.reason = f"waiting for exact Git object: {exc}"
                self.log.append(f"deferred stale lane {lane.name}: {exc}")
                continue
            if effective and effective != lane.head:
                lane.head = effective
                # Push immediately: CI tests origin/<lane>, not the in-memory lane.head.
                # Without this the lane is moved to PENDING with a refreshed head but the
                # remote branch still carries the old commits, and CI fails.
                if hasattr(self.b, "push_head"):
                    self.b.push_head(lane.name, effective)  # type: ignore[attr-defined]
                self.log.append(
                    f"lane/{lane.name}: refreshed stale head {lane.head[:7]} -> "
                    f"{effective[:7]} before retry"
                )
            lane.status, lane.reason, lane.attempts = PENDING, "main moved; retrying", 0

    @staticmethod
    def final(lane: Lane) -> bool:
        """True when this lane can never move again, whatever else happens (idp#5953).

        A RED lane is final unless main itself was red when it was judged -- then `judged_on`
        names that main and it is re-judged on a green one (#5618). A CONFLICT lane is final once
        it has conflicted through REJUDGE_LIMIT successive mains: parked with its reason, as I4
        requires. Nothing will report them again, no batch will ever contain them (only PENDING
        lanes are selected), and the branch is the record, so there is nothing left to keep
        alive on their behalf.
        """
        if lane.status == RED:
            return not lane.judged_on
        if lane.status == CONFLICT:
            return lane.rejudged >= REJUDGE_LIMIT
        return False

    def _heartbeat_lanes(self) -> None:
        """Keep the claim of every lane that can still move fresh (idp#5758), at most hourly.

        Last in the tick, deliberately. Stamping a claim is maintenance -- it holds a live
        agent's claim against the queue's own two-hour lapse -- while judging a batch and pushing
        a candidate are the work that waiting cannot redo. A tick that dies here has already
        advanced a lane.

        And once an hour, not once a tick. `heartbeat` is not a cheap call: measured 2026-10-12,
        1.88s each (two local `git` invocations to find the lane's claim trailer, then a comments
        read), so the 29 lanes a tick held cost ~55s of an ~85s tick -- the whole of idp#5951.
        The freshness it protects is hourly by the claim gate's own rule, and the backend already
        refuses to write a stamp younger than STAMP_AFTER (greenlane/github.py:768) -- but it
        refuses only AFTER spending those git calls and that read, because the stamp's age lives
        in the comment. `Lane.stamped` is that answer kept where it costs nothing, so the
        question is answered from state instead of asked again over the network.
        """
        now = self.b.now()
        for lane in list(self.s.lanes.values()):
            if self.final(lane):
                continue
            if lane.stamped and now - lane.stamped < HEARTBEAT_EVERY_MIN:
                continue
            if self._guard(
                "heartbeat",
                lane.name,
                lambda lane=lane: self.b.heartbeat(lane.name, lane.head),
                lambda fp, lane=lane: self._quarantine_lane(
                    lane.name, f"heartbeat faulted {FAULT_LIMIT}x: {fp}"
                ),
            ):
                lane.stamped = now

    def _judge_batch(self) -> None:
        b = self.s.batch
        if b is None:
            return
        live = [
            m
            for m in b.members
            if m[0] in self.s.lanes and self.s.lanes[m[0]].head == m[1]
        ]
        if self.b.main() != b.base:
            # I2 says this cannot happen; if it does, the candidate no longer sits on main and
            # nothing it proved is worth anything. Re-queue, never land.
            self.log.append(f"batch {b.id}: main moved under it; requeued")
            self._record(b, "main-moved")
            self._requeue([m[0] for m in live])
            self.s.batch = None
            return
        if len(live) != len(b.members):
            # a member was re-pushed or withdrawn mid-test: the candidate no longer represents
            # the lanes, so its verdict is void for all of them.
            self.log.append(f"batch {b.id}: member changed under test; requeued")
            self._record(b, "member-changed")
            self._requeue([m[0] for m in live])
            self.s.batch = None
            return
        try:
            verdict, reason = self.b.checks(b.tip)
        except UnavailableLaneObject as exc:
            # idp#8936: the candidate itself is gone, so its verdict can never arrive and the
            # persisted batch would raise on every tick. Void it like a member change: requeue
            # the live lanes uncounted, clear the batch, and let the next batch be built.
            self.log.append(f"batch {b.id}: candidate tip gone ({exc}); requeued")
            self._record(b, "tip-gone")
            self._requeue([m[0] for m in live])
            self.s.batch = None
            return
        outcome = "red"
        if verdict == "pending":
            if self.b.now() - b.started > self.timeout:
                verdict, reason = "red", f"no verdict after {self.timeout:g} min"
                outcome = "timeout"
            else:
                return
        if verdict == "green":
            try:
                self.b.land(b.members, b.tip)
            except RuntimeError as e:
                # 2026-10-08, b1990..b1992: a land refused after a green candidate used to kill
                # the tick, and the next tick saw the lane head moved (land had pushed the squash
                # over it) and requeued it as new work, uncounted, squashing the squash. A
                # refused land is a red verdict on this batch: it counts against the retries.
                verdict, reason = "red", f"land refused: {e}"
                outcome = "land-refused"
        if verdict == "green":
            now = self.b.now()
            for name, head, _ in b.members:
                lane = self.s.lanes[name]
                lane.status = LANDED
                lane.reason = f"landed in {b.id}"
                self.b.report(name, head, LANDED, f"landed in {b.id}")
                self.s.verifying[name] = {
                    "head": head,
                    "tip": b.tip,
                    "batch": b.id,
                    "landed": round(now, 2),
                }
                self.s.landed += 1
                self.s.landings.append(
                    {
                        "lane": name,
                        # 0.0 is a lane from before `arrived` existed: its wait is unknown
                        "queued": round(lane.arrived, 2) if lane.arrived else None,
                        "landed": round(now, 2),
                        "batch": b.id,
                    }
                )
            del self.s.landings[:-HISTORY_KEEP]
            self.log.append(
                f"batch {b.id}: landed {len(b.members)} lane(s) -> main {b.tip}"
            )
            self._record(b, "landed")
            self.s.batch = None
            return
        # red
        if len(b.members) == 1:
            name, head, _ = b.members[0]
            lane = self.s.lanes[name]
            lane.attempts += 1
            cause = fingerprint(reason)
            epochs = self.s.failure_epochs
            distinct_mains = record_failure(epochs, name, head, b.base, cause)
            across_main_cap = distinct_mains >= LIMIT
            repeated = repeated_exact_failure(self.s.history, name, head, b.base, cause)
            # An admission block does not become green by re-running the
            # identical source/baseline. Keep the failed lane visible for the
            # owner; a changed HEAD or baseline re-arms the lifecycle.
            admission_blocked = "runner-not-allocated:" in reason
            retryable = lane.attempts <= self.retries and not repeated
            if retryable and not admission_blocked and not across_main_cap:
                # A retry is not a priority. This used to be `self.s.queued.insert(0, [name])`,
                # and `_start_batch` serves `queued` before the pending list -- so a lane that
                # had already spent a full check suite ran as a ONE-lane batch in front of lanes
                # that had never been tested at all. Measured 2026-10-11: refs/greenlane/state
                # held 12 red lanes against 11 pending, and a lane pushed 14:29:58 waited 46 min
                # for its first batch while successful ticks ran every ~80s. The lane is set
                # PENDING either way, and its `seq` is unchanged, so plain `seq` order already
                # puts it near the front: the group bought it a place ahead of newer work and a
                # suite of its own, and nothing else.
                # ...and a retry goes to the BACK of the line (2026-11-06). Keeping its `seq`
                # kept it at the front, so a lane that is red on its own -- the usual case, not
                # the flaky one -- spent the next two cycles of the one serial slot while every
                # fresh lane waited behind it. Measured on refs/greenlane/state 2026-11-06, 200
                # batches over 8.4 days: 73 ended without landing; 30 were `red/retried` and 10
                # `red/parked`, and lanes such as offline-installer-budget took three of the
                # last twelve cycles in one hour. A lane that is green on its own gets its turn
                # behind the lanes that arrived while it was failing (FIFO still bounds it, I5);
                # a lane that is red on its own no longer taxes them. Measured in
                # greenlane/simulate.py over 20 seeds x 500 lanes, with the suspect rule in
                # _start_batch: ticks to drain -23%, candidates (CI runs) -27%
                # (tests/test_greenlane_spends_no_cycle_twice.py).
                self.s.seq = (
                    max([self.s.seq, *(l.seq for l in self.s.lanes.values())]) + 1
                )
                lane.seq = self.s.seq
                lane.status = PENDING
                lane.reason = f"retry after: {reason}"
                # Said on the head, not only kept in state: the lane's own status still read
                # `testing in <batch>` for a batch that had already ended red, so an agent saw
                # a live test where there was a failure it could already be fixing.
                self.b.report(
                    name,
                    head,
                    TESTING,
                    f"retry {lane.attempts}/{self.retries} queued after red in {b.id}: {reason}",
                )
                self._record(b, outcome, "retried", reason)
            else:
                lane.status, lane.reason = RED, reason
                if admission_blocked:
                    lane.reason = f"infra admission hold [no-runner]: {reason}"
                    lane.judged_on = b.base
                if across_main_cap:
                    lane.reason = (
                        f"learned hold [cross-main:{cause}]: unchanged {head[:12]} "
                        f"failed the same cause on {distinct_mains} distinct main SHAs; "
                        f"new source required; {reason}"
                    )
                    lane.judged_on = ""
                elif repeated:
                    # Exact cause, source and trusted baseline failed twice: no-op CI
                    # repetitions cannot alter the source. A new head/main re-arms it.
                    lane.reason = f"learned hold [{cause}]: fix source; {reason}"
                    lane.judged_on = b.base
                elif self.b.main_red(b.base):
                    lane.judged_on = b.base
                self.b.report(name, head, RED, lane.reason)
                action = "parked"
                if repeated:
                    action = "learned-hold"
                if admission_blocked:
                    action = "runner-admission-hold"
                if across_main_cap:
                    action = "cross-main-hold"
                self._record(b, outcome, action, reason)
            self.log.append(
                f"batch {b.id}: {name} red ({reason}); attempts={lane.attempts}"
            )
        else:
            half = len(b.members) // 2
            first, second = (
                [m[0] for m in b.members[:half]],
                [m[0] for m in b.members[half:]],
            )
            self.s.queued[0:0] = [first, second]
            for name in first + second:
                self.s.lanes[name].status = PENDING
            self.log.append(
                f"batch {b.id}: red, bisected into {len(first)}+{len(second)}"
            )
            self._record(b, outcome, "bisected", reason)
        self.s.batch = None

    def _record(
        self, b: Batch, outcome: str, action: str = "", reason: str = ""
    ) -> None:
        """Keep one record of how this batch ended, for `latency` (bounded: HISTORY_KEEP)."""
        r = {
            "id": b.id,
            "base": b.base[:12],
            "base_full": b.base,
            "members": [m[0] for m in b.members],
            "heads": [m[1] for m in b.members],
            "policy": b.policy,
            "failure_id": fingerprint(reason),
            "started": round(b.started, 2),
            "verdict_at": round(self.b.now(), 2),
            "outcome": outcome,
        }
        if action:
            r["action"] = action
        if reason:
            r["reason"] = reason[:160]
        if len(b.members) == 1:
            name, head, _ = b.members[0]
            epoch = self.s.failure_epochs.get(name)
            if epoch and epoch.get("head") == head:
                r["distinct_failed_mains"] = len(epoch.get("bases", []))
        self.s.history.append(r)
        del self.s.history[:-HISTORY_KEEP]

    def _requeue(self, names: list[str]) -> None:
        for n in names:
            if n in self.s.lanes and self.s.lanes[n].status == TESTING:
                self.s.lanes[n].status = PENDING
                # left the parked state (or was mid-test): its conflict count is consecutive,
                # so it starts again from zero. Only a lane that conflicts through
                # REJUDGE_LIMIT successive mains is genuinely stuck.
                self.s.lanes[n].rejudged = 0
        if names:
            self.s.queued.insert(0, names)

    def _held(self, lane: Lane, base: str) -> bool:
        """A lane that does not land on a live claim waits outside the batch (idp#5612).

        claim-gate in ci-success refuses it anyway, but only after the batch has run: PR #5606
        spent b2181 that way, and its batch-mates waited on the verdict. It stays PENDING, so
        the CLAIM comment that fixes it is enough -- the next tick admits it, no re-push. The
        reason is reported once, not every tick.
        """
        why = self._claim_reason(lane, base)
        if not why:
            return False
        if lane.reason != why:
            lane.reason = why
            self.b.report(lane.name, lane.head, RED, why)
        return True

    def _claim_reason(self, lane: Lane, base: str) -> str:
        """Why this lane may not land on a live claim ("" when it may, or cannot be judged).

        The bot lane is graded on the CANDIDATE it would land, not on its history. The image
        controller rewrites the same tag lines on every build, so flux/image-updates carries
        every bump it ever made: its history names issues that have since been closed, and
        one of its commits deleted a doc. Grading that history refuses a lane whose own
        candidate is one image tag and nothing else -- measured 2026-10-27: PR #6927 sat
        pending with "no live claim: chidionyema/idp#6922 is not open" for 36 hours while
        the image it carried was already built and pushed, and every deploy in the estate
        waited on it. The candidate is what lands, so the candidate is what the claim check
        grades. Every other lane is graded on its own head, exactly as before.
        """
        if lane.name == BOT_LANE:
            candidate = self.b.rebase(lane.head, base, lane.name)
            if candidate:
                return self.b.unclaimed(candidate, base)
        return self.b.unclaimed(lane.head, base)

    def _refresh_stale_lanes(self, base: str) -> None:
        """Update lanes whose base is stale against the current main.

        A lane is stale when it was judged against an older main tip but main has since
        moved on. The lane's HEAD sha is still correct for the old base, but fails against
        the current main because the base part of the diff is now on main. Git cannot
        apply the same commit twice.

        This is distinct from a genuine conflict (the diff itself does not apply to main
        at all). A stale lane CAN apply to main -- it just needs to be rebased.
        rebase() does exactly this: it uses git cherry to find only the commits not
        already on main, and applies those. We use that result as the effective HEAD.

        Without this, a lane judged on main-100 and then tested against main-200 will
        always fail the rebase check and accumulate rejudge counts, eventually parking
        permanently, even though it could land cleanly on the current main.

        Called from _start_batch to refresh PENDING lanes that may have been force-pushed
        by agents (new remote head, same lane name) or are stale against a newer main tip.
        """
        for lane in list(self.s.lanes.values()):
            # Only refresh lanes that have been judged at least once (judged_on is a real sha).
            # A lane with no judged_on has never been through a batch and has no "old main"
            # to be stale against.
            if not lane.judged_on or lane.judged_on == base:
                continue
            # ... and only lanes that will be tested again: PENDING and CONFLICT. Refreshing a
            # RED lane stamps `judged_on` with a main that never judged it and moves the state
            # head to the rebased sha while the remote branch still carries the old one --
            # _observe_lanes then reads the mismatch as a NEW head, a new claim, and re-queues
            # a lane whose verdict should stand (2026-10-18: three candidate pushes of a red
            # lane against a still-red main, b4..b6 in the suite trace). A RED lane is
            # re-tested through the expiry path, which refreshes the head with its own guarded
            # push; a LANDED lane is out of the pipeline for good.
            if lane.status not in (PENDING, CONFLICT):
                continue
            # Stale: was judged against a different main tip. Try to rebase onto current main.
            # If that succeeds, the lane now tests cleanly against main.
            effective = self.b.rebase(lane.head, base, lane.name)
            if not effective:
                continue
            # Update lane.head and push the rebased head to remote. The push is always needed
            # for a stale lane: the agent pushed the lane against an older main tip, so the
            # remote HEAD is stale. Rebasing onto the current main produces a new remote HEAD
            # that needs to be on the branch before CI can test it against the current main.
            old = lane.head
            lane.head = effective
            lane.judged_on = base
            # push_head is optional on the Backend protocol (the :389 pattern): an
            # in-memory backend has no remote to push. The refreshed head still lands in
            # state; the GitHub backend pushes it so CI tests the rebased head.
            if hasattr(self.b, "push_head"):
                self.b.push_head(lane.name, effective)  # type: ignore[attr-defined]
            self.log.append(
                f"lane/{lane.name}: refreshed stale head {old[:7]} -> "
                f"{effective[:7]} (main moved; was {base[:7]}, now {base[:7]})"
            )

    def _base_red_reason(self, base: str) -> str:
        """Why the current base keeps failing, from history alone; "" when that is not proven.

        idp#8932: on 2026-12-01 every batch on base 064bf0a04e27 failed security-scan (expired
        waivers), 41 lanes sat ahead of the lane that repairs it, and each red lane went to the
        back of the line, so the repair was hours away while every batch was spent on a
        candidate that could not pass. The base is red for a cause when two DISTINCT lanes, each
        tested alone on this base, failed with the same fingerprint: one lane failing is the
        lane's fault, two unrelated lanes failing identically is the base's.
        """
        lanes_by_cause: dict[str, set[str]] = {}
        reason_of: dict[str, str] = {}
        for r in self.s.history:
            members = r.get("members") or []
            if (
                r.get("base_full") != base
                or r.get("outcome") != "red"
                or len(members) != 1
                or not r.get("failure_id")
            ):
                continue
            lanes_by_cause.setdefault(r["failure_id"], set()).add(members[0])
            reason_of[r["failure_id"]] = str(r.get("reason") or "")
        for cause, lanes in lanes_by_cause.items():
            if len(lanes) >= 2:
                return reason_of[cause]
        return ""

    def _repair_lane(self, pend: list[Lane], base: str) -> Optional[Lane]:
        """The pending lane that declares it repairs this red base, when the base is red.

        A lane carries `Greenlane-Repairs-Base: <job>` on its head commit. It is honoured only
        while _base_red_reason proves the base red AND the named job appears in that cause, so it
        cannot jump a green queue or claim a cause that is not failing. It must be untried
        (attempts == 0): a false claimant costs one batch alone, then is an ordinary suspect.
        """
        repairs = getattr(self.b, "repairs_base", None)
        if repairs is None:
            return None
        why = self._base_red_reason(base)
        if not why:
            return None
        for l in pend:
            if l.attempts or self._held(l, base):
                continue
            job = repairs(l.head)
            if job and job in why:
                return l
        return None

    def _start_batch(self) -> None:
        base = self.b.main()
        if self.s.batch is None:
            # idp#8936: a lane left TESTING with no batch is stranded (only PENDING lanes are
            # selected). Nothing is testing it, so it goes back to the line.
            for stranded in self.s.lanes.values():
                if stranded.status == TESTING:
                    stranded.status, stranded.reason = PENDING, ""
        # Refresh stale lanes before testing: a lane judged against an older main tip
        # will fail the rebase check against the current main even though it could land
        # cleanly. Re-computing the effective HEAD fixes this.
        self._refresh_stale_lanes(base)
        policy_receipt: dict = {"mode": "fixed", "size": self.batch_size}
        if self.s.queued:
            names = self.s.queued.pop(
                0
            )  # bisection halves were admitted with their batch
            policy_receipt = {"mode": "bisect", "size": len(names)}
        else:
            pend = sorted(
                (l for l in self.s.lanes.values() if l.status == PENDING),
                key=lambda l: l.seq,
            )
            names = []
            capacity = self.batch_size
            if self.batch_policy in ("adaptive", "adaptive-speed"):
                overhead = 0.60 if self.batch_policy == "adaptive-speed" else 0.30
                choice = choose_batch_size(
                    self.s.history, len(pend), capacity, overhead
                )
                capacity = choice.size
                policy_receipt = choice.receipt()
                policy_receipt["mode"] = self.batch_policy
                policy_receipt["overhead_weight"] = overhead
            repair = self._repair_lane(pend, base)
            if repair is not None:
                names = [repair.name]
                policy_receipt = {"mode": "repair-base", "size": 1}
                self.log.append(
                    f"repair-base: {repair.name} runs first and alone; the base is red "
                    f"for the same cause on two other lanes"
                )
            for l in [] if names else pend:
                if len(names) == capacity:
                    break
                # A SUSPECT RUNS ALONE (2026-11-06). A lane with `attempts` has already gone
                # red as a batch of one on this very head (a new head is a new Lane with zero
                # attempts). Stacked with fresh lanes it turns their candidate red, the batch
                # is bisected, and every member pays log2(n) extra cycles to rediscover what
                # the state already knew. So a suspect never joins a batch of others: at the
                # head of the line it is tested on its own, anywhere else it waits for that
                # turn. Simulated (20 seeds x 500 lanes, with the retry-to-the-back rule in
                # _judge_batch): candidates -27%, ticks to drain -23%, every invariant held.
                if l.attempts and names:
                    continue
                if not self._held(l, base):
                    names.append(l.name)
                    if l.attempts:
                        break
        names = [
            n for n in names if n in self.s.lanes and self.s.lanes[n].status == PENDING
        ]
        if not names:
            return
        tip, members = base, []
        for n in names:
            # idp#8936: one lane whose formation always faults (rebase, preflight, report) is
            # isolated here; the others still form a batch and land.
            box: list = []
            if not self._guard(
                "start",
                n,
                lambda n=n, tip=tip, box=box: box.append(
                    self._prepare_member(n, base, tip)
                ),
                lambda fp, n=n: self._quarantine_lane(
                    n, f"formation faulted {FAULT_LIMIT}x: {fp}"
                ),
            ):
                continue
            if box[0] is None:
                continue
            members.append(box[0])
            tip = box[0][2]
        if not members:
            return
        self._guard(
            "open",
            ",".join(m[0] for m in members),
            lambda: self._open_batch(base, tip, members, policy_receipt),
            lambda fp, members=members: self._split_members(
                [m[0] for m in members], fp
            ),
        )

    def _open_batch(self, base, tip, members, policy_receipt) -> None:
        """Publish the candidate, then the batch, then the reports (idp#8936).

        The state is set before any report() is made, so a report that raises can never leave
        lanes TESTING with no batch (only PENDING lanes are ever selected: they would be
        stranded for good). push_candidate runs first and the counter moves only after it, so a
        failed push leaves nothing behind.
        """
        bid = f"b{self.s.candidates + 1}"
        self.b.push_candidate(bid, tip)
        self.s.candidates += 1
        for n, _head, _ in members:
            self.s.lanes[n].status = TESTING
            self.s.lanes[n].reason = f"testing in {bid}"
        self.s.batch = Batch(bid, base, tip, members, self.b.now(), policy_receipt)
        self.log.append(
            f"batch {bid}: {len(members)} lane(s) on {base[:12]} -> candidate {tip[:12]} "
            f"policy={policy_receipt}"
        )
        for n, head, _ in members:
            try:
                self.b.report(n, head, TESTING, f"testing in {bid} at {tip[:12]}")
            except Exception as exc:  # noqa: BLE001 -- the batch is already real
                self.log.append(f"report for {n} in {bid} failed: {exc}")

    def _split_members(self, names: list[str], why: str) -> None:
        """A batch that cannot be opened FAULT_LIMIT times is split so the culprit runs alone."""
        if len(names) == 1:
            self._quarantine_lane(names[0], f"batch open faulted {FAULT_LIMIT}x: {why}")
            return
        self.s.queued[0:0] = [[n] for n in names]
        self.log.append(
            f"batch of {','.join(names)} would not open; split into singletons"
        )

    def _prepare_member(self, n: str, base: str, tip: str):
        """The per-lane formation work; returns (name, head, new tip) or None to skip it."""
        lane = self.s.lanes[n]
        # First: does this lane apply to MAIN? That is the only question CONFLICT may answer.
        #
        # This loop used to ask `rebase(lane.head, tip)` FIRST, with tip accumulating every
        # batch-mate accepted before it, and brand the lane CONFLICT when that returned None.
        # A lane that rebases perfectly onto main but overlaps a sibling in the SAME batch
        # was therefore called "does not rebase onto {tip}" -- the batch-mate's sha, which no
        # human or engine recognises as main -- and `judged_on` was set to `base`, so
        # _observe_lanes believed it had been judged against main and would only retry when
        # main moved. Parked, permanently, at REJUDGE_LIMIT=1. Measured on
        # refs/greenlane/state 2026-10-05: 18 of 30 lanes sat exactly there, holding proven
        # work main never received; the mic fix 51eca9766 was one of them and landed only
        # after a hand rebase. The reason string read like staleness, which is why it was
        # misdiagnosed as "main moved" for so long: by the time anyone read the sha, it was
        # an ancestor of a later main.
        #
        # So the two questions are asked separately, and answered honestly:
        #   rebase(head, base) is None -> the lane does not apply to main. CONFLICT, judged
        #                                 against main, exactly as judged_on says.
        #   rebase(head, tip)  is None -> it applies to main but not alongside the batch-mate
        #                                 already ahead of it. That is a batch-order collision,
        #                                 not a conflict with main: leave it PENDING so it gets
        #                                 its own batch, and it lands on the next tick.
        #
        # The lane's NAME goes with the head, because the name carries the class: a
        # generated flux/* lane is projected onto main from its image tags (idp#7140), and
        # a lane whose history carries anything else would otherwise never apply at all.
        try:
            on_main = self.b.rebase(lane.head, base, n)
        except UnavailableLaneObject as exc:
            # Isolate incomplete runner state to this one lane, not all of Greenlane.
            lane.reason = f"waiting for exact Git object: {exc}"
            self.b.report(n, lane.head, TESTING, lane.reason)
            self.log.append(f"deferred {n}: {exc}")
            return None
        if on_main is None:
            # Genuine conflict with main. Charge the retry HERE, where the grade actually
            # failed, so the count is consecutive failures against successive mains and not
            # merely the number of times main happened to move past the lane.
            lane.rejudged += 1
            lane.status, lane.reason = (
                CONFLICT,
                f"does not rebase onto main {base[:12]}",
            )
            lane.judged_on = base
            self.b.report(n, lane.head, CONFLICT, lane.reason)
            # counted, not recorded: no candidate ran, and a lane re-judged on every main
            # move would fill the ring (167 of 200 records in a 500-lane simulation)
            self.s.conflicts += 1
            return None
        # Ferrari / #7738: the existing trusted-base DoF gate can prove this
        # exact on-main candidate CANNOT pass before expensive CI begins.
        # No model inference or untrusted candidate script decides admission.
        # An unreadable preflight is UNKNOWN and goes through full CI.
        preflight = getattr(self.b, "preflight", None)
        if preflight is not None:
            admitted, why = preflight(base, on_main)
            if not admitted and why.startswith(FORMAT_REFUSAL):
                # Shift left: format-only is repaired here, not handed back to the author.
                # The pushed head re-arms the lane on the next tick.
                fixer = getattr(self.b, "format_fix", None)
                fixed = fixer(n, lane.head, base) if fixer is not None else ""
                if fixed:
                    why = f"{why} -- Greenlane formatted it and pushed {fixed[:12]}"
            if not admitted:
                lane.status, lane.reason = RED, why
                lane.judged_on = base
                self.b.report(n, lane.head, RED, why)
                self.log.append(f"preflight held {n} against {base[:12]}: {why}")
                return None
        try:
            new = self.b.rebase(lane.head, tip, n)
        except UnavailableLaneObject as exc:
            lane.reason = f"waiting for exact Git object: {exc}"
            self.b.report(n, lane.head, TESTING, lane.reason)
            self.log.append(f"deferred {n}: {exc}")
            return None
        if new is None:
            # batch-order collision: main would take it, a batch-mate would not. Not a
            # conflict -- it stays PENDING and is tried again, on its own if need be.
            self.log.append(
                f"batch: {n} applies to main {base[:12]} but not after {tip[:12]}; "
                "deferring to its own batch"
            )
            return None
        return (n, lane.head, new)
