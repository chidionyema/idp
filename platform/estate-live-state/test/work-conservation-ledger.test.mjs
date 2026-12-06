import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WORK_CONSERVATION_STAGES,
  WORK_PACKET_ORIGINS,
  RECOVERY_BASELINE_REGISTER,
  gradeWorkPacketConservation,
  reconcileSourceInventory,
  auditWorkConservationLedger,
} from "../src/conservation-trace.mjs";

const SHA40 = "a".repeat(40);
const SHA64 = "b".repeat(64);
const SEAL64 = "c".repeat(64);

function makeSettledPacket(overrides = {}) {
  return {
    packet_id: "wp:test-1",
    origin_surface: "kimi",
    author: "role:coder",
    source_ref: "https://github.com/chidionyema/idp/pull/9045",
    origin_digest: SHA40,
    custody_ref: "chidionyema/argon@main:recovery/kimi-9045",
    custody_digest: SHA64,
    reconciliation_verdict: "UNINTEGRATED",
    reconciliation_target_sha: SHA40,
    pr_url: "https://github.com/chidionyema/idp/pull/9515",
    integration_commit_sha: SHA40,
    merged_at: "2026-12-06T17:00:00Z",
    release_run_url: "https://github.com/chidionyema/idp/actions/runs/47699999999",
    deployed_sha: SHA40,
    certified_by: "role:verifier",
    certification_receipt_sha256: SHA64,
    production_evidence_url: "https://github.com/chidionyema/idp/actions/runs/47699999999",
    falsifier_passed: true,
    founder_seal_id: "SEAL-9504-001",
    founder_seal_sha256: SEAL64,
    ticket_closed: true,
    ...overrides,
  };
}

test("7-stage lifecycle accepts a fully evidenced packet as SETTLED", () => {
  assert.equal(WORK_CONSERVATION_STAGES.length, 7);
  assert.ok(WORK_PACKET_ORIGINS.includes("aistudio"));
  assert.ok(WORK_PACKET_ORIGINS.includes("kimi"));
  assert.ok(WORK_PACKET_ORIGINS.includes("phone"));
  assert.ok(WORK_PACKET_ORIGINS.includes("voice"));

  const res = gradeWorkPacketConservation(makeSettledPacket());
  assert.equal(res.verdict, "SETTLED");
  assert.equal(res.stage_reached, 7);
  assert.deepEqual(res.missing_stages, []);
  assert.equal(res.breach, false);
  assert.equal(res.recovery_before_invention_ok, true);
});

test("adversarial falsifier: closing a ticket without a verified Founder Seal (#9504) triggers BREACH_CLOSED_UNSEALED", () => {
  const unsealed = makeSettledPacket({ founder_seal_id: "", founder_seal_sha256: "", ticket_closed: true });
  const res = gradeWorkPacketConservation(unsealed);
  assert.equal(res.verdict, "BREACH_CLOSED_UNSEALED");
  assert.equal(res.breach, true);
  assert.equal(res.stages.SETTLEMENT, false);
});

test("adversarial falsifier: self-certification (certified_by === author or in touched_by) triggers BREACH_SELF_CERTIFIED", () => {
  const selfCert = makeSettledPacket({ certified_by: "role:coder", ticket_closed: false });
  assert.equal(gradeWorkPacketConservation(selfCert).verdict, "BREACH_SELF_CERTIFIED");

  const touchedCert = makeSettledPacket({
    touched_by: ["role:helper"],
    certified_by: "role:helper",
    ticket_closed: false,
  });
  assert.equal(gradeWorkPacketConservation(touchedCert).verdict, "BREACH_SELF_CERTIFIED");
});

test("adversarial falsifier: unconserved origin, unreconciled custody, duplicate PR bypass, and deployed SHA mismatch all fail closed", () => {
  const unconserved = gradeWorkPacketConservation({
    packet_id: "wp:lost",
    origin_surface: "aistudio",
    author: "role:coder",
    source_ref: "aistudio/app-32",
    origin_digest: SHA40,
  });
  assert.equal(unconserved.verdict, "AT_RISK_UNCONSERVED");
  assert.equal(unconserved.breach, true);

  const dupBypass = gradeWorkPacketConservation(
    makeSettledPacket({
      reconciliation_verdict: "DUPLICATE_BLOCKED",
      ticket_closed: false,
    })
  );
  assert.equal(dupBypass.verdict, "BREACH_DUPLICATE_BYPASS");
  assert.equal(dupBypass.breach, true);

  const shaMismatch = gradeWorkPacketConservation(
    makeSettledPacket({
      deployed_sha: "d".repeat(40),
      ticket_closed: false,
      founder_seal_id: "",
      founder_seal_sha256: "",
    })
  );
  assert.equal(shaMismatch.verdict, "INTEGRATED_UNDEPLOYED");
  assert.equal(shaMismatch.stages.DEPLOYMENT, false);
});

test("source inventory reconciliation quantifies exact Argon 27-of-32 AI Studio delta without hiding gaps", () => {
  const conserved27 = Array.from({ length: 27 }, (_, i) => `app-${String(i + 1).padStart(2, "0")}`);
  const recon = reconcileSourceInventory({
    source: "chidionyema/argon/src/aistudio",
    reportedCount: 32,
    conservedIds: conserved27,
  });
  assert.equal(recon.reported_count, 32);
  assert.equal(recon.conserved_count, 27);
  assert.equal(recon.delta_count, 5);
  assert.equal(recon.conserved_pct, 84.38);
  assert.equal(recon.complete, false);

  const full = reconcileSourceInventory({
    source: "chidionyema/argon/src/aistudio",
    reportedIds: ["a", "b"],
    conservedIds: ["a", "b"],
  });
  assert.equal(full.complete, true);
  assert.equal(full.delta_count, 0);
});

test("verified recovery baseline register audits all 5 tracked obligations as RECONCILED_UNINTEGRATED with zero silent omissions", () => {
  const audit = auditWorkConservationLedger(RECOVERY_BASELINE_REGISTER);
  assert.equal(audit.total, 5);
  assert.equal(audit.reconciled_unintegrated, 5);
  assert.equal(audit.breaches, 0);
  assert.equal(audit.recovery_backlog_pct, 100);
  assert.equal(audit.by_origin.kimi, 3);
  assert.equal(audit.by_origin.aistudio, 1);
  assert.equal(audit.by_origin["gemini-web"], 1);
});
