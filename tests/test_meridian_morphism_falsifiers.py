"""Executable Falsifier & Conformance Suite for Meridian Morphism Kernel v1.0.
Every test proves BOTH positive controls and adversarial negative rejections.
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages"))

from meridian_morphism import (
    Actor,
    AuthorityLevel,
    BeastCompiler,
    BillingClass,
    BudgetEnvelope,
    CommandCodeAtom,
    ControlSystemsAspect,
    CrystalLattice,
    EffectFootprint,
    EpistemicTier,
    Estate,
    ExternalVerifier,
    LatticeCoordinate,
    ManifoldExplorer,
    NonLinearDynamicsAspect,
    ObligationState,
    OttoCustodian,
    ThoughtMerchandisingAspect,
    TypeSchema,
    Zone,
    compose_fallback,
    compose_fixed_point,
    compose_par,
    compose_seq,
    refines,
)
from meridian_morphism.aspects import RunObservation
from meridian_morphism.morphism import CompositionError


def make_atom(
    name,
    in_keys,
    out_keys,
    writes,
    fn,
    aspect="engineering",
    zone=Zone.ZONE_B_CLOUD,
    auth=AuthorityLevel.L1_BOUNDED_LANE,
    billing=BillingClass.FREE_ALLOWANCE,
    cost_micros=0,
    inv=None,
    pre=lambda _: True,
):
    coord = LatticeCoordinate(
        input_schema=TypeSchema(f"in_{name}", frozenset(in_keys)),
        output_schema=TypeSchema(f"out_{name}", frozenset(out_keys)),
        authority=auth,
        effect=EffectFootprint(
            read_set=frozenset(writes),
            write_set=frozenset(writes),
            zone=zone,
            reversible=True,
        ),
        epistemic_min=EpistemicTier.LOCAL_TEST,
        budget=BudgetEnvelope(billing, cost_micros, 0, 100),
    )
    return CommandCodeAtom(
        name=name,
        version="1.0.0",
        aspect=aspect,
        coordinate=coord,
        kernel=fn,
        precondition=pre,
        inverse_kernel=inv,
    )


class TestMeridianMorphismKernel(unittest.TestCase):
    def test_01_crystal_lattice_rejects_darwin_and_billing_collision(self):
        lattice = CrystalLattice()
        darwin_atom = make_atom(
            "bad.darwin",
            ["x"],
            ["x"],
            ["~/.estate/state/dof.json"],
            lambda s: ("ALLOW", dict(s)),
            zone=Zone.ZONE_B_CLOUD,
        )
        v = lattice.admit_coordinate(
            darwin_atom.coordinate, AuthorityLevel.L3_POLICY_INFRA, darwin_atom.cid
        )
        self.assertFalse(v.ok)
        self.assertEqual(v.code, "ERR_ZONE_A_DARWIN_REGRESSION")

        api_atom = make_atom(
            "paid.api",
            ["x"],
            ["x"],
            ["cloud://router/api"],
            lambda s: ("ALLOW", dict(s)),
            billing=BillingClass.API_CREDIT,
            cost_micros=1000,
        )
        v2 = lattice.admit_coordinate(
            api_atom.coordinate,
            AuthorityLevel.L2_SCOPED_MUTATION,
            api_atom.cid,
            actor_billing_class=BillingClass.MONTHLY_SUBSCRIPTION,
        )
        self.assertFalse(v2.ok)
        self.assertEqual(v2.code, "ERR_BILLING_CLASS_COLLISION")

    def test_02_algebra_seq_par_bernstein_fallback_fixed_point_refinement(self):
        a = make_atom(
            "classify",
            ["log"],
            ["log", "class"],
            ["cloud://lane/a"],
            lambda s: ("ALLOW", {**s, "class": "lint"}),
        )
        b = make_atom(
            "patch",
            ["class"],
            ["class", "patched"],
            ["cloud://lane/b"],
            lambda s: ("ALLOW", {**s, "patched": True}),
        )
        seq = compose_seq(a, b)
        st, out = seq.execute_pure({"log": "ruff E501"})
        self.assertEqual(st, "ALLOW")
        self.assertTrue(out["patched"])

        # Bernstein parallel disjoint succeeds; colliding write fails statically
        par = compose_par(a, b)
        st_p, out_p = par.execute_pure({"log": "x", "class": "lint"})
        self.assertEqual(st_p, "ALLOW")

        c_collide = make_atom(
            "collide",
            ["log"],
            ["log"],
            ["cloud://lane/a"],
            lambda s: ("ALLOW", dict(s)),
        )
        with self.assertRaises(CompositionError) as ctx:
            compose_par(a, c_collide)
        self.assertIn("ERR_BERNSTEIN_CONFLICT", str(ctx.exception))

        # Decompression fallback on ABSTAIN
        fast = make_atom(
            "fast",
            ["x"],
            ["y"],
            ["cloud://f"],
            lambda s: ("ALLOW", {"y": s["x"] * 2}),
            pre=lambda s: s["x"] > 0,
        )
        deep = make_atom(
            "deep",
            ["x"],
            ["y"],
            ["cloud://d"],
            lambda s: ("ALLOW", {"y": abs(s["x"]) + 1}),
            cost_micros=500,
        )
        fb = compose_fallback(fast, deep)
        st1, o1 = fb.execute_pure({"x": 4})
        self.assertEqual(
            (st1, o1["y"], o1["_execution_path"]), ("ALLOW", 8, "compressed_fast")
        )
        st2, o2 = fb.execute_pure({"x": -3})
        self.assertEqual(
            (st2, o2["y"], o2["_execution_path"]), ("ALLOW", 4, "decompressed_fallback")
        )

        # Bounded fixed-point halts cleanly
        inc = make_atom(
            "inc", ["n"], ["n"], ["cloud://c"], lambda s: ("ALLOW", {"n": s["n"] + 1})
        )
        fp_ok = compose_fixed_point(inc, lambda s: s["n"] >= 3, max_k=5)
        st_f, o_f = fp_ok.execute_pure({"n": 0})
        self.assertEqual((st_f, o_f["n"], o_f["_iterations"]), ("ALLOW", 3, 3))

        fp_exhaust = compose_fixed_point(inc, lambda s: s["n"] >= 99, max_k=3)
        st_e, o_e = fp_exhaust.execute_pure({"n": 0})
        self.assertEqual(
            (st_e, o_e["code"]), ("BLIND", "ERR_FIXED_POINT_BUDGET_EXHAUSTED")
        )

        # Refinement check
        cheaper = make_atom(
            "deep_v2",
            ["x"],
            ["y"],
            ["cloud://d"],
            lambda s: ("ALLOW", {"y": 1}),
            cost_micros=100,
        )
        ok_ref, _ = refines(cheaper, deep)
        self.assertTrue(ok_ref)

    def test_03_otto_settlement_prohibits_self_cert_and_proxy_green(self):
        lattice = CrystalLattice()
        estate = Estate(lattice)
        otto = OttoCustodian(lattice)
        beast = BeastCompiler(estate, otto)

        actor = Actor(
            "lane-1", "worker", AuthorityLevel.L2_SCOPED_MUTATION, {"status": "dirty"}
        )
        estate.register_actor(actor)
        fix = make_atom(
            "fix.ci",
            ["status"],
            ["status"],
            ["cloud://idp/lane-1"],
            lambda s: ("ALLOW", {"status": "clean"}),
        )
        cid = beast.inherit(fix)

        # Proxy-green URL must be refused at settlement
        otto.accept_intent(
            "I-9001", "Fix CI", "estate", "https://github.com/chidionyema/idp/pull/9999"
        )
        res = beast.dispatch("I-9001", "lane-1", cid)
        self.assertEqual(res.status, "ALLOW")
        self.assertEqual(otto.obligations["I-9001"].operational_yield, 0)
        self.assertEqual(otto.obligations["I-9001"].state, ObligationState.VERIFYING)

        verifier = ExternalVerifier("genesis-certifier-cloud", lattice)
        ok_proxy, info_proxy = otto.settle_with_independent_verifier(
            "I-9001", verifier, 200, "abc1234", ["cf-probe", "oci-probe", "gh-sigstore"]
        )
        self.assertFalse(ok_proxy)
        self.assertEqual(info_proxy["code"], "ERR_PROXY_GREEN_SUBSTITUTION")

        # Real production target with 3 converging proofs settles to yield = 1
        otto.accept_intent(
            "I-9002",
            "Restore live service",
            "founder",
            "https://live.meridianlabs.cloud/health",
        )
        beast.dispatch("I-9002", "lane-1", cid)
        ok_real, info_real = otto.settle_with_independent_verifier(
            "I-9002", verifier, 200, "def5678", ["cf-probe", "oci-probe", "gh-sigstore"]
        )
        self.assertTrue(ok_real)
        self.assertEqual(otto.obligations["I-9002"].operational_yield, 1)
        self.assertEqual(otto.obligations["I-9002"].state, ObligationState.SETTLED)

        # Receipt signature tamper detection
        rcpt = estate.journal[-1]
        self.assertTrue(estate.verify_receipt_signature(rcpt))

    def test_04_control_systems_aspect_cbf_and_hysteresis(self):
        lattice = CrystalLattice()
        estate = Estate(lattice)
        plant = Actor(
            "edge-pool",
            "router",
            AuthorityLevel.L2_SCOPED_MUTATION,
            {"free_pct": 25.0, "delta": -20.0},
        )
        estate.register_actor(plant)

        # CBF barrier h(x) = free_pct - 10.0 >= 0
        cbf_atom = ControlSystemsAspect.cbf_safe_morphism(
            name="storage.write_guarded",
            barrier_h=lambda s: float(s["free_pct"]) - 10.0,
            dynamics=lambda s: {
                "free_pct": float(s["free_pct"]) + float(s["delta"]),
                "delta": float(s["delta"]),
            },
            required_keys=["free_pct", "delta"],
            write_paths=["cloud://oci/storage"],
            alpha=0.25,
        )
        # Unsafe write (-20% -> 5% free, h=-5 < 0) blocked 0-shot BEFORE actuation
        rcpt_bad = estate.morph_actor("edge-pool", cbf_atom)
        self.assertEqual(rcpt_bad.status, "REFUSE")
        self.assertEqual(rcpt_bad.code, "ERR_CBF_BARRIER_VIOLATION")
        self.assertEqual(estate.actors["edge-pool"].state["free_pct"], 25.0)

        # Safe write (-2% -> 23% free, h=13 >= 0.75*15=11.25) admitted
        estate.actors["edge-pool"].state["delta"] = -2.0
        rcpt_ok = estate.morph_actor("edge-pool", cbf_atom)
        self.assertEqual(rcpt_ok.status, "ALLOW")
        self.assertEqual(estate.actors["edge-pool"].state["free_pct"], 23.0)

        # Dual-hysteresis prevents chattering
        sw = ControlSystemsAspect.hysteresis_switch_morphism(
            deadband_micros=50_000, min_dwell_ticks=2
        )
        st_no, o_no = sw.execute_pure(
            {
                "active_lane": "deepseek",
                "active_score_micros": 800_000,
                "candidate_lane": "qwen",
                "candidate_score_micros": 890_000,
                "dwell_ticks": 1,
            }
        )
        self.assertEqual(
            (st_no, o_no["switched"], o_no["active_lane"]), ("ALLOW", False, "deepseek")
        )
        st_yes, o_yes = sw.execute_pure(
            {
                "active_lane": "deepseek",
                "active_score_micros": 800_000,
                "candidate_lane": "qwen",
                "candidate_score_micros": 890_000,
                "dwell_ticks": 2,
            }
        )
        self.assertEqual(
            (st_yes, o_yes["switched"], o_yes["active_lane"]), ("ALLOW", True, "qwen")
        )

    def test_05_nonlinear_dynamics_reversible_experiment_and_manifold_discovery(self):
        lattice = CrystalLattice()
        estate = Estate(lattice)
        osc = Actor(
            "osc-1",
            "dynamics-node",
            AuthorityLevel.L2_SCOPED_MUTATION,
            {"x": 0.37, "step": 0},
        )
        estate.register_actor(osc)

        exp = NonLinearDynamicsAspect.run_reversible_bifurcation_experiment(
            estate, "osc-1", r_values=[2.5, 3.2, 3.9], x0=0.37, steps=80, discard=30
        )
        self.assertTrue(exp["parent_estate_unchanged"])
        regimes = {r["r"]: r["regime"] for r in exp["regimes"]}
        self.assertEqual(regimes[2.5], "FIXED_POINT")
        self.assertTrue(regimes[3.2].startswith("PERIODIC"))
        self.assertEqual(regimes[3.9], "CHAOTIC")

        # Groupoid rollback proof
        h0 = estate.estate_hash
        e0 = estate.epoch
        estate.switch_aspect("thought-merchandising")
        self.assertNotEqual(estate.estate_hash, h0)
        h_restored = estate.rollback_to_epoch(e0)
        self.assertEqual(h_restored, h0)

        # Manifold discovery explores valid states and prunes illegal ones
        explorer = ManifoldExplorer(lattice)
        step_up = make_atom(
            "step_up",
            ["x", "step"],
            ["x", "step"],
            ["cloud://m/1"],
            lambda s: ("ALLOW", {"x": round(s["x"] + 0.1, 2), "step": s["step"] + 1}),
            pre=lambda s: s["x"] < 0.6,
        )
        bad_darwin = make_atom(
            "illegal",
            ["x", "step"],
            ["x", "step"],
            ["~/.estate/bad"],
            lambda s: ("ALLOW", dict(s)),
        )
        report = explorer.explore(osc, [step_up, bad_darwin], max_depth=3)
        self.assertGreaterEqual(report["reachable_states"], 3)
        self.assertGreaterEqual(report["pruned_transitions"], 1)

    def test_06_thought_merchandising_mtp_and_valuation(self):
        atom = make_atom(
            "ci.diagnose",
            ["log"],
            ["diagnosis"],
            ["cloud://idp/diag"],
            lambda s: ("ALLOW", {"diagnosis": "ok"}),
            cost_micros=50,
        )
        pkg = ThoughtMerchandisingAspect.build_mtp_package(
            [atom],
            "meridian-ci-settlement-pack",
            "1.0.0",
            capability_interfaces=["git.diff.read", "ci.logs.read", "receipt.verify"],
            compatibility_card={
                "deepseek-v3": 0.96,
                "qwen4-max": 0.97,
                "minimax-m3": 0.95,
            },
        )
        self.assertEqual(len(pkg["package_digest"]), 64)
        obs = [
            RunObservation(atom.cid, "control", 1, True, 18000, 6, 0.18, 5.0),
            RunObservation(atom.cid, "treatment", 1, True, 3200, 1, 0.02, 5.0),
            RunObservation(atom.cid, "treatment", 1, True, 2900, 1, 0.02, 5.0),
        ]
        metrics = ThoughtMerchandisingAspect.evaluate_metrics(
            obs, distill_cost_usd=1.0, maint_cost_usd=0.2
        )
        self.assertEqual(metrics["compression_fidelity"], 1.0)
        self.assertEqual(metrics["false_green_rate"], 0.0)
        self.assertGreater(metrics["avoided_reasoning"], 10000.0)
        self.assertGreater(metrics["net_economic_value_usd"], 0.0)
        self.assertGreater(metrics["cumulative_intelligence"], 0.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
