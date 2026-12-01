import importlib.util
import json
from pathlib import Path
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = REPO_ROOT / "platform/estate/governance/deterministic_decision_gate.py"
TOMBSTONE_PATH = REPO_ROOT / "platform/estate/governance/tombstone_registry.json"

spec = importlib.util.spec_from_file_location("det_gate_mod_clean", MODULE_PATH)
dg = importlib.util.module_from_spec(spec)
sys.modules["det_gate_mod_clean"] = dg
spec.loader.exec_module(dg)


class TestDeterministicDecisionAndMemoryQuarantine(unittest.TestCase):
    def test_01_tombstone_registry_covers_zone_a_and_gmail_scrape(self):
        data = json.loads(TOMBSTONE_PATH.read_text())
        patterns = {entry["pattern"] for entry in data["entries"]}
        self.assertIn("127.0.0.1:8799", patterns)
        self.assertIn("gmail_inbox_scraping", patterns)

    def test_02_falsifier_rejects_loopback_tombstone(self):
        with self.assertRaisesRegex(
            dg.ProtocolViolation, "FC_TOMBSTONED_ASSET_REFERENCE"
        ):
            dg.enforce_no_tombstoned_references(
                "Route model calls through 127.0.0.1:4200"
            )

    def test_03_falsifier_rejects_class_b_hip_shooting(self):
        with self.assertRaisesRegex(
            dg.ProtocolViolation, "FC_CLASS_B_INFRA_HIP_SHOOTING"
        ):
            dg.route_infrastructure_decision(
                actor_class="CLASS_B_ADVISORY",
                decision_type="PROPOSE_NEW_HOSTING_OR_VENDOR",
                deterministically_resolvable_by_beast=False,
                has_live_beast_receipt=False,
            )

    def test_04_deterministic_decision_without_receipt_routes_to_beast(self):
        res = dg.route_infrastructure_decision(
            actor_class="CLASS_B_ADVISORY",
            decision_type="PLACEMENT_CAPACITY_CHECK",
            deterministically_resolvable_by_beast=True,
            has_live_beast_receipt=False,
        )
        self.assertEqual(res["status"], "UNKNOWN_ROUTE_TO_BEAST")
        self.assertEqual(res["executor"], "BEAST")
        self.assertEqual(res["entrypoint"], "platform/estate/bin/beast-dispatch")

    def test_05_deterministic_decision_with_live_beast_receipt_resolves(self):
        res = dg.route_infrastructure_decision(
            actor_class="CLASS_B_ADVISORY",
            decision_type="PLACEMENT_CAPACITY_CHECK",
            deterministically_resolvable_by_beast=True,
            has_live_beast_receipt=True,
            beast_receipt_ref="INTENT-20261130-150749-1c17851c",
            grounding_source="BEAST_RECEIPT",
        )
        self.assertEqual(res["status"], "RESOLVED_BY_BEAST")
        self.assertEqual(res["receipt_ref"], "INTENT-20261130-150749-1c17851c")

    def test_06_unresolvable_decision_escalates_to_otto_msg_3327(self):
        res = dg.route_infrastructure_decision(
            actor_class="CLASS_A_ORCHESTRATOR",
            decision_type="HOST_PROVISION_APPROVAL",
            deterministically_resolvable_by_beast=False,
            has_live_beast_receipt=True,
            instruction_id="I-MUMCHIMP-HOST-01",
            decision_summary="Approve neutral Linux host target for deploy/ship_shop.sh",
            proof_sha="821d69cc8d",
        )
        self.assertEqual(res["status"], "ESCALATED_TO_OTTO")
        self.assertEqual(res["telegram_target"], "msg:3327")
        self.assertEqual(res["seal_verifier"], "platform/lifeboat/src/seal.js")
        self.assertEqual(res["outbox_record"]["class"], "DECISION")
        self.assertEqual(len(res["outbox_record"]["id"]), 16)

    def test_07_falsifier_blocks_stale_historical_memory_access(self):
        for forbidden in (
            "LONG_TERM_MEMORY_NARRATIVE",
            "SHORT_TERM_MEMORY_NARRATIVE",
            "ZONE_A_ESTATE_DB",
            "GMAIL_INBOX_SCRAPE",
        ):
            with self.assertRaisesRegex(
                dg.ProtocolViolation, "FC_STALE_MEMORY_ACCESS_DENIED"
            ):
                dg.enforce_live_memory_boundary(forbidden, "archive_ref")

    def test_08_falsifier_blocks_gmail_scrape_grounding(self):
        with self.assertRaisesRegex(
            dg.ProtocolViolation, "FC_DEPRECATED_GMAIL_SCRAPE_GROUNDING"
        ):
            dg.enforce_zone_b_grounding("GMAIL_INBOX_SCRAPE")

    def test_09_falsifier_blocks_bypassed_pre_response_protocol(self):
        with self.assertRaisesRegex(
            dg.ProtocolViolation, "FC_PRE_RESPONSE_GATE_BYPASSED"
        ):
            dg.verify_pre_response_protocol(
                prompt_text="deploy mumchimp",
                protocol_checked=False,
                input_records=[
                    {
                        "input_class": "CANONICAL_GOVERNANCE_RULES",
                        "source_ref": "laws.yaml",
                    }
                ],
                grounding_source="BEAST_RECEIPT",
                decision_result={
                    "status": "UNKNOWN_ROUTE_TO_BEAST",
                    "executor": "BEAST",
                },
            )

    def test_10_pre_response_protocol_passes_with_canonical_live_inputs(self):
        decision = dg.route_infrastructure_decision(
            actor_class="CLASS_B_ADVISORY",
            decision_type="PLACEMENT_CAPACITY_CHECK",
            deterministically_resolvable_by_beast=True,
            has_live_beast_receipt=True,
            beast_receipt_ref="INTENT-20261130-150749-1c17851c",
            grounding_source="BEAST_RECEIPT",
        )
        receipt = dg.verify_pre_response_protocol(
            prompt_text="check mumchimp placement",
            protocol_checked=True,
            input_records=[
                {
                    "input_class": "CANONICAL_GOVERNANCE_RULES",
                    "source_ref": "platform/estate/governance/laws.yaml",
                },
                {
                    "input_class": "VERIFIED_RUNTIME_TELEMETRY",
                    "source_ref": "INTENT-20261130-150749-1c17851c",
                },
                {
                    "input_class": "ACTIVE_BOUNDED_INSTRUCTION",
                    "source_ref": "I-MUMCHIMP-HOST-01",
                },
            ],
            grounding_source="BEAST_RECEIPT",
            decision_result=decision,
        )
        self.assertTrue(receipt.protocol_checked)
        self.assertEqual(receipt.route_target, "BEAST")
        self.assertEqual(receipt.grounding_source, "BEAST_RECEIPT")


if __name__ == "__main__":
    unittest.main()
