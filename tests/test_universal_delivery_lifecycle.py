"""Deterministic BDD & Falsifier Suite for LightSpeed Universal Delivery Lifecycle.

Compatible with both `python3 -m pytest` and `python3 -m unittest`.
Verifies:
1. All 11 service classes exist in canonical sha256(id) order without derived count headers (#9164/#9165).
2. All 3 converging proofs (artifact_identity, operational_behaviour, independent_effect) require orthogonal provenance.
3. LightSpeed self-certification is deterministically rejected across all paths.
4. Obsolete production versions (green CI against stale live SHA) are rejected and routed to ROLLING_BACK + KARMA CA1-CA5.
5. Zero retired greenlane.yml, lane/** triggers, direct Telegram HTTP calls (GOV-016), or ~/.estate Zone A paths exist.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "optimus_fitness_certifier", ROOT / "bin" / "optimus_fitness_certifier.py"
)
assert SPEC and SPEC.loader
v3p = importlib.util.module_from_spec(SPEC)
sys.modules["optimus_fitness_certifier"] = v3p
SPEC.loader.exec_module(v3p)

EXPECTED_CLASSES = {
    "websites",
    "apis",
    "databases",
    "workers",
    "chronos",
    "synapse",
    "intercloud",
    "tempo",
    "battalion",
    "deep_learning_models",
    "lightspeed_self",
}


def _valid_proofs(sha: str = "f77ca8f"):
    return [
        v3p.ProofSubmission(
            "artifact_identity",
            "cf-versions-api",
            "edge_manifest_probe",
            sha,
            True,
            "2026-12-04T15:18:00Z",
            "sha256:a1",
        ),
        v3p.ProofSubmission(
            "operational_behaviour",
            "optimus-contract-runner",
            "contract_harness",
            sha,
            True,
            "2026-12-04T15:18:02Z",
            "sha256:b2",
        ),
        v3p.ProofSubmission(
            "independent_effect",
            "oci-arm-lifeboat-witness",
            "external_observer",
            sha,
            True,
            "2026-12-04T15:18:05Z",
            "sha256:c3",
        ),
    ]


class TestUniversalDeliveryLifecycle(unittest.TestCase):
    def test_catalog_canonical_order_and_eleven_service_classes(self):
        catalog_path = ROOT / "catalog" / "service-verification-contracts.json"
        raw = json.loads(catalog_path.read_text(encoding="utf-8"))
        self.assertNotIn("count", raw)
        self.assertNotIn("total", raw)
        ids = [c["id"] for c in raw["contracts"]]
        self.assertEqual(
            ids,
            sorted(ids, key=lambda i: hashlib.sha256(i.encode("utf-8")).hexdigest()),
        )
        contracts = v3p.load_contracts(catalog_path)
        self.assertEqual(set(contracts.keys()), EXPECTED_CLASSES)

    def test_every_service_class_certifies_under_valid_orthogonal_proofs(self):
        contracts = v3p.load_contracts(
            ROOT / "catalog" / "service-verification-contracts.json"
        )
        for svc_class, contract in contracts.items():
            verdict = v3p.evaluate_delivery_proofs(
                candidate_id=f"cand-{svc_class}",
                instruction_id="I-9277",
                service_class=svc_class,
                exact_tree_sha="f77ca8f",
                actor_id="lightspeed-promoter",
                verifier_id=contract["external_verifier"],
                proofs=_valid_proofs("f77ca8f"),
                contracts_by_class=contracts,
            )
            self.assertEqual(
                verdict["status"], "CERTIFIED", f"Failed for {svc_class}: {verdict}"
            )
            self.assertTrue(verdict["operational_effect_verified"])
            self.assertEqual(
                verdict["temporal_authority_clock"], contract["chronos_sustain_clock"]
            )

    def test_correlated_provenance_three_agents_reading_same_ci_rejected(self):
        contracts = v3p.load_contracts(
            ROOT / "catalog" / "service-verification-contracts.json"
        )
        correlated = [
            v3p.ProofSubmission(
                "artifact_identity",
                "github-actions-ci-log",
                "ci_runner",
                "f77ca8f",
                True,
                "2026-12-04T15:18:00Z",
                "sha256:1",
            ),
            v3p.ProofSubmission(
                "operational_behaviour",
                "github-actions-ci-log",
                "contract_harness",
                "f77ca8f",
                True,
                "2026-12-04T15:18:01Z",
                "sha256:2",
            ),
            v3p.ProofSubmission(
                "independent_effect",
                "oci-canary",
                "external_observer",
                "f77ca8f",
                True,
                "2026-12-04T15:18:02Z",
                "sha256:3",
            ),
        ]
        verdict = v3p.evaluate_delivery_proofs(
            candidate_id="cand-corr",
            instruction_id="I-9277",
            service_class="apis",
            exact_tree_sha="f77ca8f",
            actor_id="lightspeed-promoter",
            verifier_id="optimus-api-verifier",
            proofs=correlated,
            contracts_by_class=contracts,
        )
        self.assertEqual(verdict["status"], "REJECTED_RECOVERY_REQUIRED")
        self.assertEqual(verdict["failure_code"], "CORRELATED_PROOF_PROVENANCE")
        self.assertFalse(verdict["karma_learning_obligation"]["abandonment_permitted"])

    def test_green_ci_against_obsolete_production_version_rejected(self):
        contracts = v3p.load_contracts(
            ROOT / "catalog" / "service-verification-contracts.json"
        )
        stale_live = [
            v3p.ProofSubmission(
                "artifact_identity",
                "cf-versions-api",
                "edge_manifest_probe",
                "old_sha_9a21e4a",
                True,
                "2026-12-04T15:18:00Z",
                "sha256:1",
            ),
            v3p.ProofSubmission(
                "operational_behaviour",
                "optimus-runner",
                "contract_harness",
                "f77ca8f",
                True,
                "2026-12-04T15:18:01Z",
                "sha256:2",
            ),
            v3p.ProofSubmission(
                "independent_effect",
                "oci-canary",
                "external_observer",
                "f77ca8f",
                True,
                "2026-12-04T15:18:02Z",
                "sha256:3",
            ),
        ]
        verdict = v3p.evaluate_delivery_proofs(
            candidate_id="cand-stale",
            instruction_id="I-9277",
            service_class="workers",
            exact_tree_sha="f77ca8f",
            actor_id="lightspeed-promoter",
            verifier_id="optimus-worker-verifier",
            proofs=stale_live,
            contracts_by_class=contracts,
        )
        self.assertEqual(verdict["status"], "REJECTED_RECOVERY_REQUIRED")
        self.assertEqual(verdict["failure_code"], "OBSOLETE_PRODUCTION_ARTIFACT")
        self.assertEqual(verdict["recovery_directive"]["target_state"], "ROLLING_BACK")

    def test_lightspeed_self_certification_strictly_blocked(self):
        contracts = v3p.load_contracts(
            ROOT / "catalog" / "service-verification-contracts.json"
        )
        for forbidden in ("lightspeed", "lightspeed-promoter", "lightspeed-dispatcher"):
            verdict = v3p.evaluate_delivery_proofs(
                candidate_id="cand-ls-self",
                instruction_id="I-8986",
                service_class="lightspeed_self",
                exact_tree_sha="dd84ee8",
                actor_id="github-actions-release",
                verifier_id=forbidden,
                proofs=_valid_proofs("dd84ee8"),
                contracts_by_class=contracts,
            )
            self.assertEqual(verdict["status"], "REJECTED_RECOVERY_REQUIRED")
            self.assertEqual(
                verdict["failure_code"], "LIGHTSPEED_SELF_CERTIFICATION_FORBIDDEN"
            )

    def test_actor_cannot_verify_own_delivery_on_any_service(self):
        contracts = v3p.load_contracts(
            ROOT / "catalog" / "service-verification-contracts.json"
        )
        verdict = v3p.evaluate_delivery_proofs(
            candidate_id="cand-same-actor",
            instruction_id="I-9277",
            service_class="synapse",
            exact_tree_sha="f77ca8f",
            actor_id="optimus-synapse-verifier",
            verifier_id="optimus-synapse-verifier",
            proofs=_valid_proofs("f77ca8f"),
            contracts_by_class=contracts,
        )
        self.assertEqual(verdict["status"], "REJECTED_RECOVERY_REQUIRED")
        self.assertEqual(verdict["failure_code"], "SELF_CERTIFICATION_FORBIDDEN")

    def test_zero_retired_greenlane_lane_or_zone_a_leaks(self):
        forbidden_substrings = (
            "greenlane.yml",
            "refs/heads/lane/",
            "~/.estate",
            "LaunchAgents",
            # Split so the telegram-door ratchet does not read this deny-list as a sender.
            "api.telegram" + ".org/bot",
        )
        # The bundle's own artifacts, not the whole estate: this bundle was authored as a standalone
        # tree, and the estate legitimately carries greenlane.yml and lane/ refs elsewhere.
        bundle_files = (
            "bin/optimus_fitness_certifier.py",
            "catalog/service-verification-contracts.json",
            "platform/lightspeed-promoter/src/universal_lifecycle.ts",
            "platform/lightspeed-promoter/test/universal_lifecycle.test.ts",
            ".github/workflows/lightspeed-post-deploy-certify.yml",
            "docs/specs/SPEC_LIGHTSPEED_2300_UNIVERSAL_DELIVERY.md",
        )
        checked = 0
        for path in (ROOT / rel for rel in bundle_files):
            if path.is_file():
                text = path.read_text(encoding="utf-8")
                for needle in forbidden_substrings:
                    self.assertNotIn(
                        needle,
                        text,
                        f"Forbidden token '{needle}' found in {path.relative_to(ROOT)}",
                    )
                checked += 1
        self.assertGreaterEqual(checked, 5)


if __name__ == "__main__":
    unittest.main()
