import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = REPO_ROOT / "platform/estate/topology/topology_enforcer.py"
REGISTRY_PATH = REPO_ROOT / "platform/estate/topology/geometry_registry.json"

spec = importlib.util.spec_from_file_location("topology_enforcer_v2", MODULE_PATH)
te = importlib.util.module_from_spec(spec)
sys.modules["topology_enforcer_v2"] = te
spec.loader.exec_module(te)


class TestGeometryTopologyChronos(unittest.TestCase):
    def test_registry_has_all_rings_planes_and_chronos_concept_badge(self):
        reg = json.loads(REGISTRY_PATH.read_text())
        self.assertEqual(
            set(reg["geburah_rings"].keys()), {"Ring_0", "Ring_1", "Ring_2", "Ring_3"}
        )
        self.assertIn(
            "DEVELOPMENT_STAGE_CONCEPT", reg["geburah_rings"]["Ring_2"]["chronos_badge"]
        )
        self.assertIn(
            "http://127.0.0.1:8799/",
            reg["zone_a_quarantine"]["forbidden_endpoints_and_paths"],
        )

    def test_denning_ring_isolation(self):
        self.assertTrue(te.check_denning_flow(3, 3))
        with self.assertRaisesRegex(te.TopologyViolation, "FC_RING3_TAINT_LEAK"):
            te.check_denning_flow(3, 2)
        with self.assertRaisesRegex(
            te.TopologyViolation, "FC_RING0_MUTATION_FORBIDDEN"
        ):
            te.check_denning_flow(0, 1)

    def test_zone_b_rejects_local_loopback_and_micro_drift(self):
        self.assertTrue(
            te.check_zone_b_binding("https://genesis-founder-surface.pages.dev")
        )
        with self.assertRaisesRegex(
            te.TopologyViolation, "FC_ZONE_A_DARWIN_REGRESSION"
        ):
            te.check_zone_b_binding("http://127.0.0.1:8799/")
        with self.assertRaisesRegex(
            te.TopologyViolation, "FC_ZONE_A_DARWIN_REGRESSION"
        ):
            te.check_zone_b_binding("VM.Standard.E2.1.Micro")

    def test_chronos_obligation_escrow_attenuation_and_moratorium(self):
        ledger = te.EscrowLedger(ceiling_minor=2000)
        cap_h = te.CapabilitySet(
            frozenset({"git.push", "d1.read"}), frozenset({"submit/**"}), 2000
        )
        cap_m = te.CapabilitySet(
            frozenset({"git.push"}), frozenset({"submit/**"}), 1000
        )
        cap_e = te.CapabilitySet(frozenset({"git.push"}), frozenset({"submit/**"}), 500)

        with self.assertRaisesRegex(te.TopologyViolation, "ERR_YIELD_FIRST_MORATORIUM"):
            te.compile_chronos_obligation(
                job_id="chronos-census-1",
                parent_commitment_id="H-001",
                predicate_spec="estate_gate == GREEN",
                expected_outcomes_regex=r"PASS:\s+1",
                main_is_green=False,
                is_main_remediation=False,
                ledger=ledger,
                child_id="child-1",
                amount_minor=500,
                nonce="n-1",
                expected_epoch=1,
                cap_h=cap_h,
                cap_m=cap_m,
                cap_e=cap_e,
            )

        env = te.compile_chronos_obligation(
            job_id="chronos-heal-main",
            parent_commitment_id="H-001",
            predicate_spec="estate_gate == GREEN",
            expected_outcomes_regex=r"PASS:\s+1",
            main_is_green=False,
            is_main_remediation=True,
            ledger=ledger,
            child_id="child-1",
            amount_minor=500,
            nonce="n-1",
            expected_epoch=1,
            cap_h=cap_h,
            cap_m=cap_m,
            cap_e=cap_e,
        )
        self.assertEqual(env["operational_yield"], 0)
        self.assertEqual(env["ambient_secrets"], [])

    def test_constitutional_seal_and_genesis_outbox_schema(self):
        res = te.triage_effect(
            effect_class="P",
            touches_constitutional_power=True,
            has_idempotency_key=True,
            has_saga_compensator=False,
            explicitly_authorized_in_h=True,
            issue_ref="chidionyema/idp#8834",
            change_summary="Update guarded-paths rule",
            proof_sha="abc1234",
        )
        self.assertEqual(res["action"], "ESCALATE_FOUNDER_SEAL")
        self.assertEqual(res["verifier"], "platform/lifeboat/src/seal.js")
        rec = res["outbox_record"]
        self.assertEqual(rec["v"], 1)
        self.assertEqual(rec["class"], "DECISION")
        self.assertEqual(len(rec["id"]), 16)
        self.assertEqual(
            te.reconcile_before_retry("COMMITTED"), "SETTLED_IDEMPOTENT_NOOP"
        )

    def test_outbox_linter_blocks_loopback_and_secrets(self):
        with self.assertRaisesRegex(te.TopologyViolation, "ERR_OUTBOX_LOOPBACK"):
            te.make_vetted_outbox_record(
                "Open http://127.0.0.1:8799/ to approve", cls="DECISION"
            )
        with self.assertRaisesRegex(te.TopologyViolation, "ERR_OUTBOX_SECRET_LEAK"):
            te.make_vetted_outbox_record(
                "token=sk-abcdefghijklmnopqrstuvwxyz", cls="ALERT"
            )

    def test_cif_hmac_and_sqlite_savepoint_groupoid(self):
        key = b"test-isolated-receipt-key"
        sig = te.sign_cif_receipt(
            key, "8834", 0, "./bin/estate-gate", 0, "ALL GATES PASS"
        )
        self.assertTrue(
            te.verify_cif_receipt(
                key, "8834", 0, "./bin/estate-gate", 0, "ALL GATES PASS", sig
            )
        )
        self.assertFalse(
            te.verify_cif_receipt(
                key, "8834", 0, "./bin/estate-gate", 0, "TAMPERED", sig
            )
        )

        conn = sqlite3.connect(":memory:")
        conn.execute(
            "CREATE TABLE kernel_fence_state (id INTEGER PRIMARY KEY, authoritative_token INTEGER)"
        )
        conn.execute(
            "INSERT INTO kernel_fence_state(id, authoritative_token) VALUES(1, 10)"
        )
        conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)")

        ok, tok = te.verify_groupoid_invertibility(
            conn,
            "INSERT INTO items(id, val) VALUES(1, 'a')",
            "DELETE FROM items WHERE id = 1",
            "SELECT id, val FROM items ORDER BY id",
        )
        self.assertTrue(ok)
        self.assertEqual(tok, 10)
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM items").fetchone()[0], 1)

        bad_ok, bumped_tok = te.verify_groupoid_invertibility(
            conn,
            "INSERT INTO items(id, val) VALUES(2, 'b')",
            "SELECT 1",
            "SELECT id, val FROM items ORDER BY id",
        )
        self.assertFalse(bad_ok)
        self.assertEqual(bumped_tok, 11)
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM items").fetchone()[0], 1)

    def test_sovereign_role_router_failover_and_ring3_survival(self):
        router = te.SovereignRoleRouter(
            {"concierge": ["deepseek-v3", "glm-5.3"]}, ring=3
        )
        self.assertEqual(router.select_provider("concierge"), "deepseek-v3")
        router.record_outcome("deepseek-v3", 429)
        self.assertEqual(router.select_provider("concierge"), "glm-5.3")
        router.record_outcome("glm-5.3", 503)
        self.assertEqual(
            router.select_provider("concierge"), "DETERMINISTIC_ZERO_LLM_SURVIVAL_MODE"
        )


if __name__ == "__main__":
    unittest.main()
