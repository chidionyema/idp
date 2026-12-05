// Falsifier & Anti-Dilution Regression Suite for Universal Founder Instruction Custody
// (docs/agents/instruction-integrity.md Axioms A1-A5, #8415, AEI Founder Surface).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import {
  CANONICAL_SURFACES,
  compilePromptToScenarios,
  detectDilution,
} from "../src/instruction-custody.mjs";
import { INSTRUCTIONS_PAGE } from "../src/instructions-page.mjs";

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

function memoryState() {
  const m = new Map();
  const storage = {
    async get(k) {
      return m.get(k);
    },
    async put(k, v) {
      m.set(k, structuredClone(v));
    },
    async delete(k) {
      m.delete(k);
    },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async transaction(fn) {
      const snapshot = new Map(m);
      try {
        return await fn(storage);
      } catch (e) {
        m.clear();
        for (const [k, v] of snapshot) m.set(k, v);
        throw e;
      }
    },
    async getAlarm() {
      return null;
    },
    async setAlarm() {},
  };
  return { storage, getWebSockets: () => [], acceptWebSocket() {}, _m: m };
}

function rig(secrets = {}) {
  const read = "read" in secrets ? secrets.read : "r-secret";
  const ingest = "ingest" in secrets ? secrets.ingest : "i-secret";
  const st = memoryState();
  const obj = new EstateLiveStateDO(st, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: read,
    LIVE_STATE_INGEST_TOKEN: ingest,
    COMMIT_SHA: "custody-sha",
  };
  const call = (path, { method = "GET", token, body } = {}) =>
    worker.fetch(
      new Request(`https://live.meridianlabs.cloud${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { call, obj, st };
}

const FOUNDER_LAW_PROMPT =
  "Non-negotiable. Every founder prompt, across every surface and third-party provider, must become a formal instruction with executable Given/When/Then acceptance tests. Each test must trace back to your words. Clarification must preserve every explicit requirement. If two plausible readings would produce different outcomes, the agent must first consult the existing instructions. If the choice remains unresolved, it must ask you one precise question before acting on that choice.";

test("auth fails closed on all /api/instructions/* endpoints", async () => {
  const { call } = rig();
  assert.equal((await call("/api/instructions/summary")).status, 401);
  assert.equal(
    (await call("/api/instructions/intake", { method: "POST", token: "r-secret", body: { prompt: "test prompt" } }))
      .status,
    401,
    "read token MUST NOT write instructions",
  );
  const unprov = rig({ read: undefined, ingest: "" });
  assert.equal((await unprov.call("/api/instructions/summary", { token: "" })).status, 503);
  assert.equal((await unprov.call("/api/instructions/intake", { method: "POST", body: {} })).status, 503);
});

test("arbitrary founder prompt compiles verbatim into traceable Given/When/Then scenarios with honest open gaps", async () => {
  const { call } = rig();
  const res = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: {
      prompt: FOUNDER_LAW_PROMPT,
      surface: "surface:antigravity",
      provider: "google-antigravity",
      actor: "antigravity-gemini",
      session_id: "07677025",
    },
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.instruction.verbatim_text, FOUNDER_LAW_PROMPT);
  assert.equal(body.instruction.status, "FORMALIZED");
  assert.ok(body.instruction.scenarios.length >= 6, `expected >= 6 scenarios, got ${body.instruction.scenarios.length}`);
  for (const sc of body.instruction.scenarios) {
    assert.ok(FOUNDER_LAW_PROMPT.includes(sc.source_quote), `scenario ${sc.id} quote not verbatim in prompt`);
    assert.ok(sc.given.length > 5 && sc.when.length > 5 && sc.then.length > 5);
    assert.equal(sc.status, "PENDING_PRODUCTION_EVIDENCE");
  }
  assert.equal(body.readiness.fully_verified, false);
  assert.equal(body.readiness.missing_production_checks, body.instruction.scenarios.length);

  // Summary must honestly report OPEN_GAPS + unresolved surface coverage (never fake green)
  const sum = await (await call("/api/instructions/summary", { token: "r-secret" })).json();
  assert.equal(sum.verdict, "OPEN_GAPS");
  assert.equal(sum.estate_wide_certified, false);
  assert.equal(sum.surfaces_total, CANONICAL_SURFACES.length);
  assert.equal(sum.unresolved_source_coverage, CANONICAL_SURFACES.length);
  assert.equal(sum.missing_production_checks, body.instruction.scenarios.length);
});

test("anti-dilution regression #1: narrowing 'every surface' to 'enrolled surfaces' is refused 422", async () => {
  const { call } = rig();
  const r = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: {
      prompt: "Every founder prompt across every surface and third-party provider must become a formal instruction.",
      clarified_text: "Capture prompts on enrolled surfaces only.",
      surface: "surface:antigravity",
      provider: "google-antigravity",
    },
  });
  assert.equal(r.status, 422);
  assert.equal((await r.json()).error, "DILUTION_SCOPE_NARROWED");
});

test("anti-dilution regression #2: substituting 'work started' for 'problem solved' is refused 422 at intake and verification", async () => {
  const { call } = rig();
  const badIntake = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: {
      prompt: "The 32MB request error must be problem solved and operational across the estate.",
      clarified_text: "Acceptance: work started and PR opened.",
      surface: "surface:antigravity",
      provider: "google-antigravity",
    },
  });
  assert.equal(badIntake.status, 422);
  assert.equal((await badIntake.json()).error, "DILUTION_OUTCOME_SUBSTITUTED");

  // Also refused when attempting to verify a scenario with proxy evidence ("work started")
  const goodIntake = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: {
      prompt: "The 32MB request error must be problem solved and operational across the estate.",
      surface: "surface:antigravity",
      provider: "google-antigravity",
      actor: "agent-a",
    },
  });
  assert.equal(goodIntake.status, 201);
  const inst = (await goodIntake.json()).instruction;
  const badVerify = await call(
    `/api/instructions/${inst.instruction_id}/scenarios/${inst.scenarios[0].id}/verify`,
    {
      method: "POST",
      token: "i-secret",
      body: {
        verified_by: "independent-auditor",
        receipt_sha256: sha256("proxy"),
        evidence_summary: "work started and PR opened",
      },
    },
  );
  assert.equal(badVerify.status, 422);
  assert.equal((await badVerify.json()).error, "DILUTION_OUTCOME_SUBSTITUTED");
});

test("anti-dilution regression #3: scenario without exact verbatim source_quote is refused 422", async () => {
  const { call } = rig();
  const r = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: {
      prompt: "Every surface must enforce instruction custody.",
      scenarios: [
        {
          id: "sc-fake",
          source_quote: "invented text not in prompt",
          given: "g",
          when: "w",
          then: "t",
        },
      ],
    },
  });
  assert.equal(r.status, 422);
  assert.equal((await r.json()).error, "DILUTION_UNTRACED_SCENARIO");
});

test("precedent-first ambiguity resolution: asks one precise question, blocks until clarified, then auto-resolves future prompts from precedent", async () => {
  const { call } = rig();
  const amb1 = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: {
      prompt: "Deploy this service to shadow first and live production immediately.",
      actor: "agent-a",
      surface: "surface:telegram",
      provider: "telegram",
    },
  });
  assert.equal(amb1.status, 201);
  const b1 = await amb1.json();
  assert.equal(b1.instruction.status, "NEEDS_CLARIFICATION");
  assert.equal(b1.instruction.ambiguity.ambiguous, true);
  assert.ok(b1.instruction.ambiguity.question.endsWith("?"));

  // Verification is refused while ambiguity is unresolved (409)
  const blocked = await call(
    `/api/instructions/${b1.instruction.instruction_id}/scenarios/${b1.instruction.scenarios[0].id}/verify`,
    {
      method: "POST",
      token: "i-secret",
      body: {
        verified_by: "auditor-b",
        receipt_sha256: sha256("x"),
        evidence_summary: "live production verified",
      },
    },
  );
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error, "AMBIGUITY_UNRESOLVED");

  // Founder answers once -> instruction transitions to FORMALIZED
  const clar = await call(`/api/instructions/${b1.instruction.instruction_id}/clarify`, {
    method: "POST",
    token: "i-secret",
    body: { answer: "Deploy to shadow/canary first before promoting", actor: "founder" },
  });
  assert.equal(clar.status, 200);
  assert.equal((await clar.json()).instruction.status, "FORMALIZED");

  // A SECOND ambiguous prompt on the same choice consults existing instructions and auto-resolves from precedent!
  const amb2 = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: {
      prompt: "Publish the worker to staging and live production right now.",
      actor: "agent-c",
      surface: "surface:antigravity",
      provider: "google-antigravity",
    },
  });
  assert.equal(amb2.status, 201);
  const b2 = await amb2.json();
  assert.equal(b2.instruction.status, "FORMALIZED");
  assert.equal(b2.instruction.ambiguity.ambiguous, false);
  assert.equal(
    b2.instruction.clarification_resolution.precedent_instruction_id,
    b1.instruction.instruction_id,
  );
});

test("self-verification refused 403; independent verification transitions instruction to VERIFIED and mirrors snapshot", async () => {
  const { call } = rig();
  const intake = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: {
      prompt: "Expose live health probe on meridianlabs.cloud and verify operational HTTP 200.",
      actor: "agent-alpha",
      surface: "surface:antigravity",
      provider: "google-antigravity",
    },
  });
  const inst = (await intake.json()).instruction;

  // Self-verification MUST fail 403
  const selfV = await call(
    `/api/instructions/${inst.instruction_id}/scenarios/${inst.scenarios[0].id}/verify`,
    {
      method: "POST",
      token: "i-secret",
      body: {
        verified_by: "agent-alpha",
        receipt_sha256: sha256("self"),
        evidence_summary: "operational HTTP 200 verified",
      },
    },
  );
  assert.equal(selfV.status, 403);
  assert.equal((await selfV.json()).error, "SELF_VERIFICATION_FORBIDDEN");

  // Independent verifier verifies every scenario -> instruction becomes VERIFIED
  let last;
  for (const sc of inst.scenarios) {
    last = await call(`/api/instructions/${inst.instruction_id}/scenarios/${sc.id}/verify`, {
      method: "POST",
      token: "i-secret",
      body: {
        verified_by: "independent-prod-verifier",
        receipt_sha256: sha256(`prod:${sc.id}`),
        evidence_summary: "operational HTTP 200 verified live in production",
        production_evidence_url: "https://live.meridianlabs.cloud/health",
      },
    });
    assert.equal(last.status, 200);
  }
  const finalBody = await last.json();
  assert.equal(finalBody.instruction.status, "VERIFIED");
  assert.equal(finalBody.readiness.fully_verified, true);
  assert.equal(finalBody.readiness.missing_production_checks, 0);

  // Mirrors into ONE main EstateLiveStateDO snapshot
  const snap = await (await call("/snapshot", { token: "r-secret" })).json();
  assert.equal(snap.subjects["instruction-custody:summary"].status, "DIRECT");
  assert.equal(snap.subjects["instruction-custody:summary"].value.instructions_verified, 1);
});

test("surface coverage gate refuses fake ENFORCED without door + receipt and certifies only when all surfaces enforced", async () => {
  const { call } = rig();
  const badCov = await call("/api/instructions/coverage", {
    method: "POST",
    token: "i-secret",
    body: { surface_id: "surface:chatgpt", status: "ENFORCED" },
  });
  assert.equal(badCov.status, 422);
  assert.equal((await badCov.json()).error, "ENFORCED_REQUIRES_DOOR_AND_FALSIFIER_RECEIPT");

  const goodCov = await call("/api/instructions/coverage", {
    method: "POST",
    token: "i-secret",
    body: {
      surface_id: "surface:live.meridianlabs.cloud",
      provider: "meridian-edge",
      status: "ENFORCED",
      door: "/api/instructions/intake",
      falsifier_receipt_sha256: sha256("edge-door-falsifier"),
    },
  });
  assert.equal(goodCov.status, 200);
  const sum = await (await call("/api/instructions/summary", { token: "r-secret" })).json();
  assert.equal(sum.surfaces_enforced, 1);
  assert.equal(sum.unresolved_source_coverage, CANONICAL_SURFACES.length - 1);
  assert.equal(sum.estate_wide_certified, false);
});

test("GET /instructions serves pure 7-bit ASCII Founder Surface HTML with zero polling", async () => {
  const { call } = rig();
  const res = await call("/instructions");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.equal(html, INSTRUCTIONS_PAGE);
  for (let i = 0; i < html.length; i++) {
    assert.ok(html.charCodeAt(i) < 128, `non-ASCII byte at index ${i}`);
  }
  assert.doesNotMatch(html, /setInterval\(/);
  assert.match(html, /\/api\/instructions\/summary/);
  assert.match(html, /Given\/When\/Then/);
  assert.equal(compilePromptToScenarios("Every surface must work.").length >= 2, true);
  assert.equal(detectDilution({ verbatimText: "all surfaces", candidateText: "enrolled surfaces" }).ok, false);
});


test("short and repeated requirements retain distinct exact source spans", () => {
  const prompt = "  Protect the estate. Ship. Ship.  ";
  const scenarios = compilePromptToScenarios(prompt);
  assert.equal(scenarios.filter(s => s.source_quote === "Ship.").length, 2);
  for (const sc of scenarios) {
    assert.equal(prompt.slice(sc.start_offset, sc.end_offset), sc.source_quote);
  }
  assert.equal(detectDilution({ verbatimText: prompt, candidateScenarios: scenarios }).ok, true);
  assert.equal(detectDilution({ verbatimText: prompt, candidateScenarios: scenarios.slice(0, -1) }).error, "DILUTION_REQUIREMENT_DROPPED");
  assert.equal(detectDilution({ verbatimText: prompt, candidateScenarios: [...scenarios, scenarios[0]] }).error, "DILUTION_DUPLICATE_SCENARIO_ID");
  const forged = scenarios.map((s, i) => i === 0 ? { ...s, start_offset: s.start_offset + 1 } : s);
  assert.equal(detectDilution({ verbatimText: prompt, candidateScenarios: forged }).error, "DILUTION_UNTRACED_SCENARIO");
});

test("intake preserves whitespace and short imperatives", async () => {
  const { call } = rig();
  const prompt = "  Go.  ";
  const res = await call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt } });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.instruction.verbatim_text, prompt);
  assert.equal(body.instruction.verbatim_sha256, sha256(prompt));
  assert.equal(body.instruction.scenarios[0].start_offset, 2);
});
