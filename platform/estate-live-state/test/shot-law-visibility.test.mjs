// platform/estate-live-state/test/shot-law-visibility.test.mjs
// 30 Adversarial Tests for Universal Minimum-Shot Law (#9230),
// 9-Stage Instruction-to-Yield Lifecycle (#9172, #8415), Founder Seal (#9504),
// and Live Founder Visibility on GET /instructions (pure 7-bit ASCII).
import test from "node:test";
import assert from "node:assert/strict";
import {
  SHOT_CEILING,
  LIFECYCLE_STAGES,
  SUPPORTED_SURFACES,
  shotScrutinyTier,
  ShotLawLifecycleLedger,
} from "../src/shot-law-visibility.mjs";
import { INSTRUCTIONS_PAGE } from "../src/instructions-page.mjs";

const SEAL = (id, obId, overrides = {}) => ({
  seal_id: id,
  obligation_id: obId,
  evidence_digest: "a".repeat(64),
  sig_sha256: "b".repeat(64),
  expires_at_ms: 9_999_999_999_999,
  max_extra_shots: 1,
  ...overrides,
});

function driveToVerified(ledger, id, surface = "voice") {
  ledger.capture({ obligationId: id, verbatimText: "Deliver verified " + id, surface });
  for (const st of ["UNDERSTOOD", "PLANNED", "ASSIGNED", "EXECUTING", "DELIVERED", "VERIFIED"]) {
    ledger.advanceStage(id, st);
  }
}

// ---- Universal Minimum-Shot Law (#9230): SHOT-001 .. SHOT-012 ----
test("SHOT-001: hard ceiling is exactly 10 and scrutiny tiers progress monotonically", () => {
  assert.equal(SHOT_CEILING, 10);
  assert.equal(shotScrutinyTier(1), "SHOT_1_PREFERRED");
  assert.equal(shotScrutinyTier(2), "SHOT_2_3_JUSTIFIED");
  assert.equal(shotScrutinyTier(3), "SHOT_2_3_JUSTIFIED");
  assert.equal(shotScrutinyTier(4), "SHOT_4_6_ELEVATED_SCRUTINY");
  assert.equal(shotScrutinyTier(6), "SHOT_4_6_ELEVATED_SCRUTINY");
  assert.equal(shotScrutinyTier(7), "SHOT_7_9_HIGH_SCRUTINY");
  assert.equal(shotScrutinyTier(9), "SHOT_7_9_HIGH_SCRUTINY");
  assert.equal(shotScrutinyTier(10), "SHOT_10_FINAL_ATTEMPT");
  assert.equal(shotScrutinyTier(11), "OVER_10_FOUNDER_SEAL_REQUIRED");
});

test("SHOT-002: Shot 1 is admitted with zero prior insufficiency text", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "o1", verbatimText: "Ship fix", surface: "telegram" });
  const r = l.recordShot("o1", { agentId: "role:coder", providerId: "prov-a", sessionId: "s1", materialChangeDigest: "d1" });
  assert.equal(r.shot_number, 1);
  assert.equal(r.scrutiny_tier, "SHOT_1_PREFERRED");
  l.close();
});

test("SHOT-003: Shot 2 without prior insufficiency justification is refused", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "o2", verbatimText: "Ship fix 2", surface: "api" });
  l.recordShot("o2", { agentId: "role:coder", providerId: "prov-a", sessionId: "s1", materialChangeDigest: "d1" });
  assert.throws(
    () => l.recordShot("o2", { agentId: "role:coder", providerId: "prov-a", sessionId: "s1", materialChangeDigest: "d2" }),
    /ERR_SHOT_JUSTIFICATION_REQUIRED/
  );
  assert.equal(l.founderVisibilityProjection().shot_law.unchanged_retries_blocked, 1);
  l.close();
});

test("SHOT-004: unchanged retry with identical materialChangeDigest is refused mechanically", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "o3", verbatimText: "Ship fix 3", surface: "console" });
  l.recordShot("o3", { agentId: "role:coder", providerId: "prov-a", sessionId: "s1", materialChangeDigest: "same-digest" });
  assert.throws(
    () => l.recordShot("o3", { agentId: "role:coder", providerId: "prov-a", sessionId: "s1", materialChangeDigest: "same-digest", priorInsufficiencyEvidence: "timed out" }),
    /ERR_UNCHANGED_RETRY_FORBIDDEN/
  );
  l.close();
});

test("SHOT-005: switching agent, provider, session, and device NEVER resets the shared shot counter", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "shared", verbatimText: "Shared budget", surface: "voice" });
  l.recordShot("shared", { agentId: "role:coder-1", providerId: "p1", sessionId: "s1", deviceId: "d1", materialChangeDigest: "m1" });
  const r2 = l.recordShot("shared", { agentId: "role:coder-2", providerId: "p2", sessionId: "s2", deviceId: "d2", materialChangeDigest: "m2", priorInsufficiencyEvidence: "different root cause" });
  assert.equal(r2.shot_number, 2);
  l.close();
});

test("SHOT-006: Shot 11 without Founder Seal is refused and logged as an optimisation exception", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "cap10", verbatimText: "Hard task", surface: "web" });
  for (let i = 1; i <= 10; i++) {
    l.recordShot("cap10", {
      agentId: "role:coder",
      providerId: "p1",
      sessionId: "s" + i,
      materialChangeDigest: "mat-" + i,
      priorInsufficiencyEvidence: i > 1 ? "fix-" + i : "",
    });
  }
  assert.throws(
    () => l.recordShot("cap10", { agentId: "role:coder", providerId: "p1", sessionId: "s11", materialChangeDigest: "mat-11", priorInsufficiencyEvidence: "try 11" }),
    /ERR_SHOT_CEILING_FOUNDER_SEAL_REQUIRED/
  );
  const vis = l.founderVisibilityProjection();
  assert.equal(vis.shot_law.unauthorised_over_10_blocked, 1);
  assert.equal(vis.optimisation_exceptions.length, 1);
  l.close();
});

test("SHOT-007: Shot 11 with valid bounded Founder Seal succeeds once; Shot 12 without new seal refuses", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "seal11", verbatimText: "Bounded task", surface: "web" });
  for (let i = 1; i <= 10; i++) {
    l.recordShot("seal11", { agentId: "role:coder", providerId: "p1", sessionId: "s" + i, materialChangeDigest: "m-" + i, priorInsufficiencyEvidence: i > 1 ? "r" + i : "" });
  }
  const r11 = l.recordShot("seal11", {
    agentId: "role:coder",
    providerId: "p1",
    sessionId: "s11",
    materialChangeDigest: "m-11",
    priorInsufficiencyEvidence: "root redesign",
    founderSeal: SEAL("seal-11", "seal11", { max_extra_shots: 1 }),
  });
  assert.equal(r11.shot_number, 11);
  assert.throws(
    () => l.recordShot("seal11", { agentId: "role:coder", providerId: "p1", sessionId: "s12", materialChangeDigest: "m-12", priorInsufficiencyEvidence: "try 12" }),
    /ERR_SHOT_CEILING_FOUNDER_SEAL_REQUIRED/
  );
  l.close();
});

test("SHOT-008: replaying a consumed Founder Seal is refused", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "rep11", verbatimText: "Replay check", surface: "api" });
  for (let i = 1; i <= 10; i++) {
    l.recordShot("rep11", { agentId: "role:coder", providerId: "p1", sessionId: "s" + i, materialChangeDigest: "m-" + i, priorInsufficiencyEvidence: i > 1 ? "r" : "" });
  }
  const seal = SEAL("seal-once", "rep11", { max_extra_shots: 1 });
  l.recordShot("rep11", { agentId: "role:coder", providerId: "p1", sessionId: "s11", materialChangeDigest: "m-11", priorInsufficiencyEvidence: "r11", founderSeal: seal });
  assert.throws(
    () => l.recordShot("rep11", { agentId: "role:coder", providerId: "p1", sessionId: "s12", materialChangeDigest: "m-12", priorInsufficiencyEvidence: "r12", founderSeal: seal }),
    /ERR_FOUNDER_SEAL_REPLAYED/
  );
  l.close();
});

test("SHOT-009: Founder Seal bound to a different obligation is refused", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "wrong-ob", verbatimText: "Wrong seal", surface: "api" });
  for (let i = 1; i <= 10; i++) {
    l.recordShot("wrong-ob", { agentId: "role:coder", providerId: "p1", sessionId: "s" + i, materialChangeDigest: "m-" + i, priorInsufficiencyEvidence: i > 1 ? "r" : "" });
  }
  assert.throws(
    () => l.recordShot("wrong-ob", { agentId: "role:coder", providerId: "p1", sessionId: "s11", materialChangeDigest: "m-11", priorInsufficiencyEvidence: "r", founderSeal: SEAL("s-x", "other-ob") }),
    /ERR_INVALID_FOUNDER_SEAL/
  );
  l.close();
});

test("SHOT-010: expired Founder Seal is refused", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "exp-ob", verbatimText: "Expired seal", surface: "api" });
  for (let i = 1; i <= 10; i++) {
    l.recordShot("exp-ob", { agentId: "role:coder", providerId: "p1", sessionId: "s" + i, materialChangeDigest: "m-" + i, priorInsufficiencyEvidence: i > 1 ? "r" : "" });
  }
  assert.throws(
    () => l.recordShot("exp-ob", { agentId: "role:coder", providerId: "p1", sessionId: "s11", materialChangeDigest: "m-11", priorInsufficiencyEvidence: "r", founderSeal: SEAL("s-exp", "exp-ob", { expires_at_ms: 100 }), nowMs: 500 }),
    /ERR_FOUNDER_SEAL_EXPIRED/
  );
  l.close();
});

test("SHOT-011: artificial decomposition inherits parent shot_count so splitting cannot evade ceiling", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "parent", verbatimText: "Big task", surface: "ide" });
  for (let i = 1; i <= 9; i++) {
    l.recordShot("parent", { agentId: "role:coder", providerId: "p1", sessionId: "s" + i, materialChangeDigest: "pm-" + i, priorInsufficiencyEvidence: i > 1 ? "r" : "" });
  }
  const child = l.capture({ obligationId: "child-split", verbatimText: "Subtask", surface: "ide", parentObligationId: "parent" });
  assert.equal(child.inherited_shots, 9);
  const s10 = l.recordShot("child-split", { agentId: "role:coder", providerId: "p1", sessionId: "sc", materialChangeDigest: "cm-10", priorInsufficiencyEvidence: "continuing parent" });
  assert.equal(s10.shot_number, 10);
  assert.equal(s10.scrutiny_tier, "SHOT_10_FINAL_ATTEMPT");
  assert.equal(l.founderVisibilityProjection().shot_law.artificial_decompositions_caught, 1);
  l.close();
});

test("SHOT-012: avoidable inference is refused when a deterministic path exists", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "det-only", verbatimText: "Run linter", surface: "cloud_worker" });
  assert.throws(
    () => l.recordShot("det-only", { agentId: "role:coder", providerId: "p1", sessionId: "s1", materialChangeDigest: "m1", deterministicPathExists: true, usesInference: true }),
    /ERR_AVOIDABLE_INFERENCE_FORBIDDEN/
  );
  assert.equal(l.founderVisibilityProjection().shot_law.avoidable_inference_blocked, 1);
  l.close();
});

// ---- 9-Stage Instruction-to-Yield Lifecycle (#9172, #8415, #9504): LIFE-001 .. LIFE-012 ----
test("LIFE-001: exactly 9 canonical stages and all 10 surfaces (including voice & whatsapp) are supported", () => {
  assert.equal(LIFECYCLE_STAGES.length, 9);
  assert.equal(SUPPORTED_SURFACES.length, 10);
  for (const s of ["voice", "whatsapp", "telegram", "mobile", "web", "console", "ide", "api", "cloud_worker", "disconnected"]) {
    assert.ok(SUPPORTED_SURFACES.includes(s));
  }
});

test("LIFE-002: spoken voice instruction traverses all 9 stages to Founder-sealed SETTLED", () => {
  const l = new ShotLawLifecycleLedger();
  driveToVerified(l, "voice-1", "voice");
  l.recordYield("voice-1", { actualBenefit: "voice latency cut 40%", yieldRatio: 1.0 });
  const res = l.settle("voice-1", { founderSeal: SEAL("fs-voice-1", "voice-1") });
  assert.equal(res.stage, "SETTLED");
  l.close();
});

test("LIFE-003: WhatsApp voice note instruction captures verbatim with immutable SHA-256", () => {
  const l = new ShotLawLifecycleLedger();
  const c = l.capture({ obligationId: "wa-1", verbatimText: "Send Mum daily check-in", surface: "whatsapp" });
  assert.match(c.instruction_sha256, /^[a-f0-9]{64}$/);
  assert.equal(c.surface, "whatsapp");
  l.close();
});

test("LIFE-004: disconnected session instruction captures and tracks identically to live surfaces", () => {
  const l = new ShotLawLifecycleLedger();
  const c = l.capture({ obligationId: "disc-1", verbatimText: "Offline queue", surface: "disconnected" });
  assert.equal(c.stage, "CAPTURED");
  l.close();
});

test("LIFE-005: unsupported surface is rejected fail-closed", () => {
  const l = new ShotLawLifecycleLedger();
  assert.throws(() => l.capture({ obligationId: "bad-s", verbatimText: "hi", surface: "telepathy" }), /ERR_UNSUPPORTED_SURFACE/);
  l.close();
});

test("LIFE-006: empty verbatim instruction text is rejected", () => {
  const l = new ShotLawLifecycleLedger();
  assert.throws(() => l.capture({ obligationId: "empty", verbatimText: "   ", surface: "web" }), /ERR_CAPTURE_REQUIRES_OBLIGATION_AND_TEXT/);
  l.close();
});

test("LIFE-007: stage skipping (CAPTURED -> DELIVERED) is refused", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "skip-1", verbatimText: "No skip", surface: "mobile" });
  assert.throws(() => l.advanceStage("skip-1", "DELIVERED"), /ERR_STAGE_SKIP_FORBIDDEN/);
  l.close();
});

test("LIFE-008: yield measurement before VERIFIED stage is refused", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "early-y", verbatimText: "Wait", surface: "api" });
  assert.throws(() => l.recordYield("early-y", { actualBenefit: "x", yieldRatio: 1 }), /ERR_YIELD_REQUIRES_VERIFIED_STAGE/);
  l.close();
});

test("LIFE-009: settlement without yield measurement is refused", () => {
  const l = new ShotLawLifecycleLedger();
  driveToVerified(l, "no-yield", "telegram");
  assert.throws(() => l.settle("no-yield", { founderSeal: SEAL("s1", "no-yield") }), /ERR_SETTLEMENT_WITHOUT_YIELD_FORBIDDEN/);
  l.close();
});

test("LIFE-010: settlement via advanceStage without Founder Seal is refused (#9504)", () => {
  const l = new ShotLawLifecycleLedger();
  driveToVerified(l, "adv-settle", "web");
  l.recordYield("adv-settle", { actualBenefit: "ok", yieldRatio: 1 });
  assert.throws(() => l.advanceStage("adv-settle", "SETTLED"), /ERR_SETTLEMENT_REQUIRES_FOUNDER_SEAL/);
  l.close();
});

test("LIFE-011: settle() with missing Founder Seal is refused and counted (#9504)", () => {
  const l = new ShotLawLifecycleLedger();
  driveToVerified(l, "unsealed", "web");
  l.recordYield("unsealed", { actualBenefit: "ok", yieldRatio: 1 });
  assert.throws(() => l.settle("unsealed", {}), /ERR_SETTLEMENT_REQUIRES_FOUNDER_SEAL/);
  assert.equal(l.founderVisibilityProjection().shot_law.unsealed_settlements_blocked, 1);
  l.close();
});

test("LIFE-012: duplicate identical instruction text across two obligations inherits shot_count (anti-evasion)", () => {
  const l = new ShotLawLifecycleLedger();
  l.capture({ obligationId: "dup-a", verbatimText: "Exact same prompt", surface: "mobile" });
  l.recordShot("dup-a", { agentId: "role:coder", providerId: "p1", sessionId: "s1", materialChangeDigest: "d1" });
  l.recordShot("dup-a", { agentId: "role:coder", providerId: "p1", sessionId: "s2", materialChangeDigest: "d2", priorInsufficiencyEvidence: "retry" });
  const dupB = l.capture({ obligationId: "dup-b", verbatimText: "Exact same prompt", surface: "console" });
  assert.equal(dupB.inherited_shots, 2);
  l.close();
});

// ---- Founder Visibility Surface (#9230 + #9172 + #8415 + #9504): VIS-001 .. VIS-006 ----
test("VIS-001: founderVisibilityProjection computes exact first_shot_success_rate and mean_shots_per_verified", () => {
  const l = new ShotLawLifecycleLedger();
  driveToVerified(l, "v1", "voice");
  l.recordShot("v1", { agentId: "role:coder", providerId: "p1", sessionId: "s1", materialChangeDigest: "m1" });
  driveToVerified(l, "v2", "whatsapp");
  l.recordShot("v2", { agentId: "role:coder", providerId: "p1", sessionId: "s1", materialChangeDigest: "m1" });
  l.recordShot("v2", { agentId: "role:coder", providerId: "p1", sessionId: "s2", materialChangeDigest: "m2", priorInsufficiencyEvidence: "fix" });
  l.recordShot("v2", { agentId: "role:coder", providerId: "p1", sessionId: "s3", materialChangeDigest: "m3", priorInsufficiencyEvidence: "fix2" });
  const vis = l.founderVisibilityProjection();
  assert.equal(vis.shot_law.first_shot_success_rate, 0.5);
  assert.equal(vis.shot_law.mean_shots_per_verified, 2);
  assert.equal(vis.surface_coverage.voice, 1);
  assert.equal(vis.surface_coverage.whatsapp, 1);
  l.close();
});

test("VIS-002: YIELD_MEASURED obligations surface in pending_founder_seals until settled", () => {
  const l = new ShotLawLifecycleLedger();
  driveToVerified(l, "pend-seal", "telegram");
  l.recordYield("pend-seal", { actualBenefit: "live 200", yieldRatio: 1 });
  assert.equal(l.founderVisibilityProjection().pending_founder_seals.length, 1);
  l.settle("pend-seal", { founderSeal: SEAL("fs-pend", "pend-seal") });
  assert.equal(l.founderVisibilityProjection().pending_founder_seals.length, 0);
  assert.equal(l.founderVisibilityProjection().lifecycle_funnel.SETTLED, 1);
  l.close();
});

test("VIS-003: instructions-page.mjs renders all 4 Minimum-Shot Law KPI tiles and 9-stage funnel container", () => {
  for (const id of ["kFirstShot", "kMeanShots", "kUnchangedBlk", "kOver10Blk", "lifecycleFunnel", "shotExceptions"]) {
    assert.ok(INSTRUCTIONS_PAGE.includes(`id="${id}"`), "Missing Founder Visibility element " + id);
  }
});

test("VIS-004: instructions-page.mjs remains strictly 7-bit ASCII (zero mojibake / non-ASCII)", () => {
  for (let i = 0; i < INSTRUCTIONS_PAGE.length; i++) {
    assert.ok(INSTRUCTIONS_PAGE.charCodeAt(i) <= 127, "Non-ASCII byte at index " + i);
  }
});

test("VIS-005: instructions-page.mjs preserves existing live WebSocket push and zero polling", () => {
  assert.ok(INSTRUCTIONS_PAGE.includes("new WebSocket("));
  assert.ok(!INSTRUCTIONS_PAGE.includes("setInterval("));
});

test("VIS-006: empty ledger projection returns deterministic zero baseline (never NaN or fabricated counts)", () => {
  const l = new ShotLawLifecycleLedger();
  const vis = l.founderVisibilityProjection();
  assert.equal(vis.total_obligations, 0);
  assert.equal(vis.shot_law.first_shot_success_rate, 0);
  assert.equal(vis.shot_law.mean_shots_per_verified, 0);
  assert.deepEqual(vis.pending_founder_seals, []);
  l.close();
});
