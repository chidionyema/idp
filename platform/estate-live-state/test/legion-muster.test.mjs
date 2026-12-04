// Falsifiers for LEGION MUSTER live telemetry emitter (#7775 / #7927).
import test from "node:test";
import assert from "node:assert/strict";
import { eventProblem } from "../src/fold.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { CANONICAL_FORMATIONS, buildLegionMuster } from "../scripts/legion-muster-lib.mjs";

function makeDO() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async transaction(fn) { return fn(storage); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  return new EstateLiveStateDO({ storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
}

test("buildLegionMuster: fail-closed BLIND when runner or run feed is unreachable (never fake 0 healthy)", () => {
  const { payload, events } = buildLegionMuster({
    runners: null,
    runnersError: "HTTP 403 runner endpoint inaccessible",
    runs: [],
    now: 1_796_250_000_000,
  });
  assert.equal(payload.blind, true);
  assert.match(payload.error, /runners: HTTP 403/);
  const fleet = events.find((e) => e.kind === "legion-muster" && e.subject === "fleet");
  assert.equal(fleet.status, "BLIND");
  assert.match(fleet.reason, /runners: HTTP 403/);
  for (const e of events) {
    assert.equal(eventProblem(e), null, JSON.stringify(e));
  }
});

test("buildLegionMuster: unverified formations never upgrade to certified without verified+negative_control+sha256", () => {
  const { payload } = buildLegionMuster({
    runners: [],
    runs: [],
    formationReceipts: [
      { id: "sniper", verified: true, negative_control_passed: false, receipt_sha256: "a".repeat(64) },
      { id: "phalanx", verified: true, negative_control_passed: true, receipt_sha256: "not-a-sha" },
      { id: "pipeline", demonstrated: true },
      { id: "sieve", verified: true, negative_control_passed: true, receipt_sha256: "b".repeat(64) },
    ],
    now: 1_796_250_000_000,
  });
  assert.equal(payload.formations.length, CANONICAL_FORMATIONS.length);
  const byId = Object.fromEntries(payload.formations.map((f) => [f.id, f.policy_status]));
  assert.equal(byId.sniper, "unverified");
  assert.equal(byId.phalanx, "unverified");
  assert.equal(byId.pipeline, "partial");
  assert.equal(byId.sieve, "certified");
  assert.equal(payload.summary.certified_formations, 1);
});

test("buildLegionMuster: folds live workers, sessions, lanes, and formations cleanly through EstateLiveStateDO", async () => {
  const now = Date.now();
  const { payload, events } = buildLegionMuster({
    runners: [],
    runs: [
      {
        databaseId: 46652996967,
        status: "completed",
        conclusion: "success",
        createdAt: new Date(now - 120_000).toISOString(),
        updatedAt: new Date(now - 60_000).toISOString(),
      },
      {
        databaseId: 46882033693,
        status: "completed",
        conclusion: "failure",
        createdAt: new Date(now - 300_000).toISOString(),
        updatedAt: new Date(now - 240_000).toISOString(),
      },
    ],
    sessions: [
      {
        session_id: "sess-01",
        agent: "pi-cloud",
        model: "MiniMax-M3.1-Flash",
        status: "running",
        updated_at: now - 5_000,
      },
    ],
    fitnessRecords: [
      {
        schema: "estate.lane-fitness.v1",
        provider: "minimax",
        model: "MiniMax-M3.1-Flash",
        verdict: "FIT",
        expires_at: new Date(now + 3_600_000).toISOString(),
      },
      {
        schema: "estate.lane-fitness.v1",
        provider: "openrouter",
        model: "nvidia/nemotron-3.5-lightning:free",
        verdict: "UNFIT",
        expires_at: new Date(now + 3_600_000).toISOString(),
      },
    ],
    now,
  });

  assert.equal(payload.blind, false);
  assert.equal(payload.error, null);
  assert.equal(payload.summary.registered_self_hosted, 0);
  assert.equal(payload.summary.active_workers, 2);
  assert.equal(payload.summary.fit_lanes, 1);
  assert.equal(payload.summary.certified_formations, 0);
  // Quota is never fabricated when unmeasured.
  assert.equal(payload.lanes[0].quota_pct, null);
  assert.equal(payload.lanes[0].state, "up");
  assert.equal(payload.lanes[1].state, "refused");

  for (const e of events) {
    assert.equal(eventProblem(e), null, JSON.stringify(e));
  }

  // Fold every emitted event through real EstateLiveStateDO and verify /snapshot readback.
  const obj = makeDO();
  const ap = await obj.fetch(
    new Request("https://live.meridianlabs.cloud/append", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(events),
    }),
  );
  assert.equal(ap.status, 200);
  const snapRes = await obj.fetch(new Request("https://live.meridianlabs.cloud/snapshot"));
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json();
  assert.equal(snap.subjects["legion-muster:fleet"].status, "DIRECT");
  assert.equal(snap.subjects["legion-worker:gha-46652996967"].value.state, "up");
  assert.equal(snap.subjects["legion-worker:session-sess-01"].value.lease_id, "agent-session:sess-01");
  assert.equal(snap.subjects["legion-lane:minimax/MiniMax-M3.1-Flash"].value.fitness_score, 1);
  assert.equal(snap.subjects["legion-formation:centurion"].value.policy_status, "unverified");
});
