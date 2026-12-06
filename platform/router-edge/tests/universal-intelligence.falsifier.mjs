import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildIntelligenceContract,
  COMPARTMENTS,
  computePermissionScopedCacheKey,
  evaluateAgentAdmission,
  extractIntelligenceHeaders,
  hydrateInferenceContext,
  isCacheableRequest,
  isScopePermittedForCompartment,
  lookupSurface,
  MANDATORY_ADMISSION_DIMENSIONS,
  PermissionScopedCache,
  UNIVERSAL_SURFACES,
} from "../src/universal-intelligence.mjs";

function makeValidDescriptor(overrides = {}) {
  return {
    surface: "legion",
    principal: "role:coder",
    compartment: COMPARTMENTS.ESTATE_FLEET,
    requested_scopes: ["estate-fleet", "public"],
    dimensions: {
      identity: "role:coder",
      memory: { store: "one-brain", isolated_local_only: false },
      search: { provider: "gortex", bespoke_search_engine: false },
      reasoning: { io_enabled: true, fitness_aware: true },
      communication: { bus: "synapse" },
      conservation: { wal_enabled: true, custody_target: "turn-custody-wal" },
      execution: { boundary: "estate-tool-gateway", raw_unguarded_shell: false },
      continuity: { instruction_id: "INS-00062" },
      learning: { karma_feedback: true, independent_verifier: true },
      economics: { budget_reserved: true, max_budget_usd: 5.0 },
    },
    ...overrides,
  };
}

test("all 18 universal surfaces (web, mobile, voice, harnesses, fleet, concierge, prospector, pennyd) are registered", () => {
  const required = [
    "chatgpt-web",
    "gemini-web",
    "aistudio",
    "deepseek-web",
    "kimi-web",
    "claude-web",
    "zai-web",
    "agy",
    "opencode",
    "codex",
    "legion",
    "battalion",
    "iphone-android",
    "whatsapp-telegram",
    "phone-voice",
    "pennyd-router",
    "mums-concierge",
    "prospector",
  ];
  assert.equal(UNIVERSAL_SURFACES.length, required.length);
  for (const name of required) {
    const s = lookupSurface(name);
    assert.ok(s, `surface ${name} must be registered`);
    assert.equal(s.requires_wal, true, `surface ${name} must enforce WAL conservation`);
  }
  const contract = buildIntelligenceContract({ size: 0, hits: 0, misses: 0, saved_usd: 0 });
  assert.equal(contract.surface_count, required.length);
  assert.equal(contract.mandatory_admission_dimensions.length, 10);
});

test("10-dimension admission contract accepts a fully compliant agent and rejects EVERY single-dimension ablation", () => {
  const okVerdict = evaluateAgentAdmission(makeValidDescriptor());
  assert.equal(okVerdict.admitted, true);
  assert.equal(okVerdict.score, "10/10");
  assert.equal(okVerdict.missing_dimensions.length, 0);
  assert.equal(okVerdict.violations.length, 0);
  assert.equal(okVerdict.compartment_isolation_ok, true);

  // Adversarial single-dimension ablation: removing ANY 1 of the 10 dimensions MUST fail closed
  for (const dim of MANDATORY_ADMISSION_DIMENSIONS) {
    const mutated = makeValidDescriptor();
    delete mutated.dimensions[dim.id];
    const verdict = evaluateAgentAdmission(mutated);
    assert.equal(verdict.admitted, false, `missing dimension ${dim.id} must be refused`);
    assert.ok(verdict.missing_dimensions.includes(dim.id), `missing_dimensions must name ${dim.id}`);
    assert.equal(verdict.score, "9/10");
  }
});

test("SOLOMON S3 & architectural non-duplication falsifiers reject vendor names, bespoke search, local-only DB, and raw shell", () => {
  const vendorPrincipal = evaluateAgentAdmission(makeValidDescriptor({ principal: "claude-coder-1" }));
  assert.equal(vendorPrincipal.admitted, false);
  assert.ok(vendorPrincipal.violations.some((v) => v.includes("vendor_named_principal_forbidden_solomon_s3")));

  const duplicateSearch = evaluateAgentAdmission(
    makeValidDescriptor({
      dimensions: {
        ...makeValidDescriptor().dimensions,
        search: { provider: "gortex", bespoke_search_engine: true },
      },
    })
  );
  assert.equal(duplicateSearch.admitted, false);
  assert.ok(duplicateSearch.violations.includes("search:duplicate_search_engine_forbidden"));

  const isolatedMemory = evaluateAgentAdmission(
    makeValidDescriptor({
      dimensions: {
        ...makeValidDescriptor().dimensions,
        memory: { store: "one-brain", isolated_local_only: true },
      },
    })
  );
  assert.equal(isolatedMemory.admitted, false);
  assert.ok(isolatedMemory.violations.includes("memory:isolated_local_memory_db_forbidden"));

  const rawShell = evaluateAgentAdmission(
    makeValidDescriptor({
      dimensions: {
        ...makeValidDescriptor().dimensions,
        execution: { boundary: "intent-yaml", raw_unguarded_shell: true },
      },
    })
  );
  assert.equal(rawShell.admitted, false);
  assert.ok(rawShell.violations.includes("execution:raw_unguarded_shell_forbidden"));
});

test("Mum's Concierge compartment isolation fails closed on any attempt to access founder, estate-fleet, or secret scopes", () => {
  assert.equal(isScopePermittedForCompartment(COMPARTMENTS.FAMILY_CONCIERGE, "family-concierge"), true);
  assert.equal(isScopePermittedForCompartment(COMPARTMENTS.FAMILY_CONCIERGE, "public"), true);
  for (const forbidden of ["founder", "estate-fleet", "commercial-prospector", "secrets", "infrastructure", "admin"]) {
    assert.equal(
      isScopePermittedForCompartment(COMPARTMENTS.FAMILY_CONCIERGE, forbidden),
      false,
      `family-concierge must NEVER be permitted scope ${forbidden}`
    );
  }

  // Attempting to register mums-concierge under founder compartment MUST fail closed
  const escalated = evaluateAgentAdmission(
    makeValidDescriptor({
      surface: "mums-concierge",
      compartment: COMPARTMENTS.FOUNDER,
      requested_scopes: ["founder"],
    })
  );
  assert.equal(escalated.admitted, false);
  assert.equal(escalated.compartment_isolation_ok, false);
  assert.ok(escalated.violations.some((v) => v.includes("compartment_escalation")));

  // Attempting to pass cross-compartment request headers MUST trigger compartment_violation
  const badHeaders = extractIntelligenceHeaders({
    "x-meridian-surface": "mums-concierge",
    "x-meridian-compartment": "family-concierge",
    "x-meridian-context-scope": "founder",
  });
  assert.ok(badHeaders.compartment_violation?.includes("cross_compartment_scope_refused"));
});

test("automatic context hydration injects compartment-safe Gortex/IO snippets, drops cross-compartment leaks, and enforces token ceiling", async () => {
  const familyHeaders = extractIntelligenceHeaders({
    "x-meridian-surface": "mums-concierge",
    "x-meridian-compartment": "family-concierge",
    "x-meridian-principal": "role:concierge",
    "x-meridian-instruction-id": "INS-00062",
  });
  assert.equal(familyHeaders.compartment_violation, null);

  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        snippets: [
          { source: "gortex/secrets", compartment: "founder", text: "TOP_SECRET_FOUNDER_KEY_MATERIAL" },
          { source: "gortex/infra", compartment: "estate-fleet", text: "INTERNAL_INFRA_TOPOLOGY" },
          { source: "gortex/family", compartment: "family-concierge", text: "School pickup is at 15:30 on Tuesday." },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );

  const result = await hydrateInferenceContext({
    messages: [{ role: "user", content: "What time is school pickup?" }],
    intelHeaders: familyHeaders,
    contextUrl: "https://context.internal/v1/query",
    maxHydrationTokens: 256,
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.hydrated, true);
  assert.equal(result.snippets_applied, 1);
  assert.equal(result.dropped_cross_compartment, 2);
  const injected = result.messages[0].content;
  assert.ok(injected.includes("School pickup is at 15:30"), "permitted family snippet must be hydrated");
  assert.ok(!injected.includes("TOP_SECRET_FOUNDER_KEY_MATERIAL"), "founder snippet must NEVER leak to family-concierge");
  assert.ok(!injected.includes("INTERNAL_INFRA_TOPOLOGY"), "estate-fleet snippet must NEVER leak to family-concierge");
  assert.ok(result.context_tokens <= 300, "hydrated context must stay within token ceiling");

  // Degraded provider timeout must not crash auto mode, but must fail closed in required mode
  const timeoutFetch = async () => {
    const e = new Error("timed out");
    e.name = "TimeoutError";
    throw e;
  };
  const autoRes = await hydrateInferenceContext({
    messages: [{ role: "user", content: "hello" }],
    intelHeaders: { ...familyHeaders, hydrate_mode: "auto" },
    contextUrl: "https://context.internal/v1/query",
    fetchImpl: timeoutFetch,
  });
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.status, "degraded_timeout");

  const reqRes = await hydrateInferenceContext({
    messages: [{ role: "user", content: "hello" }],
    intelHeaders: { ...familyHeaders, hydrate_mode: "required" },
    contextUrl: "https://context.internal/v1/query",
    fetchImpl: timeoutFetch,
  });
  assert.equal(reqRes.ok, false);
  assert.equal(reqRes.status, "degraded_timeout");
});

test("permission-scoped exact-match cache prevents cross-compartment hits even on byte-identical prompts", async () => {
  const cache = new PermissionScopedCache({ maxEntries: 8, ttlMs: 60_000 });
  const messages = [{ role: "user", content: "What is the current status?" }];

  const founderKey = await computePermissionScopedCacheKey({
    compartment: COMPARTMENTS.FOUNDER,
    principalScope: "founder",
    role: "role:coder",
    messages,
    temperature: 0,
  });
  const familyKey = await computePermissionScopedCacheKey({
    compartment: COMPARTMENTS.FAMILY_CONCIERGE,
    principalScope: "family-concierge",
    role: "role:coder",
    messages,
    temperature: 0,
  });

  assert.notEqual(founderKey, familyKey, "identical prompts in different compartments must produce distinct keys");

  cache.set(
    founderKey,
    {
      compartment: COMPARTMENTS.FOUNDER,
      bodyText: JSON.stringify({ choices: [{ message: { content: "FOUNDER_ONLY_ANSWER" } }] }),
      backendId: "deepseek-v4-pro",
      role: "role:coder",
      estimatedUsd: 0.0025,
    },
    1000
  );

  // Same compartment hits cleanly and records cost saved
  const founderHit = cache.get(founderKey, COMPARTMENTS.FOUNDER, 2000);
  assert.ok(founderHit);
  assert.ok(founderHit.bodyText.includes("FOUNDER_ONLY_ANSWER"));
  assert.equal(cache.stats().hits, 1);
  assert.equal(cache.stats().saved_usd, 0.0025);

  // Cross-compartment lookup using familyKey OR even stolen founderKey MUST miss
  assert.equal(cache.get(familyKey, COMPARTMENTS.FAMILY_CONCIERGE, 2000), null);
  assert.equal(cache.get(founderKey, COMPARTMENTS.FAMILY_CONCIERGE, 2000), null);

  // Streaming, high-temperature, and bypass requests must not be cached
  assert.equal(isCacheableRequest({ stream: true, messages }, { cache_mode: "prefer" }), false);
  assert.equal(isCacheableRequest({ temperature: 0.9, messages }, { cache_mode: "prefer" }), false);
  assert.equal(isCacheableRequest({ temperature: 0, messages }, { cache_mode: "bypass" }), false);
  assert.equal(isCacheableRequest({ temperature: 0, messages }, { cache_mode: "prefer" }), true);
});
