"""Failure detection and autonomous takeover (ESTATE-P0 WP-04).

Liveness is not progress: heartbeats never reset the stagnation clock.
needs_takeover compares the mission clock against the no-progress bound and
the attempt's lease expiry. begin_recovery fences the old attempt, moves the
mission to RECOVERY_PENDING and records the failure class — no founder
prompt, ownership retained.
"""

from __future__ import annotations

import time

from .fields import ConservationViolation, InvalidTransition, RecordRejected
from .model import NO_PROGRESS_BOUND_S, TERMINAL_STATES
from .util import digest_of

AUTHORISED_ACTOR_PREFIXES = ("founder", "authority:")


class RecoveryMixin:
    def needs_takeover(
        self,
        mission_id: str,
        now: float | None = None,
        bound_s: float = NO_PROGRESS_BOUND_S,
    ) -> dict:
        t = time.time() if now is None else now
        m = self._require(mission_id)
        attempt = None
        if m["current_attempt_id"]:
            attempt = self.db.execute(
                "SELECT * FROM mission_attempts WHERE attempt_id=?",
                (m["current_attempt_id"],),
            ).fetchone()
        reasons = []
        if m["state"] in TERMINAL_STATES:
            return {
                "mission_id": mission_id,
                "takeover": False,
                "reasons": [],
                "state": m["state"],
            }
        # All non-terminal states -- including pre-lease (ACCEPTED, READY) and
        # mid-recovery (RECOVERY_PENDING, REASSIGNING) -- are subject to the
        # no-progress bound and deadline so an unfulfilled obligation can never
        # silently stagnate forever (#7790, Greater Beast continuity invariant).
        if m["state"] in (
            "ACCEPTED",
            "READY",
            "RECOVERY_PENDING",
            "REASSIGNING",
        ):
            last_ev = self.db.execute(
                "SELECT MAX(created_at) AS ts FROM mission_events WHERE mission_id=?",
                (mission_id,),
            ).fetchone()
            anchors = [m["created_at"]]
            if m["last_verified_progress_at"] is not None:
                anchors.append(m["last_verified_progress_at"])
            if last_ev is not None and last_ev["ts"] is not None:
                anchors.append(last_ev["ts"])
            anchor = max(anchors)
            if t - anchor >= bound_s:
                reasons.append(
                    f"non-terminal state {m['state']} stalled for "
                    f"{t - anchor:.0f}s >= bound {bound_s:.0f}s"
                )
            if m["deadline"] is not None and t >= m["deadline"]:
                reasons.append(
                    f"non-terminal state {m['state']} exceeded deadline "
                    f"by {t - m['deadline']:.0f}s"
                )
            return {
                "mission_id": mission_id,
                "takeover": bool(reasons),
                "reasons": reasons,
                "state": m["state"],
            }
        # Active stages, including verification and promotion, require a live
        # attempt. A recovery decision is a request to reconcile pending effects,
        # not authorization to replay an external mutation.
        if attempt is None:
            reasons.append("active mission has no current attempt")
        else:
            if attempt["state"] != "RUNNING":
                reasons.append("current attempt is not RUNNING")
            if attempt["lease_expires_at"] <= t:
                reasons.append(
                    f"lease expired {t - attempt['lease_expires_at']:.0f}s ago"
                )
            anchor = attempt["last_progress_at"]
            if anchor is None:
                anchor = m["created_at"]
            if t - anchor >= bound_s:
                reasons.append(
                    f"no progress for {t - anchor:.0f}s >= bound {bound_s:.0f}s"
                )
        return {
            "mission_id": mission_id,
            "takeover": bool(reasons),
            "reasons": reasons,
            "state": m["state"],
        }

    def observe_worker_exit(
        self,
        mission_id: str,
        attempt_id: str,
        lease_epoch: int,
        *,
        returncode: int,
        observation_ref: str,
        now: float | None = None,
    ) -> dict:
        """Trusted supervisor's process-exit boundary, never an agent verdict.

        Exit zero, natural stop, token exhaustion and crash are all attempt
        outcomes, not settlement. Only the existing verified OPERATING state
        permits normal completion. Record the failed attempt and fence it
        atomically, even if its lease expired. Reconcile uncertain external
        effects before any replay. A late exit cannot fence a successor.
        """
        if type(returncode) is not int or not isinstance(observation_ref, str):
            raise RecordRejected("invalid supervisor exit observation")
        if not observation_ref.strip() or len(observation_ref) > 512:
            raise RecordRejected("exit observation needs a bounded evidence reference")
        t = time.time() if now is None else now
        with self.db:
            cur = self.db.execute("BEGIN IMMEDIATE")
            m = cur.execute(
                "SELECT state, current_attempt_id, current_lease_epoch"
                " FROM missions WHERE mission_id=?",
                (mission_id,),
            ).fetchone()
            if m is None:
                raise RecordRejected(f"unknown mission {mission_id}")
            if (
                m["current_attempt_id"] != attempt_id
                or m["current_lease_epoch"] != lease_epoch
            ):
                return {"state": m["state"], "action": "IGNORE_STALE_EXIT"}
            if m["state"] == "OPERATING":
                return {"state": "OPERATING", "action": "SETTLED"}
            attempt = cur.execute(
                "SELECT state, agent_adapter FROM mission_attempts"
                " WHERE mission_id=? AND attempt_id=? AND lease_epoch=?",
                (mission_id, attempt_id, lease_epoch),
            ).fetchone()
            if attempt is None or attempt["state"] != "RUNNING":
                raise RecordRejected("exit observation has no active attempt")
            if m["state"] not in (
                "LEASED",
                "EXECUTING",
                "CHECKPOINTING",
                "VERIFYING",
                "PROMOTING",
                "DEPLOY_VERIFY",
            ):
                raise InvalidTransition("exit observation outside active mission")
            failure_class = (
                "UNSETTLED_WORKER_EXIT" if returncode == 0 else "WORKER_EXIT_FAILURE"
            )
            fingerprint = digest_of(
                {
                    "class": failure_class,
                    "adapter": attempt["agent_adapter"],
                    "returncode": returncode,
                }
            )
            result = self._recover_in_transaction(
                cur,
                m,
                mission_id,
                failure_class,
                fingerprint,
                "recovery",
                t,
                evidence_suffix=f" exit={returncode} observation={digest_of(observation_ref)}",
            )
            return {
                **result,
                "action": "RECONCILE_AND_REASSIGN",
                "settled": False,
            }

    def begin_recovery(
        self,
        mission_id: str,
        failure_class: str,
        fingerprint: str,
        actor: str = "recovery",
        now: float | None = None,
    ) -> dict:
        t = time.time() if now is None else now
        with self.db:
            cur = self.db.execute("BEGIN IMMEDIATE")
            m = cur.execute(
                "SELECT state, current_attempt_id, current_lease_epoch"
                " FROM missions WHERE mission_id=?",
                (mission_id,),
            ).fetchone()
            if m is None:
                cur.execute("ROLLBACK")
                raise RecordRejected(f"unknown mission {mission_id}")
            if m["state"] not in (
                "LEASED",
                "EXECUTING",
                "CHECKPOINTING",
                "VERIFYING",
                "PROMOTING",
                "DEPLOY_VERIFY",
            ):
                cur.execute("ROLLBACK")
                raise InvalidTransition(f"cannot begin recovery from {m['state']}")
            return self._recover_in_transaction(
                cur, m, mission_id, failure_class, fingerprint, actor, t
            )

    def _recover_in_transaction(
        self,
        cur,
        m,
        mission_id,
        failure_class,
        fingerprint,
        actor,
        t,
        evidence_suffix="",
    ) -> dict:
        if m["current_attempt_id"]:
            cur.execute(
                "UPDATE mission_attempts SET state='FAILED',"
                " failure_class=? WHERE attempt_id=? AND state='RUNNING'",
                (failure_class, m["current_attempt_id"]),
            )
        cur.execute(
            "UPDATE missions SET state='RECOVERY_PENDING',"
            " current_attempt_id=NULL WHERE mission_id=?",
            (mission_id,),
        )
        cur.execute(
            "INSERT INTO failure_classes (failure_class_id, fingerprint,"
            " first_seen, occurrence_count, owner, status)"
            " VALUES (?,?,?,?,?,?)"
            " ON CONFLICT(fingerprint) DO UPDATE SET"
            " occurrence_count=occurrence_count+1",
            (f"fc-{fingerprint[:24]}", fingerprint, t, 1, actor, "OPEN"),
        )
        self._event(
            mission_id,
            "RECOVERY_PENDING",
            actor,
            f"failure class {failure_class}",
            f"attempt={m['current_attempt_id']} fingerprint={fingerprint}"
            + evidence_suffix,
            attempt_id=m["current_attempt_id"],
            lease_epoch=m["current_lease_epoch"],
            from_state=m["state"],
            cur=cur,
        )
        return {
            "mission_id": mission_id,
            "state": "RECOVERY_PENDING",
            "fenced_attempt": m["current_attempt_id"],
            "failure_class": failure_class,
        }

    def authorise_termination(
        self,
        mission_id: str,
        *,
        authority_actor: str,
        authority_receipt: str,
        reason: str,
        now: float | None = None,
    ) -> dict:
        """Explicitly authorised cancellation (C_t in U_{t+1} = U_t + N_t - S_t - C_t).

        Agents, workers, closed PRs and timeouts cannot call transition() to
        reach AUTHORISED_TERMINATION. Only a recognised founder/authority actor
        with a non-empty `auth:` receipt may cancel an outstanding obligation.
        """
        actor = authority_actor.strip() if isinstance(authority_actor, str) else ""
        receipt = (
            authority_receipt.strip() if isinstance(authority_receipt, str) else ""
        )
        cause = reason.strip() if isinstance(reason, str) else ""
        if not any(actor.casefold().startswith(p) for p in AUTHORISED_ACTOR_PREFIXES):
            raise InvalidTransition(
                "AUTHORISED_TERMINATION refused: actor lacks founder/authority scope"
            )
        if not receipt.startswith("auth:") or len(receipt) <= 5 or len(receipt) > 512:
            raise InvalidTransition(
                "AUTHORISED_TERMINATION refused: requires non-empty auth:<receipt>"
            )
        if not cause or len(cause) > 512:
            raise RecordRejected("AUTHORISED_TERMINATION requires a bounded reason")
        t = time.time() if now is None else now
        with self.db:
            cur = self.db.execute("BEGIN IMMEDIATE")
            m = cur.execute(
                "SELECT state, current_attempt_id, current_lease_epoch"
                " FROM missions WHERE mission_id=?",
                (mission_id,),
            ).fetchone()
            if m is None:
                cur.execute("ROLLBACK")
                raise RecordRejected(f"unknown mission {mission_id}")
            if m["state"] in TERMINAL_STATES:
                cur.execute("ROLLBACK")
                raise InvalidTransition(
                    f"mission {mission_id} is already terminal ({m['state']})"
                )
            if m["current_attempt_id"]:
                cur.execute(
                    "UPDATE mission_attempts SET state='CANCELLED',"
                    " failure_class='AUTHORISED_TERMINATION'"
                    " WHERE attempt_id=? AND state='RUNNING'",
                    (m["current_attempt_id"],),
                )
            cur.execute(
                "UPDATE missions SET state='AUTHORISED_TERMINATION',"
                " current_attempt_id=NULL WHERE mission_id=?",
                (mission_id,),
            )
            self._event(
                mission_id,
                "AUTHORISED_TERMINATION",
                actor,
                cause,
                receipt,
                attempt_id=m["current_attempt_id"],
                lease_epoch=m["current_lease_epoch"],
                from_state=m["state"],
                cur=cur,
            )
            return {
                "mission_id": mission_id,
                "state": "AUTHORISED_TERMINATION",
                "authority_actor": actor,
                "authority_receipt": receipt,
                "at": t,
            }

    def obligation_balance(
        self,
        *,
        since_event_id: int = 0,
        prior_outstanding: int = 0,
    ) -> dict:
        """Measure U_{t+1} = U_t + N_t - S_t - C_t over (since_event_id, max_event_id]."""
        if type(since_event_id) is not int or since_event_id < 0:
            raise RecordRejected("since_event_id must be a non-negative integer")
        if type(prior_outstanding) is not int or prior_outstanding < 0:
            raise RecordRejected("prior_outstanding must be a non-negative integer")
        max_event_id = self.db.execute(
            "SELECT COALESCE(MAX(event_id), 0) FROM mission_events"
        ).fetchone()[0]
        n_accepted = self.db.execute(
            "SELECT COUNT(DISTINCT mission_id) FROM mission_events"
            " WHERE event_id > ? AND from_state IS NULL AND to_state = 'ACCEPTED'",
            (since_event_id,),
        ).fetchone()[0]
        s_settled = self.db.execute(
            "SELECT COUNT(DISTINCT mission_id) FROM mission_events"
            " WHERE event_id > ? AND to_state = 'OPERATING'",
            (since_event_id,),
        ).fetchone()[0]
        c_cancelled = self.db.execute(
            "SELECT COUNT(DISTINCT mission_id) FROM mission_events"
            " WHERE event_id > ? AND to_state = 'AUTHORISED_TERMINATION'",
            (since_event_id,),
        ).fetchone()[0]
        u_actual = self.db.execute(
            "SELECT COUNT(*) FROM missions"
            " WHERE state NOT IN ('OPERATING', 'AUTHORISED_TERMINATION')"
        ).fetchone()[0]
        u_expected = prior_outstanding + n_accepted - s_settled - c_cancelled
        delta = u_actual - u_expected
        return {
            "since_event_id": since_event_id,
            "max_event_id": max_event_id,
            "u_prev": prior_outstanding,
            "n_accepted": n_accepted,
            "s_settled": s_settled,
            "c_cancelled": c_cancelled,
            "u_expected": u_expected,
            "u_actual": u_actual,
            "delta": delta,
            "conserved": delta == 0,
        }

    def verify_obligation_conservation(
        self,
        *,
        since_event_id: int = 0,
        prior_outstanding: int = 0,
    ) -> dict:
        """Fail-closed verifier for U_{t+1} = U_t + N_t - S_t - C_t and receipt integrity."""
        bal = self.obligation_balance(
            since_event_id=since_event_id, prior_outstanding=prior_outstanding
        )
        violations: list[str] = []

        # 1. Exact conservation balance check.
        if bal["delta"] != 0:
            violations.append(
                f"balance breach: U_actual={bal['u_actual']} != "
                f"U_expected={bal['u_expected']} "
                f"(U_prev={bal['u_prev']} + N={bal['n_accepted']} "
                f"- S={bal['s_settled']} - C={bal['c_cancelled']})"
            )

        # 2. No accepted obligation may vanish from the custody table.
        vanished = [
            row["mission_id"]
            for row in self.db.execute(
                "SELECT DISTINCT e.mission_id FROM mission_events e"
                " LEFT JOIN missions m ON m.mission_id = e.mission_id"
                " WHERE e.from_state IS NULL AND e.to_state = 'ACCEPTED'"
                " AND m.mission_id IS NULL"
            ).fetchall()
        ]
        if vanished:
            violations.append(
                f"accepted obligation(s) vanished from custody: {sorted(vanished)}"
            )

        # 3. Every OPERATING mission must be backed by a reconciled external effect.
        for row in self.db.execute(
            "SELECT mission_id, mandate_version FROM missions WHERE state = 'OPERATING'"
        ).fetchall():
            mid = row["mission_id"]
            ev = self.db.execute(
                "SELECT evidence FROM mission_events"
                " WHERE mission_id = ? AND to_state = 'OPERATING'"
                " ORDER BY event_id DESC LIMIT 1",
                (mid,),
            ).fetchone()
            if ev is None or not str(ev["evidence"]).startswith("effect:"):
                violations.append(
                    f"settled obligation {mid} lacks OPERATING effect event"
                )
                continue
            effect_id = str(ev["evidence"])[7:]
            eff = self.db.execute(
                "SELECT state, reconciliation_status, verified_by"
                " FROM external_effects"
                " WHERE effect_id = ? AND mission_id = ?",
                (effect_id, mid),
            ).fetchone()
            if (
                eff is None
                or eff["state"] != "OBSERVED"
                or eff["reconciliation_status"] != "RECONCILED"
                or not eff["verified_by"]
            ):
                violations.append(
                    f"settled obligation {mid} lacks reconciled external effect {effect_id}"
                )

        # 4. Every AUTHORISED_TERMINATION mission must carry an authorised receipt event.
        for row in self.db.execute(
            "SELECT mission_id FROM missions WHERE state = 'AUTHORISED_TERMINATION'"
        ).fetchall():
            mid = row["mission_id"]
            ev = self.db.execute(
                "SELECT actor, evidence FROM mission_events"
                " WHERE mission_id = ? AND to_state = 'AUTHORISED_TERMINATION'"
                " ORDER BY event_id DESC LIMIT 1",
                (mid,),
            ).fetchone()
            if (
                ev is None
                or not any(
                    str(ev["actor"]).strip().casefold().startswith(p)
                    for p in AUTHORISED_ACTOR_PREFIXES
                )
                or not str(ev["evidence"]).startswith("auth:")
                or len(str(ev["evidence"])) <= 5
            ):
                violations.append(
                    f"terminated obligation {mid} lacks authorised cancellation receipt"
                )

        if violations:
            raise ConservationViolation("; ".join(violations))
        return bal
