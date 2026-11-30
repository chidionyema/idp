import importlib.util
import sys
from pathlib import Path
import unittest

REPO_ROOT = Path(__file__).resolve().parents[1]
MOD_PATH = REPO_ROOT / "platform/estate/certification/fund_release_certifier.py"
spec = importlib.util.spec_from_file_location("fund_release_certifier", MOD_PATH)
frc = importlib.util.module_from_spec(spec)
sys.modules["fund_release_certifier"] = frc
spec.loader.exec_module(frc)


def _full_passing_proofs(sha: str = "deadbeef1234", ts: str = "2026-11-30T15:00:00Z"):
    return {
        gid: frc.GateProof(
            gate_id=gid,
            passed=True,
            proof_sources=[
                "github-actions-check",
                "oci-arm-a1-blackbox-prober",
                "cloudflare-d1-ledger",
            ],
            commit_sha=sha,
            utc_timestamp=ts,
            metric_value=1.0,
        )
        for gid in frc.REQUIRED_GATES
    }


def _green_snapshot():
    return frc.AutonomyTelemetrySnapshot(
        main_greenlane_green=True,
        claim_gate_catalog_lanes_green=True,
        lane_push_eof_retries_verified=True,
        leaked_orphan_processes=0,
        zone_a_listeners_bound=0,
        incident_ledger_free_pct=82.5,
        blind_sensor_detections_blocked=True,
        blackbox_prober_passes=3,
        blackbox_prober_total=3,
        savepoint_rollback_ms=3.4,
        escrow_invariant_verified=True,
        capability_attenuation_verified=True,
        multi_vendor_failover_verified=True,
        founder_passkey_seal_verified=True,
        gate_proofs=_full_passing_proofs(),
    )


class TestNasaGoogleFundReleaseGate(unittest.TestCase):
    def test_live_2026_11_30_estate_state_denies_fund_release(self):
        # Reflects exact 2026-11-30 14:46Z live telemetry: main RED (064bf0a), #8896 claim-gate RED, #8895 EOF, #8891 177 orphans
        live_snap = frc.AutonomyTelemetrySnapshot(
            main_greenlane_green=False,
            claim_gate_catalog_lanes_green=False,
            lane_push_eof_retries_verified=False,
            leaked_orphan_processes=177,
            zone_a_listeners_bound=0,
            incident_ledger_free_pct=50.0,
            blind_sensor_detections_blocked=False,
            blackbox_prober_passes=0,
            blackbox_prober_total=3,
            savepoint_rollback_ms=4.1,
            escrow_invariant_verified=True,
            capability_attenuation_verified=True,
            multi_vendor_failover_verified=True,
            founder_passkey_seal_verified=False,
            gate_proofs={},
        )
        res = frc.evaluate_fund_release(
            live_snap, requested_tranche_minor=50000, receipt_key=b"k1"
        )
        self.assertFalse(res["approved"])
        self.assertEqual(res["decision"], "FUND_RELEASE_DENIED")
        self.assertEqual(res["released_tranche_minor"], 0)
        self.assertEqual(res["operational_yield"], 0)

    def test_all_10_gates_and_3_proofs_approves_fund_release(self):
        res = frc.evaluate_fund_release(
            _green_snapshot(), requested_tranche_minor=50000, receipt_key=b"k1"
        )
        self.assertTrue(res["approved"])
        self.assertEqual(res["decision"], "FUND_RELEASE_APPROVED")
        self.assertEqual(res["released_tranche_minor"], 50000)
        self.assertEqual(res["operational_yield"], 1)
        self.assertEqual(res["gates_passed"], 10)

    def test_falsifier_single_missing_proof_source_blocks_release(self):
        snap = _green_snapshot()
        snap.gate_proofs["G06_OPERATIONAL_YIELD_3OF3_BLACKBOX_PROBER"] = frc.GateProof(
            gate_id="G06_OPERATIONAL_YIELD_3OF3_BLACKBOX_PROBER",
            passed=True,
            proof_sources=["self-asserted-markdown", "self-asserted-markdown"],
            commit_sha="deadbeef1234",
            utc_timestamp="2026-11-30T15:00:00Z",
            metric_value=1.0,
        )
        res = frc.evaluate_fund_release(
            snap, requested_tranche_minor=50000, receipt_key=b"k1"
        )
        self.assertFalse(res["approved"])
        self.assertEqual(res["released_tranche_minor"], 0)
        self.assertTrue(
            any("G05_THREE_CONVERGING_EXTERNAL_PROOFS" in f for f in res["failures"])
        )

    def test_falsifier_slow_rollback_or_orphan_process_blocks_release(self):
        snap = _green_snapshot()
        snap.savepoint_rollback_ms = 14.2
        snap.leaked_orphan_processes = 1
        res = frc.evaluate_fund_release(
            snap, requested_tranche_minor=50000, receipt_key=b"k1"
        )
        self.assertFalse(res["approved"])
        self.assertTrue(any("G03_ZERO_ORPHAN_PROCESS" in f for f in res["failures"]))
        self.assertTrue(
            any("G07_GROUPOID_SAVEPOINT_ROLLBACK_LT_10MS" in f for f in res["failures"])
        )


if __name__ == "__main__":
    unittest.main()
