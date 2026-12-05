"""Functorial Aspect Projections over ONE Invariant Estate Core.

Demonstrates seamless transformation across:
  1. ThoughtMerchandisingAspect (Command Code .mtp packaging & empirical valuation)
  2. ControlSystemsAspect (0-shot Control Barrier Functions & dual-hysteresis switching)
  3. NonLinearDynamicsAspect (Coupled nonlinear maps, Lyapunov stability & reversible lab experiments)
Zero core rewrites required.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Mapping, Sequence, Tuple

from .actor import Estate
from .lattice import (
    AuthorityLevel,
    BillingClass,
    BudgetEnvelope,
    EffectFootprint,
    EpistemicTier,
    LatticeCoordinate,
    TypeSchema,
    Zone,
    content_digest,
)
from .morphism import CommandCodeAtom


# ---------------------------------------------------------------------------
# ASPECT 1: THOUGHT MERCHANDISING (.mtp Packaging & Empirical Valuation)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RunObservation:
    cid: str
    arm: str  # "treatment" | "control"
    yield_settled: int  # 0 or 1
    claimed_green: bool
    tokens: int
    turns: int
    cost_usd: float
    value_usd: float


class ThoughtMerchandisingAspect:
    """Projects Command Codes + holdout telemetry into portable .mtp Thought Packages."""

    @staticmethod
    def build_mtp_package(
        atoms: Sequence[CommandCodeAtom],
        package_name: str,
        version: str,
        capability_interfaces: Sequence[str],
        compatibility_card: Mapping[str, float],
    ) -> Dict[str, Any]:
        manifest = {
            "format": "meridian.thought.package.v1",
            "package_name": package_name,
            "version": version,
            "provider_agnostic": True,
            "zone": Zone.ZONE_B_CLOUD.value,
            "capability_interfaces": sorted(set(capability_interfaces)),
            "atoms": [a.to_manifest() for a in atoms],
            "model_compatibility_card": dict(compatibility_card),
        }
        manifest["package_digest"] = content_digest(manifest)
        return manifest

    @staticmethod
    def evaluate_metrics(
        observations: Sequence[RunObservation],
        distill_cost_usd: float = 0.0,
        maint_cost_usd: float = 0.0,
        turn_penalty_tokens: float = 500.0,
    ) -> Dict[str, float]:
        treat = [o for o in observations if o.arm == "treatment"]
        ctrl = [o for o in observations if o.arm == "control"]
        if not treat:
            return {
                "compression_fidelity": 0.0,
                "false_green_rate": 0.0,
                "avoided_reasoning": 0.0,
                "net_economic_value_usd": 0.0,
                "cumulative_intelligence": 0.0,
            }

        fgr = sum(1 for o in treat if o.claimed_green and o.yield_settled == 0) / len(
            treat
        )
        yield_rate = sum(o.yield_settled for o in treat) / len(treat)

        ctrl_settled = [o for o in ctrl if o.yield_settled == 1]
        treat_settled = [o for o in treat if o.yield_settled == 1]

        def effort(o: RunObservation) -> float:
            return o.tokens + turn_penalty_tokens * o.turns

        avg_ctrl_effort = (
            sum(effort(o) for o in ctrl_settled) / len(ctrl_settled)
            if ctrl_settled
            else 0.0
        )
        avg_treat_effort = (
            sum(effort(o) for o in treat_settled) / len(treat_settled)
            if treat_settled
            else 0.0
        )
        avoided_reasoning = avg_ctrl_effort - avg_treat_effort

        avg_ctrl_cost = (
            sum(o.cost_usd for o in ctrl_settled) / len(ctrl_settled)
            if ctrl_settled
            else 0.0
        )
        avg_treat_cost = (
            sum(o.cost_usd for o in treat_settled) / len(treat_settled)
            if treat_settled
            else 1e-9
        )

        v_net = (
            sum((o.value_usd - o.cost_usd) for o in treat_settled)
            - sum(o.cost_usd for o in treat if o.yield_settled == 0)
            - distill_cost_usd
            - maint_cost_usd
        )
        ci = (
            0.0
            if fgr > 0
            else yield_rate
            * math.log(1.0 + (avg_ctrl_cost / max(avg_treat_cost, 1e-9)))
        )

        return {
            "compression_fidelity": round(yield_rate, 4),
            "false_green_rate": round(fgr, 4),
            "avoided_reasoning": round(avoided_reasoning, 2),
            "net_economic_value_usd": round(v_net, 4),
            "cumulative_intelligence": round(ci, 4),
        }


# ---------------------------------------------------------------------------
# ASPECT 2: CONTROL SYSTEMS (0-Shot Control Barrier Functions & Hysteresis)
# ---------------------------------------------------------------------------


class ControlSystemsAspect:
    """Projects Estate Actors as a forward-invariant dynamical plant with CBFs and hysteresis."""

    @staticmethod
    def cbf_safe_morphism(
        name: str,
        barrier_h: Callable[[Mapping[str, Any]], float],
        dynamics: Callable[[Mapping[str, Any]], Dict[str, Any]],
        required_keys: Sequence[str],
        write_paths: Sequence[str],
        alpha: float = 0.25,
    ) -> CommandCodeAtom:
        """Wraps any state update in a discrete-time Control Barrier Function:
        h(x_{k+1}) >= (1 - alpha) * h(x_k) and h(x_{k+1}) >= 0.
        Unsafe trajectories are pruned 0-shot BEFORE actuation.
        """
        schema = TypeSchema(name=f"cbf_{name}", required_keys=frozenset(required_keys))
        coord = LatticeCoordinate(
            input_schema=schema,
            output_schema=schema,
            authority=AuthorityLevel.L2_SCOPED_MUTATION,
            effect=EffectFootprint(
                read_set=frozenset(write_paths),
                write_set=frozenset(write_paths),
                zone=Zone.ZONE_B_CLOUD,
                reversible=True,
            ),
            epistemic_min=EpistemicTier.LOCAL_TEST,
            budget=BudgetEnvelope(BillingClass.FREE_ALLOWANCE, 0, 0, 100),
        )

        def kernel(state: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
            h_now = barrier_h(state)
            nxt = dynamics(state)
            h_next = barrier_h(nxt)
            min_allowed = max(0.0, (1.0 - alpha) * h_now)
            if h_next < min_allowed:
                return "REFUSE", {
                    "code": "ERR_CBF_BARRIER_VIOLATION",
                    "h_now": round(h_now, 6),
                    "h_next": round(h_next, 6),
                    "min_allowed": round(min_allowed, 6),
                }
            return "ALLOW", nxt

        return CommandCodeAtom(
            name=name,
            version="1.0.0",
            aspect="control-systems",
            coordinate=coord,
            kernel=kernel,
            metadata=(("barrier_alpha", alpha),),
        )

    @staticmethod
    def hysteresis_switch_morphism(
        deadband_micros: int = 50_000,
        min_dwell_ticks: int = 3,
    ) -> CommandCodeAtom:
        """Dual-hysteresis priority switcher preventing lane chattering."""
        req = frozenset(
            {
                "active_lane",
                "active_score_micros",
                "candidate_lane",
                "candidate_score_micros",
                "dwell_ticks",
            }
        )
        schema = TypeSchema("hysteresis_state", required_keys=req)
        coord = LatticeCoordinate(
            input_schema=schema,
            output_schema=schema,
            authority=AuthorityLevel.L1_BOUNDED_LANE,
            effect=EffectFootprint(
                read_set=frozenset({"cloud://control/lane_selector"}),
                write_set=frozenset({"cloud://control/lane_selector"}),
                zone=Zone.ZONE_B_CLOUD,
                reversible=True,
            ),
            epistemic_min=EpistemicTier.LOCAL_TEST,
            budget=BudgetEnvelope(BillingClass.FREE_ALLOWANCE, 0, 0, 50),
        )

        def kernel(s: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
            nxt = dict(s)
            gain = int(s["candidate_score_micros"]) - int(s["active_score_micros"])
            if (
                s["candidate_lane"] != s["active_lane"]
                and s["dwell_ticks"] >= min_dwell_ticks
                and gain >= deadband_micros
            ):
                nxt["active_lane"] = s["candidate_lane"]
                nxt["active_score_micros"] = s["candidate_score_micros"]
                nxt["dwell_ticks"] = 0
                nxt["switched"] = True
            else:
                nxt["dwell_ticks"] = int(s["dwell_ticks"]) + 1
                nxt["switched"] = False
            return "ALLOW", nxt

        return CommandCodeAtom(
            name="control.hysteresis_switch",
            version="1.0.0",
            aspect="control-systems",
            coordinate=coord,
            kernel=kernel,
            metadata=(
                ("deadband_micros", deadband_micros),
                ("min_dwell_ticks", min_dwell_ticks),
            ),
        )


# ---------------------------------------------------------------------------
# ASPECT 3: NON-LINEAR DYNAMICS & REVERSIBLE EXPERIMENTATION LAB
# ---------------------------------------------------------------------------


class NonLinearDynamicsAspect:
    """Projects an isolated shadow fold of the Estate into a nonlinear dynamics lab.
    Studies attractors, bifurcations, and Lyapunov stability of feedback systems
    (e.g., retry-pressure / queue-load dynamics) and rolls back cleanly with 0 prod mutation.
    """

    @staticmethod
    def logistic_feedback_morphism(r: float) -> CommandCodeAtom:
        """Coupled discrete logistic map x_{n+1} = r * x_n * (1 - x_n) modeling load/retry feedback."""
        req = frozenset({"x", "step"})
        schema = TypeSchema("nonlinear_1d_state", required_keys=req)
        coord = LatticeCoordinate(
            input_schema=schema,
            output_schema=schema,
            authority=AuthorityLevel.L1_BOUNDED_LANE,
            effect=EffectFootprint(
                read_set=frozenset({"cloud://lab/nonlinear/state"}),
                write_set=frozenset({"cloud://lab/nonlinear/state"}),
                zone=Zone.ZONE_B_CLOUD,
                reversible=True,
            ),
            epistemic_min=EpistemicTier.LOCAL_TEST,
            budget=BudgetEnvelope(BillingClass.FREE_ALLOWANCE, 0, 0, 50),
        )

        def kernel(s: Mapping[str, Any]) -> Tuple[str, Dict[str, Any]]:
            x = float(s["x"])
            if not (0.0 <= x <= 1.0):
                return "REFUSE", {"code": "ERR_OUT_OF_PHASE_DOMAIN", "x": x}
            x_next = r * x * (1.0 - x)
            return "ALLOW", {"x": x_next, "step": int(s["step"]) + 1, "r": r}

        return CommandCodeAtom(
            name=f"nld.logistic_map_r_{r:.2f}",
            version="1.0.0",
            aspect="nonlinear-dynamics",
            coordinate=coord,
            kernel=kernel,
            metadata=(("r", r),),
        )

    @staticmethod
    def run_reversible_bifurcation_experiment(
        estate: Estate,
        actor_id: str,
        r_values: Sequence[float],
        x0: float = 0.37,
        steps: int = 80,
        discard: int = 30,
    ) -> Dict[str, Any]:
        """Runs a full nonlinear dynamics sweep on a forked shadow Estate, verifies zero
        mutation to the parent Estate hash, and classifies each regime (FIXED/PERIODIC/CHAOTIC).
        """
        parent_hash_before = estate.estate_hash
        shadow = estate.fork_shadow()
        shadow.switch_aspect("nonlinear-dynamics")

        results = []
        for r in r_values:
            shadow.actors[actor_id].state = {"x": x0, "step": 0}
            shadow.actors[actor_id].epoch = 0
            atom = NonLinearDynamicsAspect.logistic_feedback_morphism(r)
            lyap_sum = 0.0
            tail: List[float] = []
            for t in range(steps):
                rcpt = shadow.morph_actor(actor_id, atom)
                if rcpt.status != "ALLOW":
                    break
                x = float(shadow.actors[actor_id].state["x"])
                deriv = abs(r * (1.0 - 2.0 * x))
                lyap_sum += math.log(max(deriv, 1e-12))
                if t >= discard:
                    tail.append(round(x, 4))
            lyap = lyap_sum / max(steps, 1)
            unique_attractor = len(set(tail))
            if lyap > 0.05:
                regime = "CHAOTIC"
            elif unique_attractor <= 1:
                regime = "FIXED_POINT"
            else:
                regime = f"PERIODIC_{min(unique_attractor, 16)}"
            results.append(
                {
                    "r": r,
                    "lyapunov_exponent": round(lyap, 4),
                    "regime": regime,
                    "attractor_sample": sorted(set(tail))[:4],
                }
            )

        parent_hash_after = estate.estate_hash
        return {
            "experiment": "logistic_bifurcation_sweep",
            "parent_estate_unchanged": parent_hash_before == parent_hash_after,
            "parent_hash": parent_hash_before[:12],
            "regimes": results,
        }
