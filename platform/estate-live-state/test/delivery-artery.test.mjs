// Falsifier + 9-Mutation Kill Suite + Full 7-Test Compulsory Acceptance Experiment
// for the Universal Fleet Delivery Artery (#7481, #8133, #9038, AEI-2300).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import {
  DELIVERY_STAGES,
  COMPULSORY_CERT_TESTS,
  OBL_PREFIX,
  canonicalJson,
  verifyTransitionChain,
} from "../src/delivery-artery.mjs";
import { runDeliveryCertification } from "../scripts/certify-delivery-artery.mjs";
import { AEI_PAGE } from "../src/aei-page.mjs";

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
    COMMIT_SHA: "cert-sha",
  };
  const fetchImpl = (url, init = {}) =>
    worker.fetch(new Request(url, init), env);
  const call = (path, { method = "GET", token, body } = {}) =>
    fetchImpl(`https://live.meridianlabs.cloud${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { call, fetchImpl, obj, st };
}

async function admitBasic(call, id, caps = ["work.v1"], transport = "api") {
  const r = await call("/api/delivery/providers/admit", {
    method: "POST",
    token: "i-secret",
    body: {
      provider_id: id,
      transport_class: transport,
      capabilities: caps,
      authority_level: "U2",
      public_key_fingerprint: `fp:${sha256(id).slice(0, 24)}`,
    },
  });
  assert.equal(r.status, 201);
  return r.json();
}

test("auth fails closed on all /api/delivery/* routes", async () => {
  const { call } = rig();
  assert.equal((await call("/api/delivery/summary")).status, 401);
  assert.equal((await call("/api/delivery/providers", { token: "wrong" })).status, 401);
  assert.equal(
    (await call("/api/delivery/providers/admit", { method: "POST", token: "r-secret", body: {} })).status,
    401,
    "read token MUST NOT write delivery state",
  );
  const unprov = rig({ read: undefined, ingest: "" });
  assert.equal((await unprov.call("/api/delivery/summary", { token: "" })).status, 503);
  assert.equal((await unprov.call("/api/delivery/obligations", { method: "POST", body: {} })).status, 503);
});

test("fresh legacy green receipt cannot certify independently authenticated fleet execution", async () => {
  const { call, st } = rig();
  const now = Date.now();
  await st.storage.put(`dlv:cert:${String(now).padStart(15, "0")}:legacy-green`, {
    run_id: "legacy-green", recorded_at_ms: now, certified: true,
    verdict: "CERTIFIED", passed_count: 7, total_count: 7,
  });
  const response = await call("/api/delivery/summary", { token: "r-secret" });
  assert.equal(response.status, 200);
  const summary = await response.json();
  assert.equal(summary.cert_fresh, true);
  assert.equal(summary.certified, false);
  assert.equal(summary.verdict, "UNCERTIFIED");
});

test("fresh Delivery Artery honestly reports UNCERTIFIED before any live 7-test run", async () => {
  const { call } = rig();
  const r = await call("/api/delivery/summary", { token: "r-secret" });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.verdict, "UNCERTIFIED");
  assert.equal(body.certified, false);
  assert.deepEqual(body.stages, DELIVERY_STAGES);
  assert.equal(body.obligations_total, 0);
});

test("7 transport tests pass but cannot certify independent fleet execution", async () => {
  const { call, fetchImpl } = rig();
  const res = await runDeliveryCertification({
    base: "https://live.meridianlabs.cloud",
    ingestToken: "i-secret",
    readToken: "r-secret",
    runId: "unit-cert-7of7",
    fetchImpl,
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.certification.synthetic_passed, true);
  assert.equal(res.certification.certified, false);
  assert.equal(res.certification.verdict, "UNCERTIFIED");
  assert.equal(res.certification.passed_count, 7);
  assert.equal(res.certification.total_count, 7);
  assert.equal(res.certification.founder_interventions, 0);
  for (const key of COMPULSORY_CERT_TESTS) {
    assert.equal(res.certification.tests[key].passed, true, `expected ${key} passed`);
    assert.match(res.certification.tests[key].receipt_sha256, /^[0-9a-f]{64}$/);
  }
  assert.ok(res.summary.total_failovers >= 1);
  assert.ok(res.summary.total_replays >= 1);
  assert.ok(res.summary.total_duplicate_suppressions >= 4);

  // Verify live-state snapshot mirrors delivery:artery truthfully
  const snap = await (await call("/snapshot", { token: "r-secret" })).json();
  assert.equal(snap.subjects["delivery:artery"].status, "DIRECT");
  assert.equal(snap.subjects["delivery:artery"].value.verdict, "UNCERTIFIED");
  assert.equal(snap.subjects["delivery:artery"].value.certified, false);
});

test("9-mutation kill suite: every safety boundary rejects adversarial/mutated inputs", async () => {
  const { call, st } = rig();
  await admitBasic(call, "prov:alpha");
  await admitBasic(call, "prov:beta");
  await admitBasic(call, "prov:gamma");
  await admitBasic(call, "prov:wrongcap", ["other.cap.v1"]);

  // Create baseline obligation
  const payload = { task: "critical-patch", v: 1 };
  const cRes = await call("/api/delivery/obligations", {
    method: "POST",
    token: "i-secret",
    body: {
      idempotency_key: "mut-key-1",
      producer_id: "prov:alpha",
      capability: "work.v1",
      payload,
      max_cost_micro: 1000,
    },
  });
  assert.equal(cRes.status, 201);
  const obl = (await cRes.json()).obligation;
  const oblId = obl.obligation_id;

  // M4a: Idempotency key reuse with tampered payload -> 409
  const m4a = await call("/api/delivery/obligations", {
    method: "POST",
    token: "i-secret",
    body: { idempotency_key: "mut-key-1", producer_id: "prov:alpha", capability: "work.v1", payload: { task: "TAMPERED" } },
  });
  assert.equal(m4a.status, 409);
  assert.equal((await m4a.json()).error, "IDEMPOTENCY_PAYLOAD_MISMATCH");

  // M5a: Stage-skip (apply before claim/consumed) -> 409
  const artSha = sha256("artifact-v1");
  const m5a = await call(`/api/delivery/obligations/${oblId}/apply`, {
    method: "POST",
    token: "i-secret",
    body: {
      provider_id: "prov:beta",
      lease_epoch: 1,
      transition_idempotency_key: "skip-1",
      artifact_sha256: artSha,
      effect_receipt: { ok: true },
    },
  });
  assert.equal(m5a.status, 409);
  assert.equal((await m5a.json()).error, "INVALID_STAGE_FOR_APPLY");

  // Capability denial: prov:wrongcap cannot claim work.v1 -> 403
  const capDenied = await call(`/api/delivery/obligations/${oblId}/claim`, {
    method: "POST",
    token: "i-secret",
    body: { provider_id: "prov:wrongcap" },
  });
  assert.equal(capDenied.status, 403);
  assert.equal((await capDenied.json()).error, "PROVIDER_CAPABILITY_DENIED");

  // Claim legitimately with prov:beta
  const cl = await call(`/api/delivery/obligations/${oblId}/claim`, {
    method: "POST",
    token: "i-secret",
    body: { provider_id: "prov:beta", lease_ttl_ms: 15_000 },
  });
  assert.equal(cl.status, 200);

  // M5b: Stage-skip (verify before apply) -> 409
  const m5b = await call(`/api/delivery/obligations/${oblId}/verify`, {
    method: "POST",
    token: "i-secret",
    body: { verifier_id: "prov:gamma", verified_artifact_sha256: artSha },
  });
  assert.equal(m5b.status, 409);
  assert.equal((await m5b.json()).error, "INVALID_STAGE_FOR_VERIFY");

  // M2: Stale lease epoch rejected -> 409
  const m2 = await call(`/api/delivery/obligations/${oblId}/apply`, {
    method: "POST",
    token: "i-secret",
    body: {
      provider_id: "prov:beta",
      lease_epoch: 99,
      transition_idempotency_key: "stale-ep",
      artifact_sha256: artSha,
      effect_receipt: { ok: true },
    },
  });
  assert.equal(m2.status, 409);
  assert.equal((await m2.json()).error, "STALE_LEASE_EPOCH");

  // M7a: Budget overflow -> 402
  const m7a = await call(`/api/delivery/obligations/${oblId}/apply`, {
    method: "POST",
    token: "i-secret",
    body: {
      provider_id: "prov:beta",
      lease_epoch: 1,
      transition_idempotency_key: "over-budget",
      artifact_sha256: artSha,
      effect_receipt: { ok: true },
      cost_micro: 1001,
    },
  });
  assert.equal(m7a.status, 402);
  assert.equal((await m7a.json()).error, "BUDGET_EXCEEDED");

  // Apply cleanly within budget
  const ap = await call(`/api/delivery/obligations/${oblId}/apply`, {
    method: "POST",
    token: "i-secret",
    body: {
      provider_id: "prov:beta",
      lease_epoch: 1,
      transition_idempotency_key: "apply-ok-1",
      artifact_sha256: artSha,
      effect_receipt: { applied: true },
      cost_micro: 500,
    },
  });
  assert.equal(ap.status, 200);

  // M4b: Duplicate apply key with DIFFERENT artifact_sha256 -> 409
  const m4b = await call(`/api/delivery/obligations/${oblId}/apply`, {
    method: "POST",
    token: "i-secret",
    body: {
      provider_id: "prov:beta",
      lease_epoch: 1,
      transition_idempotency_key: "apply-ok-1",
      artifact_sha256: sha256("tampered-artifact"),
      effect_receipt: { applied: true },
    },
  });
  assert.equal(m4b.status, 409);
  assert.equal((await m4b.json()).error, "APPLY_IDEMPOTENCY_CONFLICT");

  // M1: Self-certification (both producer & consumer) -> 403
  for (const selfId of ["prov:alpha", "prov:beta"]) {
    const m1 = await call(`/api/delivery/obligations/${oblId}/verify`, {
      method: "POST",
      token: "i-secret",
      body: { verifier_id: selfId, verified_artifact_sha256: artSha },
    });
    assert.equal(m1.status, 403);
    assert.equal((await m1.json()).error, "SELF_CERTIFICATION_FORBIDDEN");
  }

  // M6: Artifact digest mismatch -> 422
  const m6 = await call(`/api/delivery/obligations/${oblId}/verify`, {
    method: "POST",
    token: "i-secret",
    body: { verifier_id: "prov:gamma", verified_artifact_sha256: sha256("wrong-digest") },
  });
  assert.equal(m6.status, 422);
  assert.equal((await m6.json()).error, "ARTIFACT_DIGEST_MISMATCH");

  // M8: Tampering stored transition chain in DO storage is caught on verify & read
  const rawStored = st._m.get(`${OBL_PREFIX}${oblId}`);
  const savedHash = rawStored.stage_chain[1].hash;
  rawStored.stage_chain[1].detail.tampered = true;
  const check = await verifyTransitionChain(rawStored.stage_chain);
  assert.equal(check.valid, false);
  const m8 = await call(`/api/delivery/obligations/${oblId}/verify`, {
    method: "POST",
    token: "i-secret",
    body: { verifier_id: "prov:gamma", verified_artifact_sha256: artSha },
  });
  assert.equal(m8.status, 409);
  assert.equal((await m8.json()).error, "STAGE_CHAIN_CORRUPT");
  delete rawStored.stage_chain[1].detail.tampered;
  rawStored.stage_chain[1].hash = savedHash;

  // M3: Revoked verifier cannot verify -> 403
  await call("/api/delivery/providers/prov%3Agamma/revoke", { method: "POST", token: "i-secret", body: { reason: "compromised" } });
  const m3 = await call(`/api/delivery/obligations/${oblId}/verify`, {
    method: "POST",
    token: "i-secret",
    body: { verifier_id: "prov:gamma", verified_artifact_sha256: artSha },
  });
  assert.equal(m3.status, 403);
  assert.equal((await m3.json()).error, "PROVIDER_REVOKED");

  // M7b: Expired obligation refuses claim -> 410
  const expCreate = await call("/api/delivery/obligations", {
    method: "POST",
    token: "i-secret",
    body: {
      idempotency_key: "exp-1",
      producer_id: "prov:alpha",
      capability: "work.v1",
      payload: { x: 1 },
      expires_at_ms: Date.now() + 30,
    },
  });
  const expId = (await expCreate.json()).obligation.obligation_id;
  await new Promise((r) => setTimeout(r, 45));
  const m7b = await call(`/api/delivery/obligations/${expId}/claim`, {
    method: "POST",
    token: "i-secret",
    body: { provider_id: "prov:beta" },
  });
  assert.equal(m7b.status, 410);
  assert.equal((await m7b.json()).error, "OBLIGATION_EXPIRED");

  // M9: Partial (6/7) or founder-intervened certification MUST stay UNCERTIFIED
  const partialTests = Object.fromEntries(
    COMPULSORY_CERT_TESTS.map((k, idx) => [
      k,
      { passed: idx < 6, receipt_sha256: idx < 6 ? sha256(k) : null, detail: "test" },
    ]),
  );
  const m9a = await call("/api/delivery/certifications", {
    method: "POST",
    token: "i-secret",
    body: { run_id: "partial-6", founder_interventions: 0, tests: partialTests },
  });
  assert.equal(m9a.status, 201);
  assert.equal((await m9a.json()).certification.verdict, "UNCERTIFIED");

  const all7 = Object.fromEntries(
    COMPULSORY_CERT_TESTS.map((k) => [k, { passed: true, receipt_sha256: sha256(k), detail: "ok" }]),
  );
  const m9b = await call("/api/delivery/certifications", {
    method: "POST",
    token: "i-secret",
    body: { run_id: "manual-founder", founder_interventions: 1, tests: all7 },
  });
  assert.equal(m9b.status, 201);
  assert.equal((await m9b.json()).certification.verdict, "UNCERTIFIED");
  // An ingest principal can fabricate all seven flags and three apparent actors.
  // Even a well-shaped digest is not evidence of independent execution.
  const forged = await call("/api/delivery/certifications", {
    method: "POST", token: "i-secret",
    body: { run_id: "one-principal-forged", founder_interventions: 0, tests: all7,
      providers_tested: ["provider:a", "provider:b", "provider:c"], transport_mode: "independent",
      certified: true, independent_witnesses: ["a", "b", "c"] },
  });
  assert.equal(forged.status, 201);
  const receipt = (await forged.json()).certification;
  assert.equal(receipt.synthetic_passed, true);
  assert.equal(receipt.certified, false);
  const summary = await (await call("/api/delivery/summary", { token: "r-secret" })).json();
  assert.equal(summary.certified, false);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

test("AEI Founder Surface exposes Delivery Artery lens and all 6 stages explicitly", () => {
  assert.match(AEI_PAGE, /data-lens="delivery"/);
  assert.match(AEI_PAGE, /id="view-delivery"/);
  assert.match(AEI_PAGE, /\/api\/delivery\/summary/);
  assert.match(AEI_PAGE, /independently_verified/);
  assert.match(AEI_PAGE, /durably_received/);
  assert.match(AEI_PAGE, /Transport ACK/);
});
