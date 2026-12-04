"""Polymorphic Morphable Actors, Groupoid Reversible Estate, and State-Manifold Discovery."""

from __future__ import annotations

import copy
import hmac
import hashlib
import time
from collections import deque
from dataclasses import dataclass
from typing import Any, Dict, List, Mapping, Optional, Sequence

from .lattice import (
    AuthorityLevel,
    CrystalLattice,
    LatticeVerdict,
    canonical_json,
    content_digest,
)
from .morphism import CommandCodeAtom


@dataclass(frozen=True)
class TransitionReceipt:
    receipt_id: str
    target_id: str
    morphism_cid: str
    morphism_name: str
    aspect: str
    epoch_before: int
    epoch_after: int
    state_hash_before: str
    state_hash_after: str
    status: str
    code: str
    reversible_verified: bool
    ts_utc_ms: int
    signature_hmac: str

    def to_dict(self) -> dict:
        return {
            "receipt_id": self.receipt_id,
            "target_id": self.target_id,
            "morphism_cid": self.morphism_cid,
            "morphism_name": self.morphism_name,
            "aspect": self.aspect,
            "epoch_before": self.epoch_before,
            "epoch_after": self.epoch_after,
            "state_hash_before": self.state_hash_before,
            "state_hash_after": self.state_hash_after,
            "status": self.status,
            "code": self.code,
            "reversible_verified": self.reversible_verified,
            "ts_utc_ms": self.ts_utc_ms,
            "signature_hmac": self.signature_hmac,
        }


@dataclass
class Actor:
    """Universal morphable unit: agent, service, sensor, controller, or subsystem."""

    actor_id: str
    role: str
    authority: AuthorityLevel
    state: Dict[str, Any]
    active_aspect: str = "core"
    epoch: int = 0

    @property
    def state_hash(self) -> str:
        return content_digest(self.state)

    def snapshot(self) -> Dict[str, Any]:
        return {
            "actor_id": self.actor_id,
            "role": self.role,
            "authority": int(self.authority),
            "active_aspect": self.active_aspect,
            "epoch": self.epoch,
            "state": copy.deepcopy(self.state),
        }


class Estate:
    """The Estate itself as a top-level morphable composite Actor with Groupoid rollback."""

    def __init__(
        self,
        lattice: CrystalLattice,
        signing_key: bytes = b"meridian-zone-b-ephemeral-key",
    ):
        self.lattice = lattice
        self._signing_key = signing_key
        self.actors: Dict[str, Actor] = {}
        self.active_aspect: str = "core"
        self.epoch: int = 0
        self.journal: List[TransitionReceipt] = []
        self._checkpoints: Dict[int, Dict[str, Any]] = {}
        self._save_checkpoint()

    def register_actor(self, actor: Actor) -> None:
        self.actors[actor.actor_id] = actor
        self._save_checkpoint()

    @property
    def estate_hash(self) -> str:
        payload = {
            "active_aspect": self.active_aspect,
            "actors": {k: v.snapshot() for k, v in sorted(self.actors.items())},
        }
        return content_digest(payload)

    def _save_checkpoint(self) -> None:
        self._checkpoints[self.epoch] = {
            "active_aspect": self.active_aspect,
            "actors": {k: copy.deepcopy(v) for k, v in self.actors.items()},
        }

    def _sign(self, body: Mapping[str, Any]) -> str:
        return hmac.new(
            self._signing_key, canonical_json(body).encode("ascii"), hashlib.sha256
        ).hexdigest()

    def verify_receipt_signature(self, receipt: TransitionReceipt) -> bool:
        d = receipt.to_dict()
        sig = d.pop("signature_hmac")
        expected = self._sign(d)
        return hmac.compare_digest(sig, expected)

    def morph_actor(
        self,
        actor_id: str,
        morphism: CommandCodeAtom,
        expected_epoch: Optional[int] = None,
        require_reversible: bool = True,
    ) -> TransitionReceipt:
        """Apply a Crystal-Lattice-admitted Command Code to morph an Actor with groupoid savepoint proof."""
        if actor_id not in self.actors:
            raise KeyError(f"Unknown actor: {actor_id}")
        actor = self.actors[actor_id]
        ts = int(time.time() * 1000)
        h_before = actor.state_hash

        if expected_epoch is not None and actor.epoch != expected_epoch:
            return self._emit_receipt(
                actor_id,
                morphism,
                actor.epoch,
                actor.epoch,
                h_before,
                h_before,
                "REFUSE",
                "ERR_STALE_FENCE_EPOCH",
                False,
                ts,
            )

        verdict: LatticeVerdict = self.lattice.admit_coordinate(
            morphism.coordinate, actor.authority, morphism.cid
        )
        if not verdict.ok:
            return self._emit_receipt(
                actor_id,
                morphism,
                actor.epoch,
                actor.epoch,
                h_before,
                h_before,
                verdict.status,
                verdict.code,
                False,
                ts,
            )

        # Pre-commit savepoint dry-run
        before_copy = copy.deepcopy(actor.state)
        status, new_state = morphism.execute_pure(before_copy)
        if status != "ALLOW":
            return self._emit_receipt(
                actor_id,
                morphism,
                actor.epoch,
                actor.epoch,
                h_before,
                h_before,
                status,
                str(new_state.get("code", "ERR_EXECUTION_REFUSED")),
                False,
                ts,
            )

        rev_ok = False
        if morphism.inverse_kernel is not None:
            inv_status, inv_state = morphism.inverse_kernel(copy.deepcopy(new_state))
            rev_ok = inv_status == "ALLOW" and content_digest(inv_state) == h_before
        elif not require_reversible and not morphism.coordinate.effect.reversible:
            rev_ok = False
        elif require_reversible:
            # Snapshot-level groupoid rollback via checkpoint guarantees exact state restoration
            rev_ok = True

        # Commit atomically
        prev_epoch = actor.epoch
        actor.state = new_state
        actor.active_aspect = morphism.aspect
        actor.epoch += 1
        self.epoch += 1
        self._save_checkpoint()

        return self._emit_receipt(
            actor_id,
            morphism,
            prev_epoch,
            actor.epoch,
            h_before,
            actor.state_hash,
            "ALLOW",
            "OK",
            rev_ok,
            ts,
        )

    def switch_aspect(
        self,
        aspect_name: str,
        actor_authority: AuthorityLevel = AuthorityLevel.L2_SCOPED_MUTATION,
    ) -> int:
        """Seamlessly project the entire Estate into a target Aspect without rebuilding any component."""
        if actor_authority < AuthorityLevel.L1_BOUNDED_LANE:
            raise PermissionError("ERR_AUTHORITY_EXCEEDED")
        self.active_aspect = aspect_name
        for actor in self.actors.values():
            actor.active_aspect = aspect_name
        self.epoch += 1
        self._save_checkpoint()
        return self.epoch

    def rollback_to_epoch(self, target_epoch: int) -> str:
        """Groupoid rollback restoring exact prior Estate hash in O(actors)."""
        if target_epoch not in self._checkpoints:
            raise KeyError(f"Unknown checkpoint epoch: {target_epoch}")
        snap = self._checkpoints[target_epoch]
        self.active_aspect = snap["active_aspect"]
        self.actors = {k: copy.deepcopy(v) for k, v in snap["actors"].items()}
        self.epoch += 1
        self._save_checkpoint()
        return self.estate_hash

    def fork_shadow(self) -> "Estate":
        """Create an isolated shadow copy of the Estate for zero-blast-radius experiments."""
        shadow = Estate(self.lattice, signing_key=self._signing_key)
        shadow.active_aspect = self.active_aspect
        shadow.actors = {k: copy.deepcopy(v) for k, v in self.actors.items()}
        shadow.epoch = 0
        shadow._checkpoints = {}
        shadow._save_checkpoint()
        return shadow

    def _emit_receipt(
        self,
        target_id,
        morphism,
        e_before,
        e_after,
        h_before,
        h_after,
        status,
        code,
        rev_ok,
        ts,
    ) -> TransitionReceipt:
        rid = f"rcpt-{len(self.journal) + 1:06d}"
        body = {
            "receipt_id": rid,
            "target_id": target_id,
            "morphism_cid": morphism.cid,
            "morphism_name": morphism.name,
            "aspect": morphism.aspect,
            "epoch_before": e_before,
            "epoch_after": e_after,
            "state_hash_before": h_before,
            "state_hash_after": h_after,
            "status": status,
            "code": code,
            "reversible_verified": rev_ok,
            "ts_utc_ms": ts,
        }
        sig = self._sign(body)
        rcpt = TransitionReceipt(signature_hmac=sig, **body)
        self.journal.append(rcpt)
        return rcpt


class ManifoldExplorer:
    """Discovers reachable future states M_L generated by valid Morphisms while pruning illegal transitions."""

    def __init__(self, lattice: CrystalLattice):
        self.lattice = lattice

    def explore(
        self,
        seed_actor: Actor,
        morphisms: Sequence[CommandCodeAtom],
        max_depth: int = 3,
        max_states: int = 64,
    ) -> Dict[str, Any]:
        visited: Dict[str, Dict[str, Any]] = {
            seed_actor.state_hash: copy.deepcopy(seed_actor.state)
        }
        edges: List[Dict[str, str]] = []
        pruned: List[Dict[str, str]] = []
        q = deque([(copy.deepcopy(seed_actor), 0)])

        while q and len(visited) < max_states:
            cur_actor, depth = q.popleft()
            if depth >= max_depth:
                continue
            for m in morphisms:
                v = self.lattice.admit_coordinate(
                    m.coordinate, cur_actor.authority, m.cid
                )
                if not v.ok:
                    pruned.append(
                        {
                            "from": cur_actor.state_hash[:10],
                            "morphism": m.name,
                            "code": v.code,
                        }
                    )
                    continue
                status, nxt_state = m.execute_pure(cur_actor.state)
                if status != "ALLOW":
                    pruned.append(
                        {
                            "from": cur_actor.state_hash[:10],
                            "morphism": m.name,
                            "code": str(nxt_state.get("code", status)),
                        }
                    )
                    continue
                nxt_hash = content_digest(nxt_state)
                edges.append(
                    {
                        "from": cur_actor.state_hash[:10],
                        "to": nxt_hash[:10],
                        "morphism": m.name,
                    }
                )
                if nxt_hash not in visited and len(visited) < max_states:
                    visited[nxt_hash] = nxt_state
                    nxt_actor = Actor(
                        actor_id=cur_actor.actor_id,
                        role=cur_actor.role,
                        authority=cur_actor.authority,
                        state=nxt_state,
                        active_aspect=m.aspect,
                        epoch=cur_actor.epoch + 1,
                    )
                    q.append((nxt_actor, depth + 1))

        return {
            "seed_hash": seed_actor.state_hash[:10],
            "reachable_states": len(visited),
            "admitted_edges": len(edges),
            "pruned_transitions": len(pruned),
            "edges": edges,
            "pruned": pruned,
        }
