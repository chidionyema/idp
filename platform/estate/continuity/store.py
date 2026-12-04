"""MissionStore: the deterministic custody authority (ESTATE-P0).

Every mutation goes through compare-and-swap under BEGIN IMMEDIATE. Acceptance
and the initial checkpoint land in one transaction: a mission never exists only
inside a conversation. Workers propose; this store decides.
"""

from __future__ import annotations

import json
from types import MappingProxyType
import sqlite3
import time
from typing import Any, Dict, Optional

from .accept import AcceptMixin
from .accept_txn import AcceptTxnMixin
from .checkpoints import CheckpointMixin
from .effects import EffectsMixin
from .fields import InvalidTransition, UnknownField
from .leases import LeaseMixin
from .model import NO_PROGRESS_BOUND_S, TERMINAL_STATES
from .recovery import RecoveryMixin
from .schema import SCHEMA
from .schema2 import SCHEMA_2
from .transitions import TransitionMixin
from .util import canonical, digest_of

PRIORITY_RANK = {"P0": 0, "P1": 1, "P2": 2, "P3": 3}


class MissionStore(
    AcceptTxnMixin,
    EffectsMixin,
    TransitionMixin,
    CheckpointMixin,
    LeaseMixin,
    AcceptMixin,
    RecoveryMixin,
):
    def __init__(self, path, *, trusted_verifier_keys=None) -> None:
        # This registry must come from the host's independently admitted
        # configuration, never from a worker's receipt. An unconfigured host
        # may retain pending intents but cannot certify operational effects.
        keys = dict(trusted_verifier_keys or {})
        if any(
            not isinstance(name, str)
            or not name.strip()
            or not isinstance(key, bytes)
            or len(key) != 32
            for name, key in keys.items()
        ):
            raise ValueError(
                "trusted verifier keys must be Ed25519 32-byte public keys"
            )
        if len(set(keys.values())) != len(keys):
            raise ValueError(
                "one public key cannot represent multiple independent verifiers"
            )
        self._trusted_verifier_keys = MappingProxyType(keys)
        self.path = str(path)
        self.db = sqlite3.connect(self.path, timeout=30.0, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA busy_timeout=30000")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript(SCHEMA)
        self.db.executescript(SCHEMA_2)

    def close(self) -> None:
        self.db.close()

    def _strict(self, record: Dict[str, Any], fields) -> Dict[str, Any]:
        unknown = set(record) - set(fields)
        if unknown:
            raise UnknownField(f"unknown fields: {sorted(unknown)}")
        missing = {"mission_id"} & set(fields) - set(record)
        if missing:
            raise UnknownField(f"missing fields: {sorted(missing)}")
        return record

    def get_mission(self, mission_id: str) -> Optional[Dict[str, Any]]:
        row = self.db.execute(
            "SELECT * FROM missions WHERE mission_id=?", (mission_id,)
        ).fetchone()
        if row is None:
            return None
        mission = dict(row)
        mission["dependencies"] = json.loads(mission["dependencies"])
        return mission

    def _require(self, mission_id: str) -> Dict[str, Any]:
        mission = self.get_mission(mission_id)
        if mission is None:
            raise InvalidTransition(f"unknown mission {mission_id}")
        return mission

    def _event(
        self,
        mission_id,
        to_state,
        actor,
        cause,
        evidence="",
        attempt_id=None,
        lease_epoch=None,
        from_state=None,
        cur=None,
    ):
        cur.execute(
            "INSERT INTO mission_events (mission_id, attempt_id, lease_epoch,"
            " from_state, to_state, actor, cause, evidence, created_at)"
            " VALUES (?,?,?,?,?,?,?,?,?)",
            (
                mission_id,
                attempt_id,
                lease_epoch,
                from_state,
                to_state,
                actor,
                cause,
                evidence,
                time.time(),
            ),
        )

    def _detect_dependency_cycles(
        self, missions_by_id: Dict[str, Dict[str, Any]]
    ) -> set:
        """Return set of mission_ids participating in any dependency cycle."""
        cyclic = set()
        state: Dict[str, int] = {}  # 0=unvisited, 1=visiting, 2=done
        stack: list = []

        def dfs(node: str) -> None:
            state[node] = 1
            stack.append(node)
            for dep in missions_by_id[node].get("dependencies") or []:
                if dep not in missions_by_id:
                    continue
                st = state.get(dep, 0)
                if st == 1:
                    idx = stack.index(dep)
                    cyclic.update(stack[idx:])
                elif st == 0:
                    dfs(dep)
            stack.pop()
            state[node] = 2

        for mid in sorted(missions_by_id):
            if state.get(mid, 0) == 0:
                dfs(mid)
        return cyclic

    def reduce_will(
        self,
        now: Optional[float] = None,
        bound_s: float = NO_PROGRESS_BOUND_S,
    ) -> Dict[str, Any]:
        """Canonical Greater Beast will reduction W_t = Reduce(H_t) (#8415, #7790).

        Reduces the full durable instruction history H_t while preserving
        supersessions (AUTHORISED_TERMINATION), causal dependencies, conflicts,
        continuity violations, and independently verified fulfilment.
        """
        t = time.time() if now is None else now
        rows = self.db.execute("SELECT * FROM missions").fetchall()
        missions = []
        for row in rows:
            m = dict(row)
            m["dependencies"] = json.loads(m["dependencies"])
            missions.append(m)
        missions.sort(
            key=lambda m: (
                PRIORITY_RANK.get(m.get("priority", "P1"), 9),
                m["created_at"],
                m["mission_id"],
            )
        )
        by_id = {m["mission_id"]: m for m in missions}

        verified_fulfilment = []
        unverified_operating = []
        superseded = []
        unresolved = []

        for m in missions:
            mid = m["mission_id"]
            if m["state"] == "AUTHORISED_TERMINATION":
                superseded.append(mid)
            elif m["state"] == "OPERATING":
                if len(self.pending_effects(mid)) == 0:
                    verified_fulfilment.append(mid)
                else:
                    unverified_operating.append(mid)
                    unresolved.append(m)
            else:
                unresolved.append(m)

        verified_set = set(verified_fulfilment)
        superseded_set = set(superseded)
        conflicts = []
        conflicted_ids = set()

        # 1. Conflicting active obligations claiming the same instruction_id
        active_by_inst: Dict[str, list] = {}
        for m in unresolved:
            active_by_inst.setdefault(m["instruction_id"], []).append(m)
        for inst_id, group in sorted(active_by_inst.items()):
            if len(group) > 1:
                digests = {(g["goal"], g["acceptance_contract_digest"]) for g in group}
                if len(digests) > 1:
                    mids = [g["mission_id"] for g in group]
                    conflicts.append(
                        {
                            "kind": "CONFLICTING_ACTIVE_INSTRUCTION",
                            "instruction_id": inst_id,
                            "mission_ids": mids,
                        }
                    )
                    conflicted_ids.update(mids)

        # 2. Cyclic dependencies among missions
        cyclic_ids = self._detect_dependency_cycles(by_id)
        for mid in sorted(cyclic_ids):
            if by_id[mid]["state"] not in TERMINAL_STATES:
                conflicts.append(
                    {
                        "kind": "CYCLIC_DEPENDENCY",
                        "mission_id": mid,
                        "dependencies": list(by_id[mid]["dependencies"]),
                    }
                )
                conflicted_ids.add(mid)

        # 3. Active mission depending on an explicitly cancelled/superseded mission
        for m in unresolved:
            mid = m["mission_id"]
            cancelled_deps = [d for d in m["dependencies"] if d in superseded_set]
            if cancelled_deps:
                conflicts.append(
                    {
                        "kind": "CANCELLED_DEPENDENCY",
                        "mission_id": mid,
                        "cancelled_dependencies": cancelled_deps,
                    }
                )
                conflicted_ids.add(mid)

        active_will = []
        runnable_obligations = []
        blocked_obligations = []
        continuity_violations = []

        for m in unresolved:
            mid = m["mission_id"]
            unmet_deps = [d for d in m["dependencies"] if d not in verified_set]
            in_conflict = mid in conflicted_ids
            tk = self.needs_takeover(mid, now=t, bound_s=bound_s)
            if tk["takeover"]:
                continuity_violations.append(
                    {
                        "mission_id": mid,
                        "instruction_id": m["instruction_id"],
                        "state": m["state"],
                        "reasons": tk["reasons"],
                    }
                )
            runnable = (not in_conflict) and (len(unmet_deps) == 0)
            entry = {
                "mission_id": mid,
                "instruction_id": m["instruction_id"],
                "mandate_id": m["mandate_id"],
                "mandate_version": m["mandate_version"],
                "priority": m["priority"],
                "state": m["state"],
                "runnable": runnable,
                "in_conflict": in_conflict,
                "unmet_dependencies": unmet_deps,
                "takeover_needed": tk["takeover"],
                "last_checkpoint_digest": m["last_checkpoint_digest"],
                "retry_budget_remaining": m["retry_budget_remaining"],
            }
            active_will.append(entry)
            if runnable:
                runnable_obligations.append(mid)
            elif not in_conflict:
                blocked_obligations.append(mid)

        summary = {
            "now": t,
            "total_instruction_history": len(missions),
            "active_will_count": len(active_will),
            "verified_fulfilment_count": len(verified_fulfilment),
            "unresolved_obligations_count": len(unresolved),
            "continuity_violations_count": len(continuity_violations),
            "superseded_count": len(superseded),
            "conflict_count": len(conflicts),
            "unverified_operating": unverified_operating,
            "verified_fulfilment": verified_fulfilment,
            "runnable_obligations": runnable_obligations,
            "blocked_obligations": blocked_obligations,
            "conflicts": conflicts,
            "continuity_violations": continuity_violations,
            "active_will": active_will,
        }
        summary["will_digest"] = digest_of(
            canonical(
                {
                    "active_will": active_will,
                    "verified_fulfilment": verified_fulfilment,
                    "conflicts": conflicts,
                }
            )
        )
        return summary

    def advance_or_recover_all(
        self,
        now: Optional[float] = None,
        bound_s: float = NO_PROGRESS_BOUND_S,
        actor: str = "beast:continuity",
    ) -> Dict[str, Any]:
        """Autonomous persistence-of-will sweep (#7790, #8415).

        Mechanically enforces Box(Unfulfilled(I) => Diamond_{<=Delta_I} AdvanceOrRecover(I)):
        fences stalled attempts into KARMA failure classes, advances stalled pre-lease
        or recovery states, and emits Otto-checkpointed reassignment directives without
        founder intervention.
        """
        t = time.time() if now is None else now
        reduced = self.reduce_will(now=t, bound_s=bound_s)
        recovered = []
        advanced = []
        dispatch_directives = []
        skipped_conflicts = []

        for entry in reduced["active_will"]:
            mid = entry["mission_id"]
            if entry["in_conflict"]:
                skipped_conflicts.append(mid)
                continue
            if not entry["takeover_needed"]:
                if entry["runnable"] and entry["state"] in ("READY", "REASSIGNING"):
                    ckpt = self.restore_latest_checkpoint(mid)
                    dispatch_directives.append(
                        {
                            "mission_id": mid,
                            "instruction_id": entry["instruction_id"],
                            "state": entry["state"],
                            "action": "DISPATCH_RUNNABLE",
                            "goal_digest": ckpt.get("goal_digest") if ckpt else None,
                            "checkpoint_sequence": ckpt.get("sequence")
                            if ckpt
                            else None,
                            "checkpoint_digest": entry["last_checkpoint_digest"],
                            "retry_budget_remaining": entry["retry_budget_remaining"],
                        }
                    )
                continue

            tk = self.needs_takeover(mid, now=t, bound_s=bound_s)
            reasons = tk["reasons"]
            state = entry["state"]

            if state == "ACCEPTED":
                self.transition(
                    mid,
                    "READY",
                    actor="estate",
                    cause="autonomous_admission_advance",
                    evidence="; ".join(reasons),
                    now=t,
                )
                advanced.append({"mission_id": mid, "from": "ACCEPTED", "to": "READY"})
                if entry["runnable"]:
                    ckpt = self.restore_latest_checkpoint(mid)
                    dispatch_directives.append(
                        {
                            "mission_id": mid,
                            "instruction_id": entry["instruction_id"],
                            "state": "READY",
                            "action": "DISPATCH_AFTER_ADMISSION_RECOVERY",
                            "goal_digest": ckpt.get("goal_digest") if ckpt else None,
                            "checkpoint_sequence": ckpt.get("sequence")
                            if ckpt
                            else None,
                            "checkpoint_digest": entry["last_checkpoint_digest"],
                            "retry_budget_remaining": entry["retry_budget_remaining"],
                        }
                    )
            elif state == "RECOVERY_PENDING":
                self.transition(
                    mid,
                    "REASSIGNING",
                    actor="recovery",
                    cause="autonomous_recovery_advance",
                    evidence="; ".join(reasons),
                    now=t,
                )
                advanced.append(
                    {
                        "mission_id": mid,
                        "from": "RECOVERY_PENDING",
                        "to": "REASSIGNING",
                    }
                )
                ckpt = self.restore_latest_checkpoint(mid)
                dispatch_directives.append(
                    {
                        "mission_id": mid,
                        "instruction_id": entry["instruction_id"],
                        "state": "REASSIGNING",
                        "action": "REASSIGN_SUCCESSOR",
                        "goal_digest": ckpt.get("goal_digest") if ckpt else None,
                        "checkpoint_sequence": ckpt.get("sequence") if ckpt else None,
                        "checkpoint_digest": entry["last_checkpoint_digest"],
                        "retry_budget_remaining": entry["retry_budget_remaining"],
                    }
                )
            elif state in ("READY", "REASSIGNING"):
                ckpt = self.restore_latest_checkpoint(mid)
                dispatch_directives.append(
                    {
                        "mission_id": mid,
                        "instruction_id": entry["instruction_id"],
                        "state": state,
                        "action": "ESCALATE_STALLED_DISPATCH",
                        "reasons": reasons,
                        "goal_digest": ckpt.get("goal_digest") if ckpt else None,
                        "checkpoint_sequence": ckpt.get("sequence") if ckpt else None,
                        "checkpoint_digest": entry["last_checkpoint_digest"],
                        "retry_budget_remaining": entry["retry_budget_remaining"],
                    }
                )
            elif state in (
                "LEASED",
                "EXECUTING",
                "CHECKPOINTING",
                "VERIFYING",
                "PROMOTING",
                "DEPLOY_VERIFY",
            ):
                joined = "; ".join(reasons)
                if "deadline" in joined:
                    fc = "DEADLINE_EXCEEDED"
                elif "lease expired" in joined:
                    fc = "LEASE_EXPIRED"
                else:
                    fc = "STAGNATION_NO_PROGRESS"
                fp = digest_of(f"{mid}:{state}:{fc}")
                rec = self.begin_recovery(mid, fc, fp, actor=actor, now=t)
                self.transition(
                    mid,
                    "REASSIGNING",
                    actor="recovery",
                    cause="autonomous_takeover_reassign",
                    evidence=joined,
                    now=t,
                )
                recovered.append(
                    {
                        "mission_id": mid,
                        "from": state,
                        "to": "REASSIGNING",
                        "failure_class": fc,
                        "fenced_attempt": rec["fenced_attempt"],
                    }
                )
                ckpt = self.restore_latest_checkpoint(mid)
                dispatch_directives.append(
                    {
                        "mission_id": mid,
                        "instruction_id": entry["instruction_id"],
                        "state": "REASSIGNING",
                        "action": "REASSIGN_AFTER_RECOVERY",
                        "failure_class": fc,
                        "fenced_attempt": rec["fenced_attempt"],
                        "goal_digest": ckpt.get("goal_digest") if ckpt else None,
                        "checkpoint_sequence": ckpt.get("sequence") if ckpt else None,
                        "checkpoint_digest": entry["last_checkpoint_digest"],
                        "retry_budget_remaining": entry["retry_budget_remaining"],
                    }
                )

        return {
            "now": t,
            "evaluated": len(reduced["active_will"]),
            "recovered": recovered,
            "advanced": advanced,
            "dispatch_directives": dispatch_directives,
            "skipped_conflicts": skipped_conflicts,
        }
