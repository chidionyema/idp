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
import { GITHUB_OIDC_ISSUER, OIDC_AUDIENCE } from "../src/oidc.mjs";

const REPO = "chidionyema/idp";
const b64u = (bytes) => Buffer.from(bytes).toString("base64url");
const b64uJson = (o) => b64u(Buffer.from(JSON.stringify(o)));
const WORKFLOW = "verifier.yml";
export const VERIFIER = `gha:${REPO}/.github/workflows/${WORKFLOW}`;

// A GitHub Actions OIDC issuer for the tests: verification is only ever done by a signed workflow identity.
async function makeKit() {
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwks = { async key(k) { if (k !== "k1") throw new Error("unknown kid"); return { ...jwk, kid: "k1" }; } };
  async function token(claims = {}) {
    const now = Math.floor(Date.now() / 1000);
    const body = { iss: GITHUB_OIDC_ISSUER, aud: OIDC_AUDIENCE, exp: now + 300, nbf: now - 5, repository: REPO, run_id: "9", sha: "a".repeat(40), job_workflow_ref: `${REPO}/.github/workflows/${WORKFLOW}@refs/heads/main`, ...claims };
    const input = `${b64uJson({ alg: "RS256", kid: "k1" })}.${b64uJson(body)}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(input));
    return `${input}.${b64u(new Uint8Array(sig))}`;
  }
  return { jwks, token };
}
const kit = await makeKit();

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
    __jwks: kit.jwks,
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
  // Verification takes a signed workflow identity, not the ingest token.
  const verify = async (inst, scenarioId, body, claims) => call(`/api/instructions/${inst.instruction_id ?? inst}/scenarios/${scenarioId}/verify`, { method: "POST", token: await kit.token(claims), body });
  return { call, obj, st, verify, env };
}

const FOUNDER_LAW_PROMPT =
  "Non-negotiable. Every founder prompt, across every surface and third-party provider, must become a formal instruction with executable Given/When/Then acceptance tests. Each test must trace back to your words. Clarification must preserve every explicit requirement. If two plausible readings would produce different outcomes, the agent must first consult the existing instructions. If the choice remains unresolved, it must ask you one precise question before acting on that choice.";

test("auth fails closed on all /api/instructions/* endpoints", async () => {
  const { call, verify } = rig();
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
  const { call, verify } = rig();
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
  const { call, verify } = rig();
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
  const badVerify = await verify(inst, inst.scenarios[0].id, {
    receipt_sha256: sha256("proxy"),
    evidence_summary: "work started and PR opened",
    production_evidence_url: "https://live.meridianlabs.cloud/health",
  });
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
  const { call, verify } = rig();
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
  const blocked = await verify(b1.instruction, b1.instruction.scenarios[0].id, {
    receipt_sha256: sha256("x"),
    evidence_summary: "live production verified",
    production_evidence_url: "https://live.meridianlabs.cloud/health",
  });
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
  const { call, verify } = rig();
  const intake = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: {
      prompt: "Expose live health probe on meridianlabs.cloud and verify operational HTTP 200.",
      actor: VERIFIER,
      surface: "surface:antigravity",
      provider: "google-antigravity",
    },
  });
  const inst = (await intake.json()).instruction;

  // Self-verification MUST fail 403
  const selfV = await verify(inst, inst.scenarios[0].id, {
    receipt_sha256: sha256("self"),
    evidence_summary: "operational HTTP 200 verified",
    production_evidence_url: "https://live.meridianlabs.cloud/health",
  });
  assert.equal(selfV.status, 403);
  assert.equal((await selfV.json()).error, "SELF_VERIFICATION_FORBIDDEN");

  // Independent verifier verifies every scenario -> instruction becomes VERIFIED
  let last;
  for (const sc of inst.scenarios) {
    last = await verify(inst, sc.id, {
      receipt_sha256: sha256(`prod:${sc.id}`),
      refusal_receipt_sha256: sha256(`refused:${sc.id}`),
      evidence_summary: "operational HTTP 200 verified live in production",
      production_evidence_url: "https://live.meridianlabs.cloud/health",
    }, { job_workflow_ref: `${REPO}/.github/workflows/independent.yml@refs/heads/main` });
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
  const { call, verify } = rig();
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
  const { call, verify } = rig();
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
  const { call, verify } = rig();
  const prompt = "  Go.  ";
  const res = await call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt } });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.instruction.verbatim_text, prompt);
  assert.equal(body.instruction.verbatim_sha256, sha256(prompt));
  assert.equal(body.instruction.scenarios[0].start_offset, 2);
});

// ---- Adversarial stress: every way to close an instruction without an effect, or to forge who closed it. ----

const EXPOSE = "Expose live health probe on meridianlabs.cloud and verify operational HTTP 200.";
const GOOD = (sc) => ({ receipt_sha256: sha256(`prod:${sc}`), refusal_receipt_sha256: sha256(`refused:${sc}`), evidence_summary: "operational HTTP 200 verified live in production", production_evidence_url: "https://live.meridianlabs.cloud/health" });

async function fresh(actor = "agent-a", prompt = EXPOSE) {
  const r = rig();
  const res = await r.call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt, actor, surface: "surface:test", provider: "test" } });
  const inst = (await res.json()).instruction;
  return { ...r, inst, sc: inst.scenarios[0].id };
}

test("adversarial: a typed name, the ingest token, or a body-supplied identity never verifies", async () => {
  const { call, inst, sc } = await fresh();
  const path = `/api/instructions/${inst.instruction_id}/scenarios/${sc}/verify`;
  for (const body of [
    { ...GOOD(sc), verified_by: "independent-auditor" },
    { ...GOOD(sc), attested_identity: `gha:${REPO}/.github/workflows/forged.yml` },
    { ...GOOD(sc), verified_by: "x", attested_identity: "gha:x" },
  ]) {
    const r = await call(path, { method: "POST", token: "i-secret", body });
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal((await r.json()).error, "VERIFIER_NOT_ATTESTED");
  }
  const none = await call(path, { method: "POST", body: GOOD(sc) });
  assert.equal(none.status, 403);
  const rec = (await (await call(`/api/instructions/summary`, { token: "r-secret" })).json());
  assert.equal(rec.instructions_verified ?? 0, 0, "nothing was verified");
});

test("adversarial: a forged, expired, wrong-repo, wrong-audience or branch-copy token never verifies", async () => {
  const { call, inst, sc } = await fresh();
  const path = `/api/instructions/${inst.instruction_id}/scenarios/${sc}/verify`;
  const other = await makeKit();
  const now = Math.floor(Date.now() / 1000);
  const bad = {
    forged: await other.token(),
    expired: await kit.token({ exp: now - 3600, nbf: now - 7200 }),
    notYet: await kit.token({ nbf: now + 3600, exp: now + 7200 }),
    wrongRepo: await kit.token({ repository: "someone/else", job_workflow_ref: "someone/else/.github/workflows/verifier.yml@refs/heads/main" }),
    wrongAudience: await kit.token({ aud: "https://evil.example" }),
    branchCopy: await kit.token({ job_workflow_ref: `${REPO}/.github/workflows/${WORKFLOW}@refs/heads/feature` }),
    pullRequestRef: await kit.token({ job_workflow_ref: `${REPO}/.github/workflows/${WORKFLOW}@refs/pull/9/merge` }),
    garbage: "a.b.c",
    truncated: (await kit.token()).slice(0, -6),
  };
  for (const [name, token] of Object.entries(bad)) {
    const r = await call(path, { method: "POST", token, body: GOOD(sc) });
    assert.equal(r.status, 403, `${name} must be refused`);
    assert.equal((await r.json()).error, "VERIFIER_NOT_ATTESTED", name);
  }
});

test("adversarial: the verifier that raised the instruction cannot close it, however it is spelled", async () => {
  const { verify, inst, sc } = await fresh(VERIFIER);
  const r = await verify(inst, sc, GOOD(sc));
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, "SELF_VERIFICATION_FORBIDDEN");
});

test("adversarial: closure needs a real https production URL; a receipt hash alone is not an effect", async () => {
  const { verify, inst, sc } = await fresh();
  for (const url of [undefined, "", "   ", "http://live.meridianlabs.cloud/health", "javascript:alert(1)", "ftp://x/y", "https://has space.example/x", "file:///etc/passwd", 7, null, ["https://a.example"]]) {
    const r = await verify(inst, sc, { ...GOOD(sc), production_evidence_url: url });
    assert.equal(r.status, 422, `url ${JSON.stringify(url)}`);
    assert.equal((await r.json()).error, "PRODUCTION_EVIDENCE_URL_REQUIRED");
  }
  for (const hash of [undefined, "", "abc", "g".repeat(64), "a".repeat(63), "a".repeat(65), 12]) {
    const r = await verify(inst, sc, { ...GOOD(sc), receipt_sha256: hash });
    assert.equal(r.status, 422, `hash ${JSON.stringify(hash)}`);
    assert.equal((await r.json()).error, "VALID_RECEIPT_SHA256_REQUIRED");
  }
  const ok = await verify(inst, sc, { ...GOOD(sc), receipt_sha256: sha256("ok").toUpperCase() });
  assert.equal(ok.status, 200, "an upper-case hex receipt is the same receipt");
});

test("adversarial: verifying a scenario that does not exist, or on an unknown instruction, never creates one", async () => {
  const { verify, inst } = await fresh();
  const noScenario = await verify(inst, "sc-does-not-exist", GOOD("x"));
  assert.equal(noScenario.status, 404);
  const noInst = await verify("inst-0000000000000000", "sc-1", GOOD("x"));
  assert.equal(noInst.status, 404);
});

test("adversarial: a malformed verify body is refused, not crashed", async () => {
  const { call, inst, sc } = await fresh();
  const path = `/api/instructions/${inst.instruction_id}/scenarios/${sc}/verify`;
  const token = await kit.token();
  const raw = (body) => worker.fetch(new Request(`https://live.meridianlabs.cloud${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body }), { LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: () => new Response("{}") }) }, LIVE_STATE_READ_TOKEN: "r-secret", LIVE_STATE_INGEST_TOKEN: "i-secret", __jwks: kit.jwks });
  for (const body of ["not json", "[1,2]", "null", "42", ""]) assert.equal((await raw(body)).status, 400, body);
  assert.ok(call);
});

test("adversarial: an acceptance criterion that cannot fail is refused at intake, a checkable one is taken", async () => {
  const { call } = rig();
  const prompt = "Every surface must enforce instruction custody.";
  const scenario = (then, extra = {}) => ({ id: "sc-1", source_quote: prompt, given: "any surface", when: "a prompt arrives", then, ...extra });
  const weak = ["", "works", "it works", "done", "everything is fine and good and lovely and complete", "     works     ", "x".repeat(10), "a".repeat(80), "ok ".repeat(5)];
  for (const then of weak) {
    const r = await call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt, scenarios: [scenario(then)] } });
    assert.equal(r.status, 422, JSON.stringify(then));
    assert.equal((await r.json()).error, "DILUTION_ACCEPTANCE_WEAKENED", JSON.stringify(then));
  }
  const strong = await call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt, scenarios: [scenario("a receipt with a 64-hex sha256 is recorded and an unreceipted surface is reported UNENFORCED")] } });
  assert.equal(strong.status, 201);
});

test("adversarial: work packets bind only by issue, only once per claim, and only with well-formed claims", async () => {
  const { call, st } = rig();
  const body = { prompt: EXPOSE, actor: "agent-a", surface: "github", provider: "github", source_issue: 9172, source_url: "https://github.com/chidionyema/idp/issues/9172#issuecomment-1" };
  const inst = (await (await call("/api/instructions/intake", { method: "POST", token: "i-secret", body })).json()).instruction;
  assert.equal(inst.source_issue, 9172);
  const claim = (over = {}) => call("/api/instructions/work-packet", { method: "POST", token: "i-secret", body: { issue: 9172, agent: "continuity", paths: ["platform/a/**"], claim_url: "https://github.com/chidionyema/idp/issues/9172#issuecomment-2", ...over } });
  const first = await claim();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).instructions_bound, 1);
  assert.equal((await (await claim()).json()).instructions_bound, 0, "the same claim URL binds once");
  assert.equal((await (await claim({ issue: 1 })).json()).instructions_bound, 0, "another issue binds nothing");
  for (const over of [{ issue: "9172" }, { issue: -1 }, { issue: 0 }, { issue: 1.5 }, { issue: null }, { agent: "" }, { agent: undefined }, { claim_url: "http://x.example/1" }, { claim_url: "javascript:1" }, { claim_url: "" }]) {
    assert.equal((await claim(over)).status, 422, JSON.stringify(over));
  }
  const huge = await claim({ claim_url: "https://github.com/chidionyema/idp/issues/9172#issuecomment-3", paths: Array.from({ length: 500 }, (_, i) => `p${i}`), agent: "a".repeat(500) });
  assert.equal(huge.status, 200);
  const rec = [...st._m.entries()].find(([k]) => k.startsWith("inst:rec:"))[1];
  assert.equal(rec.work_packets.length, 2);
  assert.ok(rec.work_packets[1].paths.length <= 40 && rec.work_packets[1].agent.length <= 64);
  assert.equal(rec.history_chain.filter((h) => h.event === "work_packet.bound").length, 2);
  const unbound = await call("/api/instructions/work-packet", { method: "POST", token: "r-secret", body: { issue: 9172, agent: "x", claim_url: "https://github.com/a/b/issues/1#c" } });
  assert.equal(unbound.status, 401, "the read token cannot bind a claim");
});

test("adversarial: the same words said again on a second issue bind claims there too", async () => {
  const { call } = rig();
  const say = (issue) => call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt: EXPOSE, actor: "agent-a", surface: "github", source_issue: issue } });
  const one = await (await say(100)).json();
  const two = await (await say(200)).json();
  assert.equal(two.deduplicated, true);
  assert.equal(two.instruction.instruction_id, one.instruction.instruction_id);
  const bound = await (await call("/api/instructions/work-packet", { method: "POST", token: "i-secret", body: { issue: 200, agent: "a", paths: ["p"], claim_url: "https://github.com/chidionyema/idp/issues/200#c1" } })).json();
  assert.equal(bound.instructions_bound, 1);
});

test("adversarial: the conservation summary shows a claimed instruction as bound and an unclaimed one as not", async () => {
  const { call } = rig();
  const a = await call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt: EXPOSE, actor: "x", surface: "github", source_issue: 5 } });
  assert.equal(a.status, 201);
  const s0 = await (await call("/api/instructions/summary", { token: "r-secret" })).json();
  assert.ok(s0.conservation.requirements_without_work_packet >= 1);
  await call("/api/instructions/work-packet", { method: "POST", token: "i-secret", body: { issue: 5, agent: "a", paths: ["p"], claim_url: "https://github.com/chidionyema/idp/issues/5#c" } });
  const s1 = await (await call("/api/instructions/summary", { token: "r-secret" })).json();
  assert.equal(s1.conservation.requirements_without_work_packet, 0);
});

test("adversarial: surface coverage cannot be certified with a coerced receipt or a missing door", async () => {
  const { call } = rig();
  const report = (body) => call("/api/instructions/coverage", { method: "POST", token: "i-secret", body: { surface_id: "github", status: "ENFORCED", ...body } });
  const hash = sha256("r");
  for (const body of [{}, { door: "d" }, { falsifier_receipt_sha256: hash }, { door: "d", falsifier_receipt_sha256: [hash] }, { door: ["d"], falsifier_receipt_sha256: hash }, { door: "d", falsifier_receipt_sha256: hash.slice(1) }, { door: "   ", falsifier_receipt_sha256: hash }]) {
    const r = await report(body);
    assert.equal(r.status, 422, JSON.stringify(body));
  }
  assert.equal((await report({ door: "d", falsifier_receipt_sha256: hash })).status, 200);
});

// ---- Attested raiser: the closing hole (an agent raises under a typed name, then closes with its own workflow). ----

const OTHER = { job_workflow_ref: `${REPO}/.github/workflows/independent.yml@refs/heads/main` };

test("adversarial: a workflow that raised the instruction over OIDC cannot close it, and its actor is its identity not its words", async () => {
  const r = rig();
  const res = await r.call("/api/instructions/intake", { method: "POST", token: await kit.token(), body: { prompt: EXPOSE, actor: "somebody-else", attested_identity: "gha:forged", attested_actor: false } });
  assert.equal(res.status, 201);
  const inst = (await res.json()).instruction;
  assert.equal(inst.actor, VERIFIER, "the verified identity replaces any typed actor and any body-supplied identity");
  assert.equal(inst.actor_attested, true);
  const self = await r.verify(inst, inst.scenarios[0].id, GOOD(inst.scenarios[0].id));
  assert.equal(self.status, 403);
  assert.equal((await self.json()).error, "SELF_VERIFICATION_FORBIDDEN");
  const other = await r.verify(inst, inst.scenarios[0].id, GOOD(inst.scenarios[0].id), OTHER.job_workflow_ref ? OTHER : undefined);
  assert.equal(other.status, 200);
});

test("adversarial: a typed actor or a client-claimed attestation over the ingest token is never attested", async () => {
  const { call } = rig();
  const res = await call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt: EXPOSE, actor: "agent-a", attested_actor: true, attested_identity: VERIFIER } });
  const inst = (await res.json()).instruction;
  assert.equal(inst.actor, "agent-a");
  assert.equal(inst.actor_attested, false);
  assert.deepEqual(inst.touched_by, []);
  const forged = await call("/api/instructions/intake", { method: "POST", token: "not-the-token", body: { prompt: EXPOSE + " again" } });
  assert.equal(forged.status, 401);
  const badJwt = await call("/api/instructions/intake", { method: "POST", token: (await makeKit().then((k) => k.token())), body: { prompt: EXPOSE + " third" } });
  assert.equal(badJwt.status, 401, "a token from another key is not a workflow");
});

test("adversarial: the workflow that bound a claim to an instruction cannot close it either", async () => {
  const r = rig();
  const inst = (await (await r.call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt: EXPOSE, actor: "agent-a", source_issue: 77 } })).json()).instruction;
  const bind = await r.call("/api/instructions/work-packet", { method: "POST", token: await kit.token(), body: { issue: 77, agent: "builder", paths: ["p"], claim_url: "https://github.com/chidionyema/idp/issues/77#c1" } });
  assert.equal(bind.status, 200);
  const self = await r.verify(inst, inst.scenarios[0].id, GOOD("a"));
  assert.equal(self.status, 403);
  assert.equal((await self.json()).error, "SELF_VERIFICATION_FORBIDDEN");
  assert.equal((await r.verify(inst, inst.scenarios[0].id, GOOD("a"), OTHER)).status, 200);
});

// ---- The founder's own doors: this surface and Telegram. ----

async function founderCookie() {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode("r-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("estate-live-state:aei-session:v1"));
  return `aei_session=${Buffer.from(sig).toString("hex")}`;
}
const surfaceRow = async (call, id) => (await (await call("/api/instructions/summary", { token: "r-secret" })).json()).surfaces.find((x) => x.surface_id === id);

test("adversarial: the founder-surface door takes only the founder session, from this origin, and enforces the surface on a read-back prompt", async () => {
  const { env } = rig();
  const post = async (headers, body = { text: EXPOSE }) => worker.fetch(new Request("https://live.meridianlabs.cloud/api/instructions/founder", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }), env);
  const cookie = await founderCookie();
  const origin = "https://live.meridianlabs.cloud";
  const callS = (p, o) => worker.fetch(new Request(`https://live.meridianlabs.cloud${p}`, { method: o?.method ?? "GET", headers: { authorization: `Bearer ${o?.token}` } }), env);
  assert.equal((await post({ origin })).status, 401, "no session");
  assert.equal((await post({ origin, cookie: "aei_session=forged" })).status, 401, "forged session");
  assert.equal((await post({ origin, cookie, authorization: "Bearer i-secret" })).status, 401, "a bearer token is not the founder");
  assert.equal((await post({ cookie })).status, 403, "no origin");
  assert.equal((await post({ cookie, origin: "https://evil.example" })).status, 403, "cross-origin");
  assert.equal((await post({ cookie, origin }, "not json")).status, 400);
  assert.equal((await post({ cookie, origin }, { text: ["x"] })).status, 422, "an array is not text");
  assert.equal((await post({ cookie, origin }, { text: 7 })).status, 422);
  assert.equal((await surfaceRow(callS, "surface:live.meridianlabs.cloud")).status, "UNENFORCED", "nothing was captured by any refusal");
  const ok = await post({ cookie, origin });
  assert.equal(ok.status, 200);
  const d = await ok.json();
  assert.match(d.instruction_id, /^inst-[0-9a-f]{16}$/);
  assert.equal(d.verbatim_sha256, sha256(EXPOSE));
  const row = await surfaceRow(callS, "surface:live.meridianlabs.cloud");
  assert.equal(row.status, "ENFORCED");
  assert.match(row.falsifier_receipt_sha256, /^[0-9a-f]{64}$/);
  const rec = (await (await callS("/api/instructions/summary", { token: "r-secret" })).json()).recent_instructions[0];
  assert.equal(rec.actor, "edge:founder-door");
  assert.equal(rec.actor_attested, true);
  assert.equal(rec.surface, "surface:live.meridianlabs.cloud");
});

test("adversarial: the Telegram door fails closed unprovisioned, refuses a wrong secret, ignores strangers and non-text, and takes only the founder's own message", async () => {
  const r = rig();
  const upd = (over = {}) => ({ update_id: 1, message: { message_id: 5, text: EXPOSE, chat: { id: 4242 }, from: { id: 4242 }, ...over } });
  const send = (secret, body) => worker.fetch(new Request("https://live.meridianlabs.cloud/api/instructions/telegram", { method: "POST", headers: { "content-type": "application/json", ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}) }, body: JSON.stringify(body) }), r.env);
  const callS = (p) => worker.fetch(new Request(`https://live.meridianlabs.cloud${p}`, { headers: { authorization: "Bearer r-secret" } }), r.env);
  assert.equal((await send("tg-secret", upd())).status, 503, "unprovisioned fails closed");
  r.env.TELEGRAM_WEBHOOK_SECRET = "tg-secret";
  r.env.TELEGRAM_FOUNDER_CHAT_ID = "4242";
  assert.equal((await send(undefined, upd())).status, 401);
  assert.equal((await send("wrong", upd())).status, 401);
  for (const over of [{ chat: { id: 1 } }, { from: { id: 1 } }, { chat: { id: 1 }, from: { id: 4242 } }, { text: undefined }, { text: ["x"] }]) {
    const res = await send("tg-secret", upd(over));
    assert.equal(res.status, 200);
    assert.ok((await res.json()).ignored, JSON.stringify(over));
  }
  const row0 = (await (await callS("/api/instructions/summary")).json()).surfaces.find((x) => x.surface_id === "surface:telegram");
  assert.equal(row0.status, "UNENFORCED", "ignored messages enforce nothing");
  const ok = await send("tg-secret", upd());
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).verbatim_sha256, sha256(EXPOSE));
  const sum = await (await callS("/api/instructions/summary")).json();
  assert.equal(sum.surfaces.find((x) => x.surface_id === "surface:telegram").status, "ENFORCED");
  assert.equal(sum.recent_instructions[0].surface, "surface:telegram");
});

// Defence in depth (layer 3): the Durable Object's own functions refuse even when the edge in front of them is bypassed.
test("verifyScenario itself refuses a verifier that is not a GitHub Actions identity, with no edge in front of it", async () => {
  const { st, inst, sc } = await fresh();
  const { verifyScenario } = await import("../src/instruction-custody.mjs");
  const before = JSON.stringify([...st._m]);
  for (const verified_by of ["agent-b", "", "gha:", "gha: x", "github-actions", "gha"]) {
    const out = await verifyScenario(st.storage, inst.instruction_id, sc, { verified_by, ...GOOD(sc) });
    assert.equal(out.status, 403, `${JSON.stringify(verified_by)} -> ${out.status}`);
    assert.equal(out.body.error, "VERIFIER_NOT_ATTESTED");
  }
  assert.equal(JSON.stringify([...st._m]), before, "a refusal changes nothing");
});
test("intakeInstruction itself refuses a scenario whose quote is not the exact span it names, whatever the offsets say", async () => {
  const { intakeInstruction } = await import("../src/instruction-custody.mjs");
  const prompt = "Rotate the token every hour.";
  const st = memoryState();
  const base = { prompt, actor: "agent-a" };
  const sc = (over) => ({ id: "sc-1", source_quote: prompt, start_offset: 0, end_offset: prompt.length, given: "a token", when: "an hour passes", then: "the token is rotated and a receipt with a 64-hex sha256 is recorded", ...over });
  // same length, different words: only the exact-slice comparison can tell
  const sameLength = prompt.replace("Rotate", "Rotted");
  assert.equal(sameLength.length, prompt.length);
  const out = await intakeInstruction(st.storage, { ...base, scenarios: [sc({ source_quote: sameLength })] });
  assert.equal(out.status, 422);
  assert.equal(out.body.error, "DILUTION_UNTRACED_SCENARIO");
  assert.equal([...st._m].length, 0, "a refusal stores nothing");
});

// Founder surface realtime: a change to instruction custody reaches an open /instructions page without a reload.
test("an accepted instruction change is pushed to open sockets; a refused one and a read are not", async () => {
  const r = rig();
  const sent = [];
  r.st.getWebSockets = () => [{ send: (m) => sent.push(JSON.parse(m)) }];
  const ok = await r.call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt: "Rotate the token every hour.", actor: "agent-a", surface: "surface:test", provider: "test" } });
  assert.equal(ok.status, 201);
  const pushes = () => sent.filter((m) => m.type === "instructions").length;
  assert.equal(pushes(), 1);
  const refused = await r.call("/api/instructions/intake", { method: "POST", token: "i-secret", body: { prompt: "   ", actor: "agent-a" } });
  assert.equal(refused.status, 422);
  await r.call("/api/instructions/summary", { method: "GET", token: "r-secret" });
  assert.equal(pushes(), 1, "a refusal and a read push nothing");
});
test("the instructions page is live: it opens the socket, shows a live stamp, and a loading tile is a dash, never a zero", () => {
  assert.match(INSTRUCTIONS_PAGE, /new WebSocket\(/);
  assert.match(INSTRUCTIONS_PAGE, /id="liveStamp"/);
  assert.doesNotMatch(INSTRUCTIONS_PAGE, /<div class="v" id="k\w+">0<\/div>/);
  assert.equal([...INSTRUCTIONS_PAGE].every((c) => c.charCodeAt(0) < 128), true, "7-bit ASCII only");
});


test("Telegram issuance: replay is one instruction, a genuinely new update with identical words is another", async () => {
  const { intakeInstruction } = await import("../src/instruction-custody.mjs");
  const { storage } = memoryState();
  const body = { prompt: "Verify the operational endpoint.", surface: "surface:telegram",
    provider: "telegram", actor: "edge:telegram-door", attested_actor: true, session_id: "telegram-100-5" };
  const first = await intakeInstruction(storage, body, 1000);
  assert.equal(first.status, 201);
  const replay = await intakeInstruction(storage, body, 2000);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.instruction.instruction_id, first.body.instruction.instruction_id);
  const repeat = await intakeInstruction(storage, { ...body, session_id: "telegram-101-6" }, 3000);
  assert.equal(repeat.status, 201);
  assert.notEqual(repeat.body.instruction.instruction_id, first.body.instruction.instruction_id);
  assert.equal(repeat.body.instruction.verbatim_sha256, first.body.instruction.verbatim_sha256);
  for (const changed of [{ ...body, prompt: "Different words." }, { ...body, session_id: "telegram-100-7" }]) {
    const refused = await intakeInstruction(storage, changed, 4000);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "ISSUANCE_PAYLOAD_CONFLICT");
  }
  assert.equal((await intakeInstruction(storage, { ...body, session_id: "telegram-undefined-5" }, 5000)).status, 422);
  assert.equal((await storage.list({ prefix: "inst:rec:" })).size, 2);
});

test("Telegram issuance migration replays the exact legacy event without creating a second instruction", async () => {
  const { intakeInstruction } = await import("../src/instruction-custody.mjs");
  const { storage } = memoryState();
  const body = { prompt: "Verify the operational endpoint.", surface: "surface:telegram",
    provider: "telegram", actor: "edge:telegram-door", session_id: "telegram-200-8" };
  const legacy = await intakeInstruction(storage, body, 1000);
  const old = { ...legacy.body.instruction, actor_attested: true };
  await storage.put("inst:rec:" + old.instruction_id, old);
  const authenticated = { ...body, attested_actor: true };
  const replay = await intakeInstruction(storage, authenticated, 2000);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.instruction.instruction_id, old.instruction_id);
  assert.equal((await intakeInstruction(storage, { ...authenticated, prompt: "Different words." }, 3000)).status, 409);
  const repeat = await intakeInstruction(storage, { ...authenticated, session_id: "telegram-201-9" }, 4000);
  assert.equal(repeat.status, 201);
  assert.notEqual(repeat.body.instruction.instruction_id, old.instruction_id);
  assert.equal((await storage.list({ prefix: "inst:rec:" })).size, 2);
});
