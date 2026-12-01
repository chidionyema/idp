"""Falsifier suite proving all 5 persistent root-cause laws fail-closed on violations and pass valid inputs."""

import hashlib
import tempfile
import unittest
from datetime import date
from pathlib import Path

from gate.persistent_law_gate import (
    check_class_closure,
    check_no_excuse_or_handback,
    check_outbox_packet,
    check_repair_scope,
    check_waiver_horizons,
)


class TestPersistentLaws(unittest.TestCase):
    def test_law_rc_01_blocks_excuses_and_founder_handbacks(self):
        self.assertFalse(
            check_no_excuse_or_handback("No GitHub tool is available here.", True).ok
        )
        self.assertFalse(
            check_no_excuse_or_handback(
                "Please run this command on your laptop.", True
            ).ok
        )
        self.assertFalse(check_no_excuse_or_handback("Deliverable ready.", False).ok)
        self.assertTrue(
            check_no_excuse_or_handback(
                "Packet staged in Meridian-Submit-Outbox.", True
            ).ok
        )

    def test_law_rc_02_blocks_unclaimed_and_corrupt_outbox_packets(self):
        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            payload = b"verified-payload"
            (tdir / "art.zip").write_bytes(payload)
            bad_manifest = {
                "schema": "meridian.gemini-packet.v1",
                "claim_issue": "UNCLAIMED_CREATE_ON_INGEST",
                "ship_contract_accept_url": "https://llm.meridianlabs.cloud/health",
                "artifacts": [
                    {
                        "filename": "art.zip",
                        "sha256": hashlib.sha256(payload).hexdigest(),
                        "bytes": len(payload),
                    }
                ],
            }
            v_bad = check_outbox_packet(bad_manifest, tdir)
            self.assertFalse(v_bad.ok)
            self.assertEqual(v_bad.code, "ERR_INVALID_OUTBOX_CLAIM_BINDING")

            good_manifest = dict(bad_manifest, claim_issue="chidionyema/idp#7771")
            v_good = check_outbox_packet(good_manifest, tdir)
            self.assertTrue(v_good.ok)

    def test_law_rc_03_blocks_out_of_repair_scope_paths(self):
        v_bad = check_repair_scope(
            touched_paths=["infra/recovery/doors.py", "docs/notes.md"],
            allowed_globs=["infra/recovery/*", "tests/test_doors*.py"],
            resolves_trailer="chidionyema/idp#8856",
            active_outage_issue="chidionyema/idp#8856",
        )
        self.assertFalse(v_bad.ok)
        v_ok = check_repair_scope(
            touched_paths=["infra/recovery/doors.py", "tests/test_doors_self_heal.py"],
            allowed_globs=["infra/recovery/*", "tests/test_doors*.py"],
            resolves_trailer="chidionyema/idp#8856",
            active_outage_issue="chidionyema/idp#8856",
        )
        self.assertTrue(v_ok.ok)

    def test_law_rc_04_blocks_waiver_expiry_cliff(self):
        waivers = [{"id": "KSV-0118", "expires": "2026-12-03"}]
        self.assertFalse(
            check_waiver_horizons(waivers, date(2026, 11, 30), min_lead_days=7).ok
        )
        self.assertTrue(
            check_waiver_horizons(
                [{"id": "KSV-0118", "expires": "2026-12-30"}],
                date(2026, 11, 30),
                min_lead_days=7,
            ).ok
        )

    def test_law_rc_05_blocks_incomplete_or_proxy_class_closure(self):
        incomplete = {
            "instance_fix": "abc1234",
            "regression_test": "tests/test_persistent_laws.py",
            "generalized_gate": "gate/persistent_law_gate.py",
            "issue_class_registered": "FC_EXCUSE_WITHOUT_EXECUTION",
            "external_receipt_url": "https://github.com/chidionyema/idp/pull/9999",
        }
        self.assertFalse(check_class_closure(incomplete).ok)
        complete = dict(
            incomplete, external_receipt_url="https://live.meridianlabs.cloud/health"
        )
        self.assertTrue(check_class_closure(complete).ok)


if __name__ == "__main__":
    unittest.main(verbosity=2)
