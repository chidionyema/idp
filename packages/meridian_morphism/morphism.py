"""Command Code Atoms & Enriched Monoidal Algebra of Composition."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Mapping, Optional, Tuple

from .lattice import (
    AuthorityLevel,
    BudgetEnvelope,
    EpistemicTier,
    LatticeCoordinate,
    TypeSchema,
    content_digest,
)

MorphismFn = Callable[[Mapping[str, Any]], Tuple[str, Dict[str, Any]]]
PredicateFn = Callable[[Mapping[str, Any]], bool]


class CompositionError(ValueError):
    """Raised statically when an algebraically invalid composition is attempted."""


@dataclass(frozen=True)
class CommandCodeAtom:
    """Smallest meaningful unit of reusable, proof-bearing executable thought."""

    name: str
    version: str
    aspect: str
    coordinate: LatticeCoordinate
    kernel: MorphismFn = field(repr=False, compare=False)
    precondition: PredicateFn = field(default=lambda _: True, repr=False, compare=False)
    postcondition: PredicateFn = field(
        default=lambda _: True, repr=False, compare=False
    )
    inverse_kernel: Optional[MorphismFn] = field(
        default=None, repr=False, compare=False
    )
    provenance: Tuple[str, ...] = field(default_factory=tuple)
    metadata: Tuple[Tuple[str, Any], ...] = field(default_factory=tuple)

    @property
    def cid(self) -> str:
        return content_digest(
            {
                "name": self.name,
                "version": self.version,
                "aspect": self.aspect,
                "coordinate": self.coordinate.to_dict(),
                "provenance": list(self.provenance),
                "metadata": dict(self.metadata),
            }
        )

    def execute_pure(self, state: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
        """Execute atom with mandatory pre/post and schema validation. Returns (status, out_payload)."""
        ok_in, err_in = self.coordinate.input_schema.validate_payload(state)
        if not ok_in:
            return "REFUSE", {"code": "ERR_TYPE_MISMATCH", "detail": err_in}
        if not self.precondition(state):
            return "ABSTAIN", {
                "code": "ERR_PRECONDITION_UNSATISFIED",
                "atom": self.name,
            }
        status, out = self.kernel(state)
        if status != "ALLOW":
            return status, out
        ok_out, err_out = self.coordinate.output_schema.validate_payload(out)
        if not ok_out:
            return "REFUSE", {"code": "ERR_OUTPUT_SCHEMA_VIOLATION", "detail": err_out}
        if not self.postcondition(out):
            return "REFUSE", {"code": "ERR_POSTCONDITION_FAILED", "atom": self.name}
        return "ALLOW", out

    def to_manifest(self) -> dict:
        return {
            "cid": self.cid,
            "name": self.name,
            "version": self.version,
            "aspect": self.aspect,
            "coordinate": self.coordinate.to_dict(),
            "provenance": list(self.provenance),
            "reversible": self.inverse_kernel is not None
            and self.coordinate.effect.reversible,
            "metadata": dict(self.metadata),
        }


def compose_seq(
    t1: CommandCodeAtom, t2: CommandCodeAtom, name: Optional[str] = None
) -> CommandCodeAtom:
    """Sequential composition (t2 o t1) with static type and budget conservation checks."""
    if not t2.coordinate.input_schema.subsumes(t1.coordinate.output_schema):
        raise CompositionError(
            f"ERR_TYPE_MISMATCH: {t1.name} outputs {sorted(t1.coordinate.output_schema.required_keys)} "
            f"which does not satisfy {t2.name} input {sorted(t2.coordinate.input_schema.required_keys)}"
        )
    budget, err = t1.coordinate.budget.combine_seq(t2.coordinate.budget)
    if err or budget is None:
        raise CompositionError(err)

    coord = LatticeCoordinate(
        input_schema=t1.coordinate.input_schema,
        output_schema=t2.coordinate.output_schema,
        authority=AuthorityLevel(max(t1.coordinate.authority, t2.coordinate.authority)),
        effect=t1.coordinate.effect.union(t2.coordinate.effect),
        epistemic_min=EpistemicTier(
            max(t1.coordinate.epistemic_min, t2.coordinate.epistemic_min)
        ),
        budget=budget,
    )

    def seq_kernel(state: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
        s1, mid = t1.execute_pure(state)
        if s1 != "ALLOW":
            return s1, mid
        return t2.execute_pure(mid)

    inv = None
    if t1.inverse_kernel and t2.inverse_kernel:

        def seq_inv(state: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
            s2, mid = t2.inverse_kernel(state)
            if s2 != "ALLOW":
                return s2, mid
            return t1.inverse_kernel(mid)

        inv = seq_inv

    return CommandCodeAtom(
        name=name or f"seq({t1.name},{t2.name})",
        version="1.0.0",
        aspect=t1.aspect if t1.aspect == t2.aspect else "multi-aspect",
        coordinate=coord,
        kernel=seq_kernel,
        precondition=t1.precondition,
        postcondition=t2.postcondition,
        inverse_kernel=inv,
        provenance=(t1.cid, t2.cid),
        metadata=(("op", "seq"),),
    )


def compose_par(
    t1: CommandCodeAtom, t2: CommandCodeAtom, name: Optional[str] = None
) -> CommandCodeAtom:
    """Parallel tensor composition (t1 (x) t2) enforcing Bernstein write/read disjointness."""
    if not t1.coordinate.effect.bernstein_disjoint(t2.coordinate.effect):
        raise CompositionError(
            f"ERR_BERNSTEIN_CONFLICT: {t1.name} writes {sorted(t1.coordinate.effect.write_set)} "
            f"collides with {t2.name} footprint"
        )
    budget, err = t1.coordinate.budget.combine_par(t2.coordinate.budget)
    if err or budget is None:
        raise CompositionError(err)

    in_schema = TypeSchema(
        name=f"par_in({t1.name},{t2.name})",
        required_keys=t1.coordinate.input_schema.required_keys
        | t2.coordinate.input_schema.required_keys,
        optional_keys=t1.coordinate.input_schema.optional_keys
        | t2.coordinate.input_schema.optional_keys,
    )
    out_schema = TypeSchema(
        name=f"par_out({t1.name},{t2.name})",
        required_keys=t1.coordinate.output_schema.required_keys
        | t2.coordinate.output_schema.required_keys,
        optional_keys=t1.coordinate.output_schema.optional_keys
        | t2.coordinate.output_schema.optional_keys,
    )
    coord = LatticeCoordinate(
        input_schema=in_schema,
        output_schema=out_schema,
        authority=AuthorityLevel(max(t1.coordinate.authority, t2.coordinate.authority)),
        effect=t1.coordinate.effect.union(t2.coordinate.effect),
        epistemic_min=EpistemicTier(
            max(t1.coordinate.epistemic_min, t2.coordinate.epistemic_min)
        ),
        budget=budget,
    )

    def par_kernel(state: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
        s1, o1 = t1.execute_pure(state)
        if s1 != "ALLOW":
            return s1, o1
        s2, o2 = t2.execute_pure(state)
        if s2 != "ALLOW":
            return s2, o2
        merged = dict(state)
        merged.update(o1)
        merged.update(o2)
        return "ALLOW", merged

    return CommandCodeAtom(
        name=name or f"par({t1.name},{t2.name})",
        version="1.0.0",
        aspect=t1.aspect if t1.aspect == t2.aspect else "multi-aspect",
        coordinate=coord,
        kernel=par_kernel,
        precondition=lambda s: t1.precondition(s) and t2.precondition(s),
        postcondition=lambda o: t1.postcondition(o) and t2.postcondition(o),
        provenance=(t1.cid, t2.cid),
        metadata=(("op", "par"),),
    )


def compose_branch(
    guard: PredicateFn,
    t_true: CommandCodeAtom,
    t_false: CommandCodeAtom,
    name: Optional[str] = None,
) -> CommandCodeAtom:
    """Deterministic guarded branch (t_true (+)g t_false)."""
    budget_chosen = (
        t_true.coordinate.budget
        if t_true.coordinate.budget.max_usd_micros
        >= t_false.coordinate.budget.max_usd_micros
        else t_false.coordinate.budget
    )
    in_schema = TypeSchema(
        name=f"branch_in({t_true.name},{t_false.name})",
        required_keys=t_true.coordinate.input_schema.required_keys
        | t_false.coordinate.input_schema.required_keys,
    )
    out_schema = TypeSchema(
        name=f"branch_out({t_true.name},{t_false.name})",
        required_keys=t_true.coordinate.output_schema.required_keys
        & t_false.coordinate.output_schema.required_keys,
    )
    coord = LatticeCoordinate(
        input_schema=in_schema,
        output_schema=out_schema,
        authority=AuthorityLevel(
            max(t_true.coordinate.authority, t_false.coordinate.authority)
        ),
        effect=t_true.coordinate.effect.union(t_false.coordinate.effect),
        epistemic_min=EpistemicTier(
            max(t_true.coordinate.epistemic_min, t_false.coordinate.epistemic_min)
        ),
        budget=budget_chosen,
    )

    def branch_kernel(state: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
        return (
            t_true.execute_pure(state) if guard(state) else t_false.execute_pure(state)
        )

    return CommandCodeAtom(
        name=name or f"branch({t_true.name},{t_false.name})",
        version="1.0.0",
        aspect=t_true.aspect if t_true.aspect == t_false.aspect else "multi-aspect",
        coordinate=coord,
        kernel=branch_kernel,
        provenance=(t_true.cid, t_false.cid),
        metadata=(("op", "branch"),),
    )


def compose_fallback(
    fast: CommandCodeAtom,
    deep: CommandCodeAtom,
    name: Optional[str] = None,
) -> CommandCodeAtom:
    """Decompression fallback (fast |> deep): escalates to deep reasoning only on typed ABSTAIN/BLIND."""
    budget, err = fast.coordinate.budget.combine_seq(deep.coordinate.budget)
    if err or budget is None:
        raise CompositionError(err)
    coord = LatticeCoordinate(
        input_schema=fast.coordinate.input_schema,
        output_schema=TypeSchema(
            name=f"fallback_out({fast.name},{deep.name})",
            required_keys=fast.coordinate.output_schema.required_keys
            & deep.coordinate.output_schema.required_keys,
        ),
        authority=AuthorityLevel(
            max(fast.coordinate.authority, deep.coordinate.authority)
        ),
        effect=fast.coordinate.effect.union(deep.coordinate.effect),
        epistemic_min=EpistemicTier(
            max(fast.coordinate.epistemic_min, deep.coordinate.epistemic_min)
        ),
        budget=budget,
    )

    def fb_kernel(state: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
        status, out = fast.execute_pure(state)
        if status == "ALLOW":
            out = dict(out)
            out["_execution_path"] = "compressed_fast"
            return "ALLOW", out
        if status in ("ABSTAIN", "BLIND"):
            s2, o2 = deep.execute_pure(state)
            if s2 == "ALLOW":
                o2 = dict(o2)
                o2["_execution_path"] = "decompressed_fallback"
            return s2, o2
        return status, out

    return CommandCodeAtom(
        name=name or f"fallback({fast.name},{deep.name})",
        version="1.0.0",
        aspect=fast.aspect if fast.aspect == deep.aspect else "multi-aspect",
        coordinate=coord,
        kernel=fb_kernel,
        provenance=(fast.cid, deep.cid),
        metadata=(("op", "fallback"),),
    )


def compose_fixed_point(
    body: CommandCodeAtom,
    verifier: PredicateFn,
    max_k: int = 5,
    name: Optional[str] = None,
) -> CommandCodeAtom:
    """Bounded fixed-point (mu_k): hard step ceiling preventing infinite loops."""
    if max_k < 1:
        raise CompositionError("max_k must be >= 1")
    budget = BudgetEnvelope(
        billing_class=body.coordinate.budget.billing_class,
        max_usd_micros=body.coordinate.budget.max_usd_micros * max_k,
        max_tokens=body.coordinate.budget.max_tokens * max_k,
        max_wall_ms=body.coordinate.budget.max_wall_ms * max_k,
    )
    coord = LatticeCoordinate(
        input_schema=body.coordinate.input_schema,
        output_schema=body.coordinate.output_schema,
        authority=body.coordinate.authority,
        effect=body.coordinate.effect,
        epistemic_min=body.coordinate.epistemic_min,
        budget=budget,
    )

    def fp_kernel(state: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
        cur = dict(state)
        for step in range(1, max_k + 1):
            if verifier(cur):
                cur["_iterations"] = step - 1
                return "ALLOW", cur
            status, nxt = body.execute_pure(cur)
            if status != "ALLOW":
                return status, nxt
            cur = nxt
            if verifier(cur):
                cur["_iterations"] = step
                return "ALLOW", cur
        return "BLIND", {"code": "ERR_FIXED_POINT_BUDGET_EXHAUSTED", "max_k": max_k}

    return CommandCodeAtom(
        name=name or f"mu_{max_k}({body.name})",
        version="1.0.0",
        aspect=body.aspect,
        coordinate=coord,
        kernel=fp_kernel,
        provenance=(body.cid,),
        metadata=(("op", "fixed_point"), ("max_k", max_k)),
    )


def refines(candidate: CommandCodeAtom, base: CommandCodeAtom) -> Tuple[bool, str]:
    """Behavioral/economic/authority refinement check (candidate <= base) for safe hot-swap."""
    if not candidate.coordinate.input_schema.subsumes(base.coordinate.input_schema):
        return False, "ERR_REFINEMENT_INPUT_NARROWED"
    if not base.coordinate.output_schema.subsumes(candidate.coordinate.output_schema):
        return False, "ERR_REFINEMENT_OUTPUT_WEAKENED"
    if candidate.coordinate.authority > base.coordinate.authority:
        return False, "ERR_REFINEMENT_AUTHORITY_INCREASED"
    if not candidate.coordinate.effect.write_set.issubset(
        base.coordinate.effect.write_set
    ):
        return False, "ERR_REFINEMENT_WRITE_SCOPE_EXPANDED"
    if (
        candidate.coordinate.budget.max_usd_micros
        > base.coordinate.budget.max_usd_micros
    ):
        return False, "ERR_REFINEMENT_BUDGET_INCREASED"
    return True, "OK"
