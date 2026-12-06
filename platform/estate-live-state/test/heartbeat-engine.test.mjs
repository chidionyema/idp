import test from "node:test";
import assert from "node:assert/strict";

import { createHash } from "node:crypto";

import worker from "../src/index.mjs";
import { COMPULSORY_CERT_TESTS } from "../src/delivery-artery.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import {
  ESTATE_HEARTBEAT_ENTITIES,
  GENESIS_HASH,
  chainHeartbeatAtom,
  computeIllumination,
  computeLiveness,
  evaluateHeartbeats,
  foldEffectiveAuthority,
  normalizeHeartbeatInput,
  parseTempoAuthority,
  verifyAtomChain,
  buildSettledReceiptIndex,
  resolveSettledReceipt,
} from "../src/heartbeat-engine.mjs";

class MemoryStorage {
  constructor() {
    this.map = new Map();
    this.alarm = null;
  }
  async get(k) {
    return this.map.get(k);
  }
  async put(k, v) {
    this.map.set(k, structuredClone(v));
  }
  async list({ prefix = "" } = {}) {
    const out = new Map();
    for (const [k, v] of this.map.entries()) {
      if (k.startsWith(prefix)) out.set(k, structuredClone(v));
    }
    return out;
  }
  async transaction(fn) {
    return fn(this);
  }
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(t) {
    this.alarm = t;
  }
}

function makeEnv() {
  const state = {
    storage: new MemoryStorage(),
    getWebSockets: () => [],
    acceptWebSocket: () => {},
  };
  const doInst = new EstateLiveStateDO(state, {});
  return {
    LIVE_STATE: {
      idFromName: () => "singleton",
      get: () => ({ fetch: (req) => doInst.fetch(req) }),
    },
    LIVE_STATE_INGEST_TOKEN: "test-ingest-token-hb",
    LIVE_STATE_READ_TOKEN: "test-read-token-hb",
    COMMIT_SHA: "deadbeef1234",
  };
}

test("Tempo strict ingest refuses internal kinds and U3 authority fail-closed", () => {
  for (const internalKind of ["command", "cross_scope_request", "audit", "checkpoint"]) {
    const res = normalizeHeartbeatInput({ entity_id: "edge:llm.meridianlabs.cloud", kind: internalKind }, 1000);
    assert.equal(res.ok, false);
    assert.match(res.error, /internal-only/);
  }
  const u3 = parseTempoAuthority("U3");
  assert.equal(u3.ok, false);
  assert.match(u3.error, /U3 is refused/);

  const badAuth = normalizeHeartbeatInput({
    entity_id: "edge:llm.meridianlabs.cloud",
    authority_granted: "U3",
  }, 1000);
  assert.equal(badAuth.ok, false);
  assert.match(badAuth.error, /U3 is refused/);

  const badReceipt = normalizeHeartbeatInput({
    entity_id: "edge:llm.meridianlabs.cloud",
    receipt_sha256: "not-a-sha256",
  }, 1000);
  assert.equal(badReceipt.ok, false);
  assert.match(badReceipt.error, /64-char hex/);
});

test("Tempo liveness + authority fold + Kimi SET-01 illumination law", async () => {
  const t0 = 1_700_000_000_000;
  const goodReceipt = "a".repeat(64);
  const norm = normalizeHeartbeatInput(
    {
      entity_id: "edge:live.meridianlabs.cloud",
      tempo_kind: "heartbeat",
      interval_s: 60,
      device_ts: t0 + 120_000, // skewed > 60s -> Tempo F-TIME-2 low_time_confidence
      authority: { granted: "U2", receipt_sha256: goodReceipt, ed25519_verified: true },
      cost: { latency_ms: 42 },
    },
    t0,
  );
  assert.equal(norm.ok, true);
  assert.equal(norm.atomCore.time.low_time_confidence, true);

  const a1 = await chainHeartbeatAtom(norm.atomCore, GENESIS_HASH, 1);
  // Alive + a receipt that resolves to a SETTLED ledger record for this entity -> ILLUMINATED.
  // A hash-shaped receipt alone is not evidence (idp#9177 P7).
  const ledger = buildSettledReceiptIndex([
    { receipt_sha256: goodReceipt, certified: true, verdict: "CERTIFIED", providers_tested: ["edge:live.meridianlabs.cloud"] },
  ]);
  assert.equal(computeLiveness(a1, t0 + 10_000), "alive");
  assert.equal(computeIllumination("alive", a1, ledger), "ILLUMINATED");
  assert.equal(computeIllumination("alive", a1), "PROVISIONAL", "no ledger: a hash shape lights nothing");
  assert.equal(foldEffectiveAuthority("alive", "U2", true), "U2");

  // Past 1x interval -> stale (violet), still U2 until dormant
  assert.equal(computeLiveness(a1, t0 + 90_000), "stale");
  assert.equal(computeIllumination("stale", a1), "STALE");

  // Past 2x interval -> dormant -> authority folds down to U0, illumination BLIND
  assert.equal(computeLiveness(a1, t0 + 180_000), "dormant");
  assert.equal(foldEffectiveAuthority("dormant", "U2", true), "U0");
  assert.equal(computeIllumination("dormant", a1), "BLIND");

  // Anomaly caps U2 down to U1
  assert.equal(foldEffectiveAuthority("anomaly", "U2", true), "U1");
  assert.equal(foldEffectiveAuthority("anomaly", "U0", true), "U0");
  assert.equal(foldEffectiveAuthority("alive", "U2", false), "U0");

  // Alive WITHOUT settled receipt -> PROVISIONAL (never ILLUMINATED)
  const noRec = normalizeHeartbeatInput({ entity_id: "edge:live.meridianlabs.cloud", interval_s: 60 }, t0);
  const aNoRec = await chainHeartbeatAtom(noRec.atomCore, GENESIS_HASH, 1);
  assert.equal(computeIllumination("alive", aNoRec), "PROVISIONAL");
});

test("Kimi SET-01: missing, unrelated and unsettled receipts never light the bulb (idp#9177 P7)", async () => {
  const t0 = 1_700_000_000_000;
  const entity = "edge:live.meridianlabs.cloud";
  const settledHere = "a".repeat(64);
  const settledElsewhere = "b".repeat(64);
  const unsettled = "c".repeat(64);
  const missing = "d".repeat(64);
  const ledger = buildSettledReceiptIndex([
    { receipt_sha256: settledHere, certified: true, verdict: "CERTIFIED", providers_tested: [entity] },
    { receipt_sha256: settledElsewhere, certified: true, verdict: "CERTIFIED", providers_tested: ["provider:other"] },
    { receipt_sha256: unsettled, certified: false, verdict: "UNCERTIFIED", providers_tested: [entity] },
  ]);
  const atomWith = async (receipt) => {
    const n = normalizeHeartbeatInput(
      { entity_id: entity, interval_s: 60, authority: { granted: "U2", receipt_sha256: receipt } },
      t0,
    );
    assert.equal(n.ok, true, n.error);
    return chainHeartbeatAtom(n.atomCore, GENESIS_HASH, 1);
  };
  const expectations = [
    [settledHere, "ILLUMINATED", "settled"],
    [missing, "PROVISIONAL", "receipt_not_in_ledger"],
    [settledElsewhere, "PROVISIONAL", "receipt_for_other_work"],
    [unsettled, "PROVISIONAL", "receipt_not_settled"],
  ];
  for (const [receipt, light, why] of expectations) {
    const atom = await atomWith(receipt);
    assert.equal(computeIllumination("alive", atom, ledger), light, receipt.slice(0, 4));
    assert.equal(resolveSettledReceipt(atom, ledger).why, why);
  }
});

test("Tempo SHA-256 atom chain detects tampering fail-closed", async () => {
  const t0 = 1_700_000_000_000;
  const n1 = normalizeHeartbeatInput({ entity_id: "liveness:tempo-node", receipt_sha256: "b".repeat(64) }, t0);
  const a1 = await chainHeartbeatAtom(n1.atomCore, GENESIS_HASH, 1);
  const n2 = normalizeHeartbeatInput({ entity_id: "liveness:tempo-node", receipt_sha256: "c".repeat(64) }, t0 + 5000);
  const a2 = await chainHeartbeatAtom(n2.atomCore, a1.atom_hash, 2);

  assert.equal((await verifyAtomChain([a1, a2])).valid, true);

  // Tamper with a1 cost -> chain verification MUST fail at index 0
  const tampered = structuredClone(a1);
  tampered.cost.cost_usd = 999;
  const res = await verifyAtomChain([tampered, a2]);
  assert.equal(res.valid, false);
  assert.equal(res.broken_at, 0);
});

test("evaluateHeartbeats reports unseen canonical estate entities truthfully as BLIND", async () => {
  const report = await evaluateHeartbeats({}, Date.now());
  assert.equal(report.total_entities, ESTATE_HEARTBEAT_ENTITIES.length);
  assert.equal(report.illumination.BLIND, ESTATE_HEARTBEAT_ENTITIES.length);
  assert.equal(report.illumination.ILLUMINATED, 0);
  assert.equal(report.authority.U0, ESTATE_HEARTBEAT_ENTITIES.length);
  assert.ok(report.entities.every((e) => e.pulsing === false && e.liveness === "dormant"));
});

test("Worker /api/heartbeats enforces fail-closed auth, chains atoms in DO, and mirrors into /snapshot", async () => {
  const env = makeEnv();
  // Anonymous reads and writes must be 401
  assert.equal((await worker.fetch(new Request("https://live.meridianlabs.cloud/api/heartbeats"), env)).status, 401);
  assert.equal(
    (await worker.fetch(new Request("https://live.meridianlabs.cloud/api/heartbeats", { method: "POST", body: "{}" }), env)).status,
    401,
  );
  assert.equal(
    (await worker.fetch(new Request("https://live.meridianlabs.cloud/api/heartbeats/edge%3Alive.meridianlabs.cloud/atoms"), env)).status,
    401,
  );

  // Authenticated POST with invalid Tempo internal kind -> 422
  const badRes = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/api/heartbeats", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.LIVE_STATE_INGEST_TOKEN}`,
      },
      body: JSON.stringify({ entity_id: "edge:live.meridianlabs.cloud", tempo_kind: "checkpoint" }),
    }),
    env,
  );
  assert.equal(badRes.status, 422);

  // A single-principal diagnostic record is NOT independently certified.
  // The Lightbulb must not grant illumination even when all seven flags pass.
  const certRes = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/api/delivery/certifications", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.LIVE_STATE_INGEST_TOKEN}`,
      },
      body: JSON.stringify({
        run_id: "heartbeat-ledger",
        founder_interventions: 0,
        providers_tested: ["edge:live.meridianlabs.cloud", "liveness:tempo-node"],
        tests: Object.fromEntries(
          COMPULSORY_CERT_TESTS.map((k) => [
            k,
            { passed: true, receipt_sha256: createHash("sha256").update(k).digest("hex"), detail: "ok" },
          ]),
        ),
      }),
    }),
    env,
  );
  assert.equal(certRes.status, 201);
  const diagnostic = (await certRes.json()).certification;
  assert.equal(diagnostic.synthetic_passed,true);
  assert.equal(diagnostic.certified,false);
  const settledReceipt = diagnostic.receipt_sha256;

  // Authenticated POST of two chained heartbeats
  const r1 = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/api/heartbeats", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.LIVE_STATE_INGEST_TOKEN}`,
      },
      body: JSON.stringify([
        {
          entity_id: "edge:live.meridianlabs.cloud",
          tempo_kind: "heartbeat",
          source: "tempo-probe",
          authority: { granted: "U2", receipt_sha256: settledReceipt, ed25519_verified: true },
          capability: { http_status: 200, verdict: "OK" },
          cost: { latency_ms: 19 },
        },
        {
          entity_id: "liveness:tempo-node",
          tempo_kind: "presence",
          source: "tempo-node",
          authority: { granted: "U2", receipt_sha256: settledReceipt, ed25519_verified: true },
          capability: { verdict: "OK" },
        },
      ]),
    }),
    env,
  );
  assert.equal(r1.status, 200);
  const posted = await r1.json();
  assert.equal(posted.accepted, 2);
  assert.equal(posted.receipts[0].illumination, "PROVISIONAL");

  // GET /api/heartbeats shows 2 PROVISIONAL and rest BLIND (never fake green)
  const listRes = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/api/heartbeats", {
      headers: { authorization: `Bearer ${env.LIVE_STATE_READ_TOKEN}` },
    }),
    env,
  );
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.equal(listed.chains_valid, true);
  assert.equal(listed.illumination.ILLUMINATED, 0);
  assert.equal(listed.illumination.PROVISIONAL, 2);
  assert.equal(listed.illumination.BLIND, ESTATE_HEARTBEAT_ENTITIES.length - 2);

  // GET /api/heartbeats/:id/atoms returns full molecular 7-axis atom + verified chain
  const atomsRes = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/api/heartbeats/edge%3Alive.meridianlabs.cloud/atoms", {
      headers: { authorization: `Bearer ${env.LIVE_STATE_READ_TOKEN}` },
    }),
    env,
  );
  assert.equal(atomsRes.status, 200);
  const atomsBody = await atomsRes.json();
  assert.equal(atomsBody.atom_count, 1);
  assert.equal(atomsBody.chain_valid, true);
  assert.equal(atomsBody.atoms[0].authority.receipt_sha256, settledReceipt);

  // Verify One-Buffer mirror into /snapshot
  const snapRes = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/snapshot", {
      headers: { authorization: `Bearer ${env.LIVE_STATE_READ_TOKEN}` },
    }),
    env,
  );
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json();
  assert.ok(snap.subjects["heartbeat:edge:live.meridianlabs.cloud"]);
  assert.equal(snap.subjects["heartbeat:edge:live.meridianlabs.cloud"].value.illumination, "PROVISIONAL");

  // Founder Surface HTML carries the Heartbeats lens & atomic inspector
  const html = await (await worker.fetch(new Request("https://live.meridianlabs.cloud/"), env)).text();
  assert.ok(html.includes('data-lens="heartbeats"'));
  assert.ok(html.includes('id="view-heartbeats"'));
  assert.ok(html.includes("/api/heartbeats"));
});


test("AI Studio intake heartbeat kind is accepted without widening Tempo kinds", () => {
  for (const [tempo_kind, verdict] of [["heartbeat", "RUNNING"], ["heartbeat", "INTEGRATED"], ["anomaly", "FAILED"]]) {
    const input = { entity_id: "sync:aistudio-argon-intake", tempo_kind, verdict, interval_s: 1800, device_ts: Date.now() };
    assert.equal(normalizeHeartbeatInput(input).ok, true);
  }
  assert.equal(normalizeHeartbeatInput({ entity_id: "sync:aistudio-argon-intake", tempo_kind: "beat" }).ok, false);
});
