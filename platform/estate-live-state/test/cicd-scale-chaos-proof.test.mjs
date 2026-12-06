import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  LightspeedV2Engine,
  admitAndHealSubmission,
  evaluateSprtCanary,
} from "../src/cicd-speculative-engine.mjs";
import {
  CANONICAL_13_DISCIPLINES,
  MCI_CITADEL_CONTRACT,
  WORKFLOW_TELEMETRY_TARGET_COUNT,
  admitTrainingCorpus,
  classifyCausalObservation,
  evaluateMumchimpReleaseCanary,
  validateMumchimpTelemetry,
} from "../src/science-data-pipeline.mjs";

const PARTITIONS = [
  "platform/estate-live-state/src/mod",
  "platform/router-edge/src/mod",
  "forge/mod",
  "ops/aistudio/mod",
  "mumchimp/src/mod",
  "mums-concierge/src/mod",
  "crates/mod",
  "docs/mod",
  "tests/mod",
  "web/mod",
];

function mkSub(i, overrides = {}) {
  const prefix = PARTITIONS[i % PARTITIONS.length];
  return {
    id: `sub-${i}`,
    idempotencyKey: `idem-${i}`,
    claim: `chidionyema/idp#${9200 + (i % 50)}`,
    agent: "role:coder",
    proofCommand: "node --test platform/estate-live-state/test/cicd-scale-chaos-proof.test.mjs",
    baseSha: "stale-base-000",
    files: [{ path: `${prefix}_${i}.mjs`, content: `export const v_${i} = ${i};\n` }],
    ...overrides,
  };
}

test("STRESS-500: 500 concurrent heterogeneous agents land across 10 parallel conflict-graph trains with >10x speedup over serial 1-PR/run", async () => {
  const engine = new LightspeedV2Engine({ maxBatchSize: 16, baseMainSha: "main-init" });
  const t0 = performance.now();

  for (let i = 0; i < 500; i += 1) {
    const res = engine.submit(mkSub(i));
    assert.equal(res.ok, true, `sub-${i} should be admitted`);
  }
  // Replay 50 duplicates to prove idempotency under burst load
  for (let i = 0; i < 50; i += 1) {
    const dup = engine.submit(mkSub(i));
    assert.equal(dup.deduped, true);
  }

  let cycles = 0;
  while (engine.landed.length < 500 && cycles < 50) {
    cycles += 1;
    await engine.runParallelCycle({
      verifyBatchFn: async () => ({ ok: true }),
      canaryFn: async () => ({ baselineErrorRate: 0.002, canaryErrors: 0, canaryRequests: 1000, baselineP99Ms: 120, canaryP99Ms: 125 }),
    });
  }
  const elapsedMs = performance.now() - t0;

  assert.equal(engine.landed.length, 500, "all 500 concurrent submissions landed cleanly");
  assert.equal(engine.rejected.length, 0);
  assert.equal(engine.metrics.deduped, 50);
  assert.equal(engine.metrics.staleBaseRefreshes, 500, "every stale base auto-refreshed server-side");
  assert.ok(cycles <= 10, `expected <= 10 parallel cycles vs 500 serial cycles, got ${cycles}`);
  assert.ok(engine.events.some((e) => e.type === "PROD_LIVE"), "real-time push events emitted");
  console.log(
    `STRESS-500 PASS: landed=500 cycles=${cycles} speedup=${(500 / cycles).toFixed(1)}x batches=${engine.metrics.batchesRun} deduped=50 elapsed_ms=${elapsedMs.toFixed(1)}`
  );
});

test("SHIFT-LEFT-100: server-side Tricorder intercepts 100% of cowboy/web-surface bypasses and auto-heals formatting before any PR is born", () => {
  const engine = new LightspeedV2Engine();

  // 20 web-surface submissions with CRLF, trailing spaces, smart quotes, UTF-8 BOM -> auto-healed!
  for (let i = 0; i < 20; i += 1) {
    const res = engine.submit(
      mkSub(i, {
        files: [{ path: `ops/aistudio/web_${i}.mjs`, content: `\uFEFFexport const msg = \u201Chello\u201D;   \r\n` }],
      })
    );
    assert.equal(res.ok, true);
    assert.ok(res.serverStamp && res.serverStamp.length === 64, "server-side custody stamp issued");
  }
  assert.equal(engine.metrics.autoHealedFiles, 20);

  // 80 adversarial / cowboy bypass submissions across 8 defect classes -> 100% refused at admission!
  const dirtyCases = [
    (k) => mkSub(k, { claim: "" }),
    (k) => mkSub(k, { agent: "claude-opus" }),
    (k) => mkSub(k, { targetBranch: "lane/retired-old-way" }),
    (k) => mkSub(k, { files: [{ path: "src/a.mjs", content: "const key = 'ghp_1234567890123456789012345';\n" }] }),
    (k) => mkSub(k, { files: [{ path: "src/b.mjs", content: "const url = 'http://127.0.0.1:4000/api';\n" }] }),
    (k) => mkSub(k, { files: [{ path: "src/c.mjs", content: "run('gcloud auth login');\n" }] }),
    (k) => mkSub(k, { files: [{ path: "src/d.mjs", content: "edit('/Library/Estate/solomon/policy');\n" }] }),
    (k) => mkSub(k, { files: [{ path: "src/e.mjs", content: "const u = 'https://mcp.meridianlabs.cloud/estate/mcp';\n" }] }),
  ];
  for (let j = 0; j < 80; j += 1) {
    const sub = dirtyCases[j % dirtyCases.length](1000 + j);
    const res = engine.submit(sub);
    assert.equal(res.ok, false, `dirty case ${j} must be refused at admission`);
    assert.ok(res.findings.length >= 1);
  }
  assert.equal(engine.metrics.refusedAtAdmission, 80);
  assert.equal(engine.metrics.admitted, 20);
});

test("CHAOS-BISECT: O(log B) parallel binary bisection isolates 15 poisoned commits inside 128 concurrent submissions while landing 100% of healthy work", async () => {
  const engine = new LightspeedV2Engine({ maxBatchSize: 16 });
  const poisoned = new Set([3, 7, 15, 22, 31, 40, 55, 63, 71, 88, 94, 102, 111, 120, 127]);

  for (let i = 0; i < 128; i += 1) {
    const res = engine.submit(
      mkSub(i, {
        files: [{ path: `platform/estate-live-state/src/item_${i}.mjs`, content: poisoned.has(i) ? "export const bad = 'POISON_TOKEN';\n" : `export const ok = ${i};\n` }],
      })
    );
    assert.equal(res.ok, true);
  }

  let guard = 0;
  while (engine.landed.length + engine.rejected.length < 128 && guard < 40) {
    guard += 1;
    await engine.runParallelCycle({
      verifyBatchFn: async (batch) => {
        const hit = batch.find((x) => x.files.some((f) => f.content.includes("POISON_TOKEN")));
        if (hit) return { ok: false, transient: false, failureClass: "poison-class" };
        return { ok: true };
      },
    });
  }

  assert.equal(engine.landed.length, 128 - poisoned.size, "100% of 113 healthy commits landed");
  assert.equal(engine.rejected.length, poisoned.size, "exact 15 poisoned commits isolated");
  assert.ok(engine.metrics.bisectSplits > 0);
  for (const item of engine.landed) {
    assert.equal(item.files[0].content.includes("POISON_TOKEN"), false, "I1: zero poisoned commit ever landed");
  }
});

test("FLAKE-AND-PREDICTIVE-ML: verified transient flakes retry safely while predictive oracle isolates high-risk files", async () => {
  const engine = new LightspeedV2Engine({ maxBatchSize: 8, maxRetries: 2 });
  // Feed verified causal failure history on hotspot file
  for (let k = 0; k < 8; k += 1) {
    engine.oracle.recordVerifiedOutcome({
      partitions: ["part:forge-ml"],
      files: ["forge/hotspot.py"],
      failed: true,
      verifiedCausal: true,
    });
  }
  // Unverified/censored record MUST be ignored by predictor
  const ignored = engine.oracle.recordVerifiedOutcome({
    partitions: ["part:docs"],
    files: ["docs/safe.md"],
    failed: true,
    verifiedCausal: false,
  });
  assert.equal(ignored, false);

  const highRisk = engine.submit(mkSub(1, { files: [{ path: "forge/hotspot.py", content: "x = 1\n" }] }));
  assert.equal(highRisk.risk.band, "HIGH_RISK_ISOLATE");
  assert.equal(highRisk.risk.recommended_test_mode, "FULL_PARTITION_AND_CANARY");

  let calls = 0;
  await engine.runParallelCycle({
    verifyBatchFn: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, transient: true, reason: "github-502-transient" };
      return { ok: true };
    },
  });
  assert.equal(engine.metrics.transientRetries, 1);
  assert.equal(engine.landed.length, 1);
});

test("BACKWARDS-CANARY-ROLLBACK-AND-KARMA-IMMUNITY: SPRT auto-rolls back regressed deploy and KARMA antibody blocks 100% of repeat failures at admission", async () => {
  const engine = new LightspeedV2Engine({ maxBatchSize: 4, baseMainSha: "prod-v1" });

  // 1. Deploy good release v2
  engine.submit(mkSub(10));
  await engine.runParallelCycle({
    verifyBatchFn: async () => ({ ok: true }),
    canaryFn: async () => ({ baselineErrorRate: 0.002, canaryErrors: 1, canaryRequests: 2000, baselineP99Ms: 120, canaryP99Ms: 122 }),
  });
  const goodProd = engine.prodSha;
  assert.notEqual(goodProd, "prod-v1");

  // 2. Deploy bad release containing novel subtle defect -> passes unit test, fails SPRT Canary (4.5% errors)!
  engine.submit(
    mkSub(11, {
      files: [{ path: "platform/estate-live-state/src/canary_bad.mjs", content: "export const mode = 'UNBOUNDED_ALLOC_V9';\n" }],
    })
  );
  await engine.runParallelCycle({
    verifyBatchFn: async () => ({ ok: true }),
    canaryFn: async () => ({
      baselineErrorRate: 0.002,
      canaryErrors: 45,
      canaryRequests: 1000,
      baselineP99Ms: 120,
      canaryP99Ms: 140,
      failureClass: "unbounded-alloc-v9",
      antibodyPattern: "UNBOUNDED_ALLOC_V9",
    }),
  });

  // Proves instant automatic rollback to last good production SHA!
  assert.equal(engine.prodSha, goodProd, "prodSha atomically restored to lastGoodProdSha");
  assert.equal(engine.metrics.canaryRollbacks, 1);
  assert.equal(engine.metrics.antibodiesSynthesized, 1);

  // 3. KARMA Zero-Repeat Immunity: next 25 submissions carrying UNBOUNDED_ALLOC_V9 are blocked AT ADMISSION (0 repeat CI runs!)
  for (let r = 0; r < 25; r += 1) {
    const attempt = engine.submit(
      mkSub(200 + r, {
        files: [{ path: `platform/estate-live-state/src/retry_${r}.mjs`, content: "const x = 'UNBOUNDED_ALLOC_V9';\n" }],
      })
    );
    assert.equal(attempt.ok, false);
    assert.equal(attempt.findings[0].code, "karma:unbounded-alloc-v9");
  }
  assert.equal(engine.antibodies.antibodies.get("unbounded-alloc-v9").blockedCount, 25);
});

test("D1-ZERO-STARVATION: 50 D1 guarded changes wait safely for 1 batched passkey seal while 200 non-D1 changes ship with zero founder wait", async () => {
  const engine = new LightspeedV2Engine({ maxBatchSize: 16 });
  for (let i = 0; i < 50; i += 1) {
    const res = engine.submit(
      mkSub(i, {
        files: [{ path: `.github/workflows/wf_${i}.yml`, content: `name: wf_${i}\n` }],
      })
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, "AWAITING_D1_BATCH_SEAL");
  }
  for (let i = 0; i < 200; i += 1) {
    const res = engine.submit(mkSub(500 + i));
    assert.equal(res.ok, true);
    assert.equal(res.status, "QUEUED");
  }

  // Drain all non-D1 with ZERO founder interaction
  let c = 0;
  while (engine.landed.length < 200 && c < 30) {
    c += 1;
    await engine.runParallelCycle({ verifyBatchFn: async () => ({ ok: true }) });
  }
  assert.equal(engine.landed.length, 200, "all 200 non-D1 shipped without waiting for D1 seal");
  assert.equal(engine.d1BatchQueue.length, 50, "all 50 D1 remain fenced until biometric seal");

  // Invalid seal refused fail-closed
  assert.equal(engine.sealD1Batch({ passkeyProofSha256: "not-a-valid-seal" }).ok, false);

  // ONE single batched biometric seal releases all 50 D1 changes cleanly
  const seal = crypto.createHash("sha256").update("founder-faceid-batch-seal-1").digest("hex");
  const sealed = engine.sealD1Batch({ passkeyProofSha256: seal });
  assert.equal(sealed.ok, true);
  assert.equal(sealed.released, 50);

  while (engine.landed.length < 250 && c < 60) {
    c += 1;
    await engine.runParallelCycle({ verifyBatchFn: async () => ({ ok: true }) });
  }
  assert.equal(engine.landed.length, 250);
});

test("DATA-SCIENCE-9212-9458-CITADEL-AND-MUMCHIMP: causal label integrity refuses fake labels, enforces Citadel split-authority, and integrates Mumchimp SLOs", () => {
  assert.equal(CANONICAL_13_DISCIPLINES.length, 13);
  assert.equal(WORKFLOW_TELEMETRY_TARGET_COUNT, 64);
  assert.equal(MCI_CITADEL_CONTRACT.laws, 16);
  assert.equal(MCI_CITADEL_CONTRACT.dreamSelfMutationForbidden, true);

  // Missing API / uncorroborated failures NEVER convert to training_eligible=true
  const apiErr = classifyCausalObservation({ runId: 1, sha: "abc1234", apiError: "rate_limited", conclusion: "failure" });
  assert.equal(apiErr.label, "UNKNOWN_API_ERROR");
  assert.equal(apiErr.training_eligible, false);

  const uncorroborated = classifyCausalObservation({ runId: 2, sha: "abc1234", conclusion: "failure" });
  assert.equal(uncorroborated.label, "CENSORED_UNCORROBORATED");
  assert.equal(uncorroborated.training_eligible, false);

  const flake = classifyCausalObservation({ runId: 3, sha: "abc1234", conclusion: "failure", sameShaRerunPassed: true });
  assert.equal(flake.label, "VERIFIED_FLAKE");
  assert.equal(flake.training_eligible, true);

  const realFail = classifyCausalObservation({ runId: 4, sha: "abc1234", conclusion: "failure", bisectOrFixWitnessSha: "deadbeef" });
  assert.equal(realFail.label, "VERIFIED_REAL_FAILURE");
  assert.equal(realFail.training_eligible, true);

  // Training admission refuses self-grading, self-mutation, budget overflow, and censored leakage
  const corpus = [
    ...Array.from({ length: 12 }, (_, i) => classifyCausalObservation({ runId: 100 + i, sha: "aaa1111", conclusion: "success" })),
    ...Array.from({ length: 10 }, (_, i) => classifyCausalObservation({ runId: 200 + i, sha: "bbb2222", conclusion: "failure", bisectOrFixWitnessSha: "cafebabe" })),
  ];
  assert.equal(admitTrainingCorpus({ taskId: "ci-flake", records: corpus, author: "role:coder", verifier: "role:coder" }).admitted, false);
  assert.equal(admitTrainingCorpus({ taskId: "ci-flake", records: corpus, author: "role:coder", verifier: "role:verifier", allowSelfMutation: true }).admitted, false);
  assert.equal(admitTrainingCorpus({ taskId: "ci-flake", records: corpus, author: "role:coder", verifier: "role:verifier", estimatedCostPence: 99999 }).admitted, false);
  const okCorpus = admitTrainingCorpus({ taskId: "ci-flake", records: corpus, author: "role:coder", verifier: "role:verifier", estimatedCostPence: 500 });
  assert.equal(okCorpus.admitted, true);
  assert.equal(okCorpus.trainingEligible, 22);

  // Mumchimp & Mum's Concierge Google-standard telemetry + canary gates
  assert.equal(
    validateMumchimpTelemetry({ surface: "mumchimp-storefront", eventType: "checkout.completed", tsMs: Date.now(), traceId: "tr-1", amountMinor: 2499, currency: "GBP", itemCount: 2 }).ok,
    true
  );
  assert.equal(
    validateMumchimpTelemetry({ surface: "mums-concierge", eventType: "concierge.answer", tsMs: Date.now(), traceId: "tr-2", groundedScore: 0.94, sourceCitations: [] }).ok,
    false,
    "uncited concierge answer refused"
  );
  const mumRollback = evaluateMumchimpReleaseCanary({
    canaryErrors: 1,
    canaryRequests: 1000,
    baselineConversionRate: 0.04,
    canaryConversionRate: 0.02,
    conciergeGroundedMean: 0.95,
  });
  assert.equal(mumRollback.decision, "ROLLBACK");

  const p99Rollback = evaluateSprtCanary({ canaryErrors: 0, canaryRequests: 500, baselineP99Ms: 120, canaryP99Ms: 320 });
  assert.equal(p99Rollback.decision, "ROLLBACK");
});
