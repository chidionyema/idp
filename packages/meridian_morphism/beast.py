"""BEAST: Pre-Dispatch Compiler & Zero-Discretion Morphism Executor."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

from .actor import Estate, TransitionReceipt
from .morphism import CommandCodeAtom
from .otto import OttoCustodian


@dataclass(frozen=True)
class DispatchResult:
    selected_cid: Optional[str]
    status: str
    code: str
    receipt: Optional[TransitionReceipt]


class BeastCompiler:
    """Inherits verified Command Codes from Crystal Lattice and executes without discretion."""

    def __init__(self, estate: Estate, otto: OttoCustodian):
        self.estate = estate
        self.otto = otto
        self.library: Dict[str, CommandCodeAtom] = {}

    def inherit(self, atom: CommandCodeAtom) -> str:
        """Automatically inherit a verified Command Code by CID."""
        if atom.cid in self.estate.lattice.quarantined_cids:
            raise ValueError(f"ERR_CID_QUARANTINED: cannot inherit {atom.cid}")
        self.library[atom.cid] = atom
        return atom.cid

    def select_morphism(
        self, actor_id: str, aspect: str
    ) -> Tuple[Optional[CommandCodeAtom], str]:
        """Pure deterministic recommendation-only selector; abstains if no eligible atom matches."""
        if actor_id not in self.estate.actors:
            return None, "ABSTAIN:UNKNOWN_ACTOR"
        actor = self.estate.actors[actor_id]
        candidates: List[CommandCodeAtom] = []
        for cid, atom in sorted(self.library.items()):
            if cid in self.estate.lattice.quarantined_cids:
                continue
            if atom.aspect != aspect and atom.aspect != "multi-aspect":
                continue
            v = self.estate.lattice.admit_coordinate(
                atom.coordinate, actor.authority, cid
            )
            if not v.ok:
                continue
            ok_in, _ = atom.coordinate.input_schema.validate_payload(actor.state)
            if ok_in and atom.precondition(actor.state):
                candidates.append(atom)
        if not candidates:
            return None, "ABSTAIN:NO_MATCHING_COMMAND_CODE"
        # Lowest cost, then deterministic CID tie-break
        candidates.sort(key=lambda a: (a.coordinate.budget.max_usd_micros, a.cid))
        return candidates[0], "SELECTED"

    def dispatch(self, obligation_id: str, actor_id: str, cid: str) -> DispatchResult:
        if cid not in self.library:
            return DispatchResult(None, "ABSTAIN", "ERR_UNKNOWN_CID", None)
        atom = self.library[cid]
        rcpt = self.estate.morph_actor(actor_id, atom)
        self.otto.record_execution_flow(obligation_id, rcpt)
        return DispatchResult(cid, rcpt.status, rcpt.code, rcpt)
