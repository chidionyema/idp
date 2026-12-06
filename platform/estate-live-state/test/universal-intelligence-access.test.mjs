import test from "node:test";
import assert from "node:assert/strict";
import {
  REQUIRED_10_DOMAINS,
  REQUIRED_10_ADMISSION_DIMENSIONS,
  ALLOWED_COMPARTMENTS,
  QUARANTINED_NAMESPACES,
  ROLE_CONTEXT_CAPS,
  SUPPORTED_SURFACES,
  UniversalRetrievalIndex,
  hydratePennydInference,
  evaluateAgent10DAdmission,
} from "../src/universal-intelligence-access.mjs";

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function buildSeededIndex(docsPerDomain = 50) {
  const idx = new UniversalRetrievalIndex();
  const propagationTimes = [];
  for (const domain of REQUIRED_10_DOMAINS) {
    for (let i = 0; i < docsPerDomain; i++) {
      const comp =
        domain === "commercial"
          ? "commercial-mumchimp"
          : domain === "research" && i % 2 === 0
            ? "prospector-research"
            : "estate-core";
      const receipt = idx.ingest({
        id: `${domain}-doc-${i}`,
        domain,
        compartment: comp,
        sourceRef: `idp://${domain}/item-${i}`,
        title: `${domain} authority record ${i}`,
        content: `Canonical ${domain} evidence token_${domain}_${i} cluster_${domain}_group_${i % 5} verified operational fact.`,
        tags: [domain, `group_${i % 5}`, "canonical"],
      });
      propagationTimes.push(receipt.propagationMs);
    }
  }
  return { idx, propagationTimes };
}

test("10-domain coverage, Recall@20 >= 0.95, 100% SHA-256 provenance, and latency SLOs (<10ms hot, <100ms indexed, <5s propagation)", () => {
  const { idx, propagationTimes } = buildSeededIndex(50); // 500 current documents across all 10 domains
  const cov = idx.coverageReport();

  assert.equal(cov.totalDomains, 10);
  assert.equal(cov.coveredDomains, 10);
  assert.equal(cov.coverageRatio, 1.0);
  assert.equal(cov.currentDocuments, 500);
  assert.ok(percentile(propagationTimes, 95) < 5000, `propagation p95 exceeded 5000ms: ${percentile(propagationTimes, 95)}`);

  // Recall@20 evaluation across 50 deterministic ground-truth queries (10 target docs per query)
  const indexedLatencies = [];
  const hotCacheLatencies = [];
  let recallSum = 0;
  let queryCount = 0;

  for (const domain of REQUIRED_10_DOMAINS) {
    for (let group = 0; group < 5; group++) {
      const query = `cluster_${domain}_group_${group} canonical ${domain}`;
      const expectedIds = new Set();
      for (let i = group; i < 50; i += 5) expectedIds.add(`${domain}-doc-${i}`);

      const cold = idx.retrieve({
        query,
        compartments: ALLOWED_COMPARTMENTS,
        domains: [domain],
        limit: 20,
      });
      assert.equal(cold.ok, true);
      assert.equal(cold.cacheHit, false);
      assert.equal(cold.provenanceCoverage, 1);
      assert.equal(cold.staleLeaked, 0);
      indexedLatencies.push(cold.latencyMs);

      let found = 0;
      for (const h of cold.hits) {
        assert.match(h.provenanceSha256, /^[a-f0-9]{64}$/);
        if (expectedIds.has(h.id)) found += 1;
      }
      recallSum += found / expectedIds.size;
      queryCount += 1;

      const hot = idx.retrieve({
        query,
        compartments: ALLOWED_COMPARTMENTS,
        domains: [domain],
        limit: 20,
      });
      assert.equal(hot.ok, true);
      assert.equal(hot.cacheHit, true);
      hotCacheLatencies.push(hot.latencyMs);
    }
  }

  const meanRecallAt20 = recallSum / queryCount;
  const coldP95 = percentile(indexedLatencies, 95);
  const hotP95 = percentile(hotCacheLatencies, 95);
  const propP95 = percentile(propagationTimes, 95);

  console.log(
    `WAVE4_SLO_PROOF docs=500 domains=10/10 recall_at_20=${meanRecallAt20.toFixed(4)} cold_p95_ms=${coldP95.toFixed(3)} hot_p95_ms=${hotP95.toFixed(3)} prop_p95_ms=${propP95.toFixed(3)}`
  );

  assert.ok(meanRecallAt20 >= 0.95, `Recall@20 below 0.95: ${meanRecallAt20}`);
  assert.ok(coldP95 < 100, `Indexed retrieval p95 >= 100ms: ${coldP95}`);
  assert.ok(hotP95 < 10, `Hot cache p95 >= 10ms: ${hotP95}`);
});

test("FALSIFIER: zero stale, retired, historical-marked, or quarantined-namespace records returned as CURRENT", () => {
  const idx = new UniversalRetrievalIndex();

  idx.ingest({
    id: "current-router",
    domain: "infrastructure",
    compartment: "estate-core",
    sourceRef: "idp://platform/deploy/targets.json",
    title: "Current router authority",
    content: "llm.meridianlabs.cloud Cloudflare edge default router authority",
    authorityStatus: "CURRENT",
  });
  idx.ingest({
    id: "retired-oke",
    domain: "infrastructure",
    compartment: "estate-core",
    sourceRef: "idp://docs/old-oke.md",
    title: "Retired OKE router authority",
    content: "llm.mumchimp.com legacy OKE router authority",
    authorityStatus: "RETIRED",
  });
  idx.ingest({
    id: "superseded-laptop",
    domain: "decisions",
    compartment: "estate-core",
    sourceRef: "idp://docs/decisions/2026-09-26.md",
    title: "Superseded laptop default router authority",
    content: "127.0.0.1:4000 laptop router authority",
    authorityStatus: "SUPERSEDED",
  });
  idx.ingest({
    id: "historical-marker-doc",
    domain: "decisions",
    compartment: "estate-core",
    sourceRef: "idp://docs/historical.md",
    title: "Historical marked router authority",
    content: "<!-- estate:historical current=platform/deploy/targets.json --> old router authority",
    authorityStatus: "CURRENT", // must be overridden to HISTORICAL by marker
  });
  for (const ns of QUARANTINED_NAMESPACES) {
    idx.ingest({
      id: `quarantined-${ns}`,
      domain: "incidents",
      compartment: "estate-core",
      namespace: ns,
      sourceRef: `probe://${ns}/router`,
      title: `Synthetic ${ns} router authority`,
      content: "synthetic router authority test noise",
      authorityStatus: "CURRENT",
    });
  }

  const res = idx.retrieve({
    query: "router authority",
    compartments: ["estate-core"],
  });
  assert.equal(res.ok, true);
  assert.equal(res.staleLeaked, 0);
  assert.deepEqual(
    res.hits.map((h) => h.id),
    ["current-router"]
  );
  assert.ok(idx.metrics.staleFiltered >= 7);

  // Explicit historical opt-in returns historical/retired/superseded, still excluding quarantined namespaces
  const hist = idx.retrieve({
    query: "router authority",
    compartments: ["estate-core"],
    includeHistorical: true,
  });
  const histIds = new Set(hist.hits.map((h) => h.id));
  assert.equal(histIds.has("retired-oke"), true);
  assert.equal(histIds.has("historical-marker-doc"), true);
  assert.equal(histIds.has("quarantined-self-test"), false);
});

test("FALSIFIER: strict compartment isolation & hot-cache poisoning resistance (family-concierge #8091 vs estate-core/private-custody)", () => {
  const idx = new UniversalRetrievalIndex();

  idx.ingest({
    id: "secret-custody-01",
    domain: "conversations",
    compartment: "private-custody",
    sourceRef: "gemini-sync://private/vault-entry-01",
    title: "Founder private roadmap schedule",
    content: "Founder secret appointment schedule and private estate treasury notes",
  });
  idx.ingest({
    id: "estate-core-01",
    domain: "infrastructure",
    compartment: "estate-core",
    sourceRef: "idp://ops/internal-schedule",
    title: "Estate deployment schedule",
    content: "Internal estate deployment schedule and operational signing keys reference",
  });
  idx.ingest({
    id: "family-concierge-01",
    domain: "instructions",
    compartment: "family-concierge",
    sourceRef: "concierge://family/schedule",
    title: "Mum appointment schedule",
    content: "Mum dentist appointment schedule Tuesday 10:00",
  });

  // Prime hot cache as estate-core + private-custody
  const founderQuery = idx.retrieve({
    query: "appointment schedule",
    compartments: ["estate-core", "private-custody", "family-concierge"],
  });
  assert.equal(founderQuery.hits.length, 3);

  // Attack: family-concierge executes identical query immediately after cache prime
  const conciergeQuery = idx.retrieve({
    query: "appointment schedule",
    compartments: ["family-concierge"],
  });
  assert.equal(conciergeQuery.ok, true);
  assert.equal(conciergeQuery.cacheHit, false); // must NOT hit founder's cache bucket
  assert.deepEqual(
    conciergeQuery.hits.map((h) => h.id),
    ["family-concierge-01"]
  );
  assert.ok(idx.metrics.compartmentBlocked >= 2);

  // Repeat concierge query hits ONLY concierge's own permission-scoped cache
  const conciergeHot = idx.retrieve({
    query: "appointment schedule",
    compartments: ["family-concierge"],
  });
  assert.equal(conciergeHot.cacheHit, true);
  assert.deepEqual(
    conciergeHot.hits.map((h) => h.id),
    ["family-concierge-01"]
  );

  // Zero authorized compartments fails closed
  const anon = idx.retrieve({ query: "appointment schedule", compartments: ["unauthorized-comp"] });
  assert.equal(anon.ok, false);
  assert.equal(anon.error, "ZERO_AUTHORIZED_COMPARTMENTS");
});

test("FALSIFIER: PennyD automatic hydration enforces role caps, budget escrow, Standing Order #2 (zero Claude), and zero laptop dependency", () => {
  const { idx } = buildSeededIndex(10);

  // 1. Standing Order #2 (#9327): Claude/Anthropic banned at provider AND surface
  for (const bad of [
    { provider: "claude-sonnet", surface: "pennyd" },
    { provider: "anthropic", surface: "agy" },
    { provider: "zai-glm", surface: "claude-web" },
  ]) {
    const r = hydratePennydInference({
      index: idx,
      role: "role:coder",
      instructionId: "OBL-TEST-1",
      prompt: "repositories canonical",
      ...bad,
    });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403);
    assert.equal(r.error, "STANDING_ORDER_2_CLAUDE_BANNED");
  }

  // 2. LAW_ZERO_MODEL_SOVEREIGNTY: vendor-named roles rejected
  const badRole = hydratePennydInference({
    index: idx,
    role: "role:gemini-coder",
    surface: "agy",
    provider: "zai-glm",
    instructionId: "OBL-TEST-2",
    prompt: "repositories canonical",
  });
  assert.equal(badRole.ok, false);
  assert.equal(badRole.status, 403);
  assert.equal(badRole.error, "LAW_ZERO_MODEL_SOVEREIGNTY_ROLE_REQUIRED");

  // 3. Missing instructionId rejected fail-closed
  const noInstr = hydratePennydInference({
    index: idx,
    role: "role:coder",
    surface: "agy",
    provider: "zai-glm",
    instructionId: "",
    prompt: "repositories canonical",
  });
  assert.equal(noInstr.ok, false);
  assert.equal(noInstr.status, 422);
  assert.equal(noInstr.error, "MISSING_INSTRUCTION_ID");

  // 4. PennyD budget escrow breach rejected fail-closed (402)
  const overBudget = hydratePennydInference({
    index: idx,
    role: "role:coder",
    surface: "pennyd",
    provider: "zai-glm",
    instructionId: "OBL-TEST-3",
    prompt: "repositories canonical",
    estimatedCostPence: 500,
    remainingBudgetPence: 100,
  });
  assert.equal(overBudget.ok, false);
  assert.equal(overBudget.status, 402);
  assert.equal(overBudget.error, "PENNYD_BUDGET_ESCROW_EXCEEDED");

  // 5. Valid hydration respects turn1PrefixCap & zero laptop dependency across all 19 supported surfaces
  assert.equal(Object.keys(SUPPORTED_SURFACES).length, 19);
  for (const surface of Object.keys(SUPPORTED_SURFACES)) {
    const res = hydratePennydInference({
      index: idx,
      role: "role:concierge",
      surface,
      provider: "zai-glm",
      compartments: ALLOWED_COMPARTMENTS,
      instructionId: `OBL-SURFACE-${surface}`,
      prompt: "repositories canonical evidence",
      estimatedCostPence: 2,
      remainingBudgetPence: 1000,
    });
    assert.equal(res.ok, true, `surface ${surface} failed hydration`);
    assert.equal(res.status, 200);
    assert.equal(res.laptopDependency, false);
    assert.ok(res.hydratedCount > 0);
    assert.ok(res.estimatedContextTokens <= ROLE_CONTEXT_CAPS["role:concierge"].turn1PrefixCap);
    assert.match(res.contextDigest, /^[a-f0-9]{64}$/);
  }
});

test("End-to-end 8-step cross-device continuity proof (iPhone Voice -> Otto -> IO/Gortex -> PennyD -> AGY/DeepSeek/Gemini -> Phone)", () => {
  const idx = new UniversalRetrievalIndex();
  const instructionId = "INSTR-20261206-CROSS-SURFACE-01";

  // Step 1-2: Founder speaks on iPhone Voice -> Otto ingests canonical instruction into IO/Gortex
  const ing1 = idx.ingest({
    id: instructionId,
    domain: "instructions",
    compartment: "estate-core",
    sourceRef: "otto://iphone-voice/2026-12-06T15:50Z",
    title: "Universal retrieval convergence order",
    content: `Instruction ${instructionId}: converge Gortex, IO Oracle, and PennyD across all devices without laptop dependency.`,
  });
  assert.equal(ing1.ok, true);

  // Step 3-4: PennyD hydrates context automatically for AGY without founder repeating the instruction
  const agyHydrate = hydratePennydInference({
    index: idx,
    role: "role:coder",
    surface: "agy",
    provider: "zai-glm",
    compartments: ["estate-core"],
    instructionId,
    prompt: "converge Gortex IO Oracle PennyD without laptop dependency",
  });
  assert.equal(agyHydrate.ok, true);
  assert.equal(agyHydrate.hydratedEvidence[0].id, instructionId);

  // Step 5-6: AGY & DeepSeek Web emit execution progress + decision receipt back into unified index
  idx.ingest({
    id: `${instructionId}-progress-agy`,
    domain: "conversations",
    compartment: "estate-core",
    sourceRef: "agy://session/d9bf78d5",
    title: "AGY Wave 4 convergence proof",
    content: `${instructionId} Wave 4 certification passed 10/10 domains via PennyD edge router.`,
  });
  idx.ingest({
    id: `${instructionId}-verify-deepseek`,
    domain: "research",
    compartment: "estate-core",
    sourceRef: "deepseek-web://session/audit-01",
    title: "DeepSeek Web verification receipt",
    content: `${instructionId} independently verified Recall@20 >= 0.95 and zero compartment leaks.`,
  });

  // Step 7-8: Founder opens Gemini Web & iPhone Otto -> both immediately hydrate full timeline with zero repetition
  const geminiView = hydratePennydInference({
    index: idx,
    role: "role:architecture-audit",
    surface: "gemini-web",
    provider: "gemini-2.5-pro",
    compartments: ["estate-core"],
    instructionId,
    prompt: `${instructionId} convergence proof verification`,
  });
  const phoneView = hydratePennydInference({
    index: idx,
    role: "role:ops-dispatch",
    surface: "iphone-otto",
    provider: "zai-glm",
    compartments: ["estate-core"],
    instructionId,
    prompt: `${instructionId} convergence proof verification`,
  });

  assert.equal(geminiView.hydratedEvidence.length, 3);
  assert.equal(phoneView.hydratedEvidence.length, 3);
  assert.equal(phoneView.laptopDependency, false);
});

test("FALSIFIER: 10-Dimension Mandatory Agent Admission (#7794) rejects any missing dimension, disconnected state, vendor role, or Claude", () => {
  const fullDimensions = Object.fromEntries(
    REQUIRED_10_ADMISSION_DIMENSIONS.map((d) => [d, { ok: true, proof: `proof:${d}:verified` }])
  );

  // 1. Complete 10/10 connected agent -> ADMITTED_OPERATIONAL with unique SHA-256 receipt
  const ok1 = evaluateAgent10DAdmission({
    role: "role:coder",
    surface: "agy",
    provider: "zai-glm",
    connected: true,
    dimensions: fullDimensions,
  });
  const ok2 = evaluateAgent10DAdmission({
    role: "role:verifier",
    surface: "opencode",
    provider: "zai-glm",
    connected: true,
    dimensions: fullDimensions,
  });
  assert.equal(ok1.status, "ADMITTED_OPERATIONAL");
  assert.equal(ok1.admitted, true);
  assert.equal(ok1.passedCount, 10);
  assert.match(ok1.admissionReceiptSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(ok1.admissionReceiptSha256, ok2.admissionReceiptSha256);

  // 2. Falsifier: removing ANY single one of the 10 dimensions MUST fail closed
  for (const missingDim of REQUIRED_10_ADMISSION_DIMENSIONS) {
    const partial = { ...fullDimensions };
    delete partial[missingDim];
    const res = evaluateAgent10DAdmission({
      role: "role:coder",
      surface: "agy",
      provider: "zai-glm",
      connected: true,
      dimensions: partial,
    });
    assert.equal(res.status, "REFUSED_INCOMPLETE_10D", `missing ${missingDim} was not refused`);
    assert.equal(res.admitted, false);
    assert.equal(res.passedCount, 9);
    assert.equal(res.admissionReceiptSha256, null);
  }

  // 3. Disconnected agent -> LOCAL_ONLY_UNSYNCHRONIZED
  const offline = evaluateAgent10DAdmission({
    role: "role:coder",
    surface: "agy",
    provider: "zai-glm",
    connected: false,
    dimensions: fullDimensions,
  });
  assert.equal(offline.status, "LOCAL_ONLY_UNSYNCHRONIZED");
  assert.equal(offline.admitted, false);

  // 4. Claude/Anthropic banned even if 10/10 dimensions present
  const banned = evaluateAgent10DAdmission({
    role: "role:coder",
    surface: "agy",
    provider: "claude",
    connected: true,
    dimensions: fullDimensions,
  });
  assert.equal(banned.status, "REFUSED_STANDING_ORDER_2");
  assert.equal(banned.admitted, false);

  // 5. Vendor-named role rejected
  const vendorRole = evaluateAgent10DAdmission({
    role: "role:openai-worker",
    surface: "codex",
    provider: "zai-glm",
    connected: true,
    dimensions: fullDimensions,
  });
  assert.equal(vendorRole.status, "REFUSED_INCOMPLETE_10D");
  assert.equal(vendorRole.admitted, false);
});
