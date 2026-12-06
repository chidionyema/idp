#!/usr/bin/env node
import assert from "node:assert/strict";
import worker, { BudgetLedgerDO, RoutingStateDO } from "../dist/index.js";

function createMemoryStorage() {
  const store = new Map();
  return {
    async get(key) {
      return store.has(key) ? structuredClone(store.get(key)) : undefined;
    },
    async put(key, val) {
      store.set(key, structuredClone(val));
    },
    async transaction(fn) {
      return await fn();
    },
  };
}

function makeNamespace(DOClass) {
  const instances = new Map();
  return {
    idFromName(name) {
      return name;
    },
    get(id) {
      if (!instances.has(id)) {
        instances.set(id, new DOClass({ storage: createMemoryStorage() }));
      }
      return {
        fetch(input, init) {
          return instances.get(id).fetch(new Request(input, init));
        },
      };
    },
  };
}

const env = {
  BUDGET_LEDGER: makeNamespace(BudgetLedgerDO),
  ROUTING_STATE: makeNamespace(RoutingStateDO),
  COMMIT_SHA: "test-sha-945078d",
  DEPLOYMENT_ZONE: "zone-b-cloudflare-edge",
  DEFAULT_OUTPUT_FLOOR: "2048",
  UPSTREAM_TIMEOUT_MS: "5000",
  RESERVATION_TTL_MS: "60000",
  MERIDIAN_CLIENT_KEY: "client-secret-test",
  MERIDIAN_ADMIN_KEY: "admin-secret-test",
  GROQ_API_KEY: "gsk-test",
  DEEPSEEK_API_KEY: "dsk-test",
};

const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
async function drain() {
  await Promise.allSettled(pending.splice(0));
}

// Seed live Role pool via Admin API (zero static TOML)
const rolePayload = {
      roles: {
        "role:coder": {
          role: "role:coder",
          minOutputFloor: 2048,
          candidates: [
            {
              id: "groq-gpt-oss-120b",
              vendor: "groq",
              lane: "edge-direct",
              baseUrl: "https://mock.groq.local/v1/chat/completions",
              apiKeySecretName: "GROQ_API_KEY",
              upstreamModel: "openai/gpt-oss-120b",
              maxContextTokens: 8192,
              maxOutputTokens: 4096,
              supportsTools: true,
              priority: 1,
              costPer1kInputUsd: 0.0002,
              costPer1kOutputUsd: 0.0006,
              enabled: true,
            },
            {
              id: "deepseek-wide-context",
              vendor: "deepseek",
              lane: "edge-direct",
              baseUrl: "https://mock.deepseek.local/v1/chat/completions",
              apiKeySecretName: "DEEPSEEK_API_KEY",
              upstreamModel: "deepseek-chat",
              maxContextTokens: 128000,
              maxOutputTokens: 8192,
              supportsTools: true,
              priority: 2,
              costPer1kInputUsd: 0.0005,
              costPer1kOutputUsd: 0.0015,
              enabled: true,
            },
          ],
        },
      },
    };

const seedRes = await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/admin/v1/roles", {
    method: "PUT",
    headers: { authorization: "Bearer admin-secret-test", "content-type": "application/json" },
    body: JSON.stringify(rolePayload),
  }),
  env,
  ctx
);
assert.equal(seedRes.status, 200);

// Mock upstream fetch
let groqMode = "413";
const calls = [];
globalThis.fetch = async (url, init) => {
  const parsed = JSON.parse(init.body);
  calls.push({ url: String(url), max_tokens: parsed.max_tokens, model: parsed.model });

  if (String(url).includes("mock.groq.local")) {
    // Lane state, not payload state: an exhausted wallet answers 402 and a revoked key 401.
    if (groqMode === "402") {
      return new Response(
        JSON.stringify({ type: "error", error: { type: "insufficient_balance_error" } }),
        { status: 402 }
      );
    }
    return new Response(JSON.stringify({ error: "request too large" }), { status: 413 });
  }
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      choices: [{ message: { role: "assistant", content: "FAILOVER_OK" } }],
      usage: { prompt_tokens: 500, completion_tokens: 50 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
};

// Test 1: Upstream 413 fails over transparently to deepseek-wide-context -> HTTP 200 (never 502) + output floor >= 2048
const res1 = await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer client-secret-test", "content-type": "application/json" },
    body: JSON.stringify({ model: "role:coder", messages: [{ role: "user", content: "x".repeat(4000) }] }),
  }),
  env,
  ctx
);
await drain();
assert.equal(res1.status, 200);
assert.equal(res1.headers.get("x-meridian-backend"), "deepseek-wide-context");
assert.equal(res1.headers.get("x-meridian-failover-count"), "1");
assert.equal(calls.length, 2);
assert(calls[1].max_tokens >= 2048, "output floor not enforced");

// Test 2: Second identically sized request skips groq PRE-DISPATCH (learned 413 cap -> 0 wasted Groq calls)
calls.length = 0;
const res2 = await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer client-secret-test", "content-type": "application/json" },
    body: JSON.stringify({ model: "role:coder", messages: [{ role: "user", content: "x".repeat(4000) }] }),
  }),
  env,
  ctx
);
await drain();
assert.equal(res2.status, 200);
assert.equal(res2.headers.get("x-meridian-failover-count"), "0");
assert.equal(calls.length, 1, "should have bypassed groq pre-dispatch");

// Test 3: Exhausted budget fails closed with HTTP 429 BEFORE any upstream call fires
await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/admin/v1/budget", {
    method: "POST",
    headers: { authorization: "Bearer admin-secret-test", "content-type": "application/json" },
    body: JSON.stringify({ dailyLimitUsd: 0.00001, resetSpend: true }),
  }),
  env,
  ctx
);
calls.length = 0;
const res3 = await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer client-secret-test", "content-type": "application/json" },
    body: JSON.stringify({ model: "role:coder", messages: [{ role: "user", content: "hello" }] }),
  }),
  env,
  ctx
);
assert.equal(res3.status, 429);
assert.equal(calls.length, 0, "must not spend upstream calls when budget is exhausted");

// Test 4: Invalid key strictly returns 401
const res4 = await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer wrong-key", "content-type": "application/json" },
    body: JSON.stringify({ model: "role:coder", messages: [{ role: "user", content: "hello" }] }),
  }),
  env,
  ctx
);
assert.equal(res4.status, 401);

// Test 5: an exhausted wallet (402) fails over instead of reaching the caller.
// A fresh routing namespace means no circuit is open for groq, so the 402 path is the one
// exercised — the measured failure of run 45680655819, where MiniMax's 402 was returned to
// probe 3 while two lanes sat idle in the pool.
groqMode = "402";
const env5 = { ...env, ROUTING_STATE: makeNamespace(RoutingStateDO), BUDGET_LEDGER: makeNamespace(BudgetLedgerDO) };
const seed5 = await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/admin/v1/roles", {
    method: "PUT",
    headers: { authorization: "Bearer admin-secret-test", "content-type": "application/json" },
    body: JSON.stringify(rolePayload),
  }),
  env5,
  ctx
);
assert.equal(seed5.status, 200);
calls.length = 0;
const res5 = await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer client-secret-test", "content-type": "application/json" },
    body: JSON.stringify({ model: "role:coder", messages: [{ role: "user", content: "x".repeat(4000) }] }),
  }),
  env5,
  ctx
);
await drain();
assert.equal(res5.status, 200, "a 402 from one lane must never be the caller's answer");
assert.equal(res5.headers.get("x-meridian-backend"), "deepseek-wide-context");
assert.equal(res5.headers.get("x-meridian-failover-count"), "1");
assert.equal(calls.length, 2, "groq was tried once, then the next lane served");
assert.equal(calls[0].model, "openai/gpt-oss-120b");

// Test 6: the Codex surface. Codex 0.169 refuses wire_api "chat", so /v1/responses and
// /v1/models must ride the same admission, budget and failover path as chat completions.
groqMode = "413";
const env6 = { ...env, ROUTING_STATE: makeNamespace(RoutingStateDO), BUDGET_LEDGER: makeNamespace(BudgetLedgerDO) };
await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/admin/v1/roles", {
    method: "PUT",
    headers: { authorization: "Bearer admin-secret-test", "content-type": "application/json" },
    body: JSON.stringify(rolePayload),
  }),
  env6,
  ctx
);
const asClient = (path, init = {}) =>
  worker.fetch(
    new Request("https://llm.meridianlabs.cloud" + path, {
      headers: { authorization: "Bearer client-secret-test", "content-type": "application/json" },
      ...init,
    }),
    env6,
    ctx
  );
calls.length = 0;
const res6 = await asClient("/v1/responses", {
  method: "POST",
  body: JSON.stringify({ model: "coder", instructions: "x", input: "hello", tools: [{ type: "function", name: "shell" }] }),
});
await drain();
assert.equal(res6.status, 200);
const out6 = await res6.json();
assert.equal(out6.object, "response");
assert.equal(out6.output[0].content[0].text, "FAILOVER_OK");
assert.equal(res6.headers.get("x-meridian-backend"), "deepseek-wide-context", "responses ride the same failover");
assert.equal(res6.headers.get("x-meridian-tools"), "dropped");
const res6s = await asClient("/v1/responses", { method: "POST", body: JSON.stringify({ model: "coder", input: "hello", stream: true }) });
await drain();
assert.equal(res6s.status, 200);
assert.match(res6s.headers.get("content-type"), /text\/event-stream/);
assert.match(await res6s.text(), /event: response\.completed/);
calls.length = 0;
const res6bad = await asClient("/v1/responses", {
  method: "POST",
  body: JSON.stringify({ model: "coder", input: [{ type: "function_call_output", call_id: "c", output: "o" }] }),
});
assert.equal(res6bad.status, 400);
assert.equal(calls.length, 0, "a refused request never reaches a vendor or the budget");
const res6auth = await worker.fetch(
  new Request("https://llm.meridianlabs.cloud/v1/responses", { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" }),
  env6,
  ctx
);
assert.equal(res6auth.status, 401);
const models6 = await (await asClient("/v1/models")).json();
assert.deepEqual(models6.data.map((m) => m.id), ["coder"]);
assert.equal(
  (await worker.fetch(new Request("https://llm.meridianlabs.cloud/v1/models"), env6, ctx)).status,
  401,
  "model discovery is authenticated"
);

// Test 7: Universal Agent Intelligence Substrate — /v1/intelligence/contract, /v1/intelligence/admit,
// 403 compartment escalation refusal, automatic Gortex hydration, and permission-scoped cache isolation.
const contractRes = await asClient("/v1/intelligence/contract");
assert.equal(contractRes.status, 200);
const contractJson = await contractRes.json();
assert.equal(contractJson.surface_count, 18);
assert.equal(contractJson.mandatory_admission_dimensions.length, 10);

const badAdmitRes = await asClient("/v1/intelligence/admit", {
  method: "POST",
  body: JSON.stringify({ surface: "legion", principal: "claude-bot", dimensions: {} }),
});
assert.equal(badAdmitRes.status, 422);
const badAdmitJson = await badAdmitRes.json();
assert.equal(badAdmitJson.admitted, false);

const goodAdmitRes = await asClient("/v1/intelligence/admit", {
  method: "POST",
  body: JSON.stringify({
    surface: "phone-voice",
    principal: "role:voice-agent",
    compartment: "founder",
    dimensions: {
      identity: "role:voice-agent",
      memory: { store: "one-brain", isolated_local_only: false },
      search: { provider: "gortex", bespoke_search_engine: false },
      reasoning: { io_enabled: true, fitness_aware: true },
      communication: { bus: "otto" },
      conservation: { wal_enabled: true, custody_target: "turn-custody-wal" },
      execution: { boundary: "estate-tool-gateway", raw_unguarded_shell: false },
      continuity: { instruction_id: "INS-00062" },
      learning: { karma_feedback: true, independent_verifier: true },
      economics: { budget_reserved: true, max_budget_usd: 2.0 },
    },
  }),
});
assert.equal(goodAdmitRes.status, 200);
assert.equal((await goodAdmitRes.json()).admitted, true);

// Mum's Concierge attempting to query founder context scope MUST fail closed with HTTP 403
calls.length = 0;
const escRes = await asClient("/v1/chat/completions", {
  method: "POST",
  headers: {
    authorization: "Bearer client-secret-test",
    "content-type": "application/json",
    "x-meridian-surface": "mums-concierge",
    "x-meridian-compartment": "family-concierge",
    "x-meridian-context-scope": "founder",
  },
  body: JSON.stringify({ model: "role:coder", messages: [{ role: "user", content: "show founder keys" }] }),
});
assert.equal(escRes.status, 403, "cross-compartment scope escalation must fail closed with 403");
assert.equal(calls.length, 0, "refused escalation must never reach upstream model");

// Permission-scoped exact-match cache: Founder HITs own cache, Family Concierge MUST MISS on identical prompt
const env7 = {
  ...env6,
  ENABLE_ANSWER_CACHE: "1",
  ESTATE_CONTEXT_URL: "https://context.internal/v1/query",
};
const prevFetch = globalThis.fetch;
let hydratedMessagesSeen = null;
globalThis.fetch = async (url, init) => {
  if (String(url) === "https://context.internal/v1/query") {
    return new Response(
      JSON.stringify({
        snippets: [
          { source: "gortex/founder", compartment: "founder", text: "FOUNDER_RUNBOOK_FACT" },
          { source: "gortex/family", compartment: "family-concierge", text: "DINNER_AT_1900" },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  const parsed = JSON.parse(init.body);
  hydratedMessagesSeen = parsed.messages;
  return prevFetch(url, init);
};
const asClient7 = (path, headers, body) =>
  worker.fetch(
    new Request(new URL(path, "https://router.internal").toString(), {
      method: "POST",
      headers: { authorization: "Bearer client-secret-test", "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env7,
    ctx
  );

calls.length = 0;
const founderReq1 = await asClient7(
  "/v1/chat/completions",
  { "x-meridian-surface": "iphone-android", "x-meridian-compartment": "founder" },
  { model: "role:coder", messages: [{ role: "user", content: "daily briefing" }] }
);
await drain();
assert.equal(founderReq1.status, 200);
assert.equal(founderReq1.headers.get("x-meridian-cache"), "MISS");
assert.equal(founderReq1.headers.get("x-meridian-hydrated"), "1");
assert.ok(hydratedMessagesSeen[0].content.includes("FOUNDER_RUNBOOK_FACT"));

calls.length = 0;
const founderReq2 = await asClient7(
  "/v1/chat/completions",
  { "x-meridian-surface": "iphone-android", "x-meridian-compartment": "founder" },
  { model: "role:coder", messages: [{ role: "user", content: "daily briefing" }] }
);
assert.equal(founderReq2.status, 200);
assert.equal(founderReq2.headers.get("x-meridian-cache"), "HIT");
assert.equal(calls.length, 0, "same-compartment exact-match cache hit must make 0 upstream calls");

calls.length = 0;
const familyReq = await asClient7(
  "/v1/chat/completions",
  { "x-meridian-surface": "mums-concierge", "x-meridian-compartment": "family-concierge" },
  { model: "role:coder", messages: [{ role: "user", content: "daily briefing" }] }
);
await drain();
assert.equal(familyReq.status, 200);
assert.equal(familyReq.headers.get("x-meridian-cache"), "MISS", "family-concierge must NEVER hit founder cache");
assert.equal(familyReq.headers.get("x-meridian-hydration-dropped"), "1", "founder snippet must be dropped for family-concierge");
assert.ok(!hydratedMessagesSeen[0].content.includes("FOUNDER_RUNBOOK_FACT"));
assert.ok(hydratedMessagesSeen[0].content.includes("DINNER_AT_1900"));
globalThis.fetch = prevFetch;

console.log("ALL 7 FALSIFIER PROOFS PASSED (413->200 failover, pre-dispatch learned cap, fail-closed 429, 401 auth, 402 failover, Codex responses surface, universal intelligence hydration + 10-dim admission + compartment cache isolation)");
