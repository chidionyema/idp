// Falsifiers for LIGHTSPEED Event-Driven Wake Layer (ported from Kimi #8981).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { PromoterDO } from "../src/index.ts";
import {
  type BatchRecord,
  claimIssue,
  classifyVerdict,
  createWakeState,
  emitWakes,
  laneInPartition,
  sweepEscalations,
  wakeEventId,
} from "../src/wake.ts";

function fakeSqlState() {
  const kv = new Map<string, string>();
  const sql = {
    exec(q: string, ...b: unknown[]) {
      if (q.startsWith("CREATE TABLE")) return { toArray: () => [] };
      if (q.startsWith("SELECT v FROM kv WHERE k = 'main'")) {
        return { toArray: () => (kv.has("main") ? [{ v: kv.get("main") }] : []) };
      }
      if (q.startsWith("SELECT v FROM kv WHERE k = ?")) {
        const k = String(b[0]);
        return { toArray: () => (kv.has(k) ? [{ v: kv.get(k) }] : []) };
      }
      if (q.startsWith("INSERT INTO kv (k, v) VALUES (?, ?)")) {
        kv.set(String(b[0]), String(b[1]));
        return { toArray: () => [] };
      }
      return { toArray: () => [] };
    },
  };
  return { storage: { sql } };
}

test("classifyVerdict and claimIssue handle landed, fix, infra, and in-flight outcomes", () => {
  assert.equal(classifyVerdict({ id: "b1", outcome: "landed", verdict_at: 10, members: [] }), "landed");
  assert.equal(classifyVerdict({ id: "b2", outcome: "red", action: "runner-admission-hold", verdict_at: 11, members: [] }), "infra");
  assert.equal(classifyVerdict({ id: "b3", outcome: "red", action: "park", verdict_at: 12, members: [] }), "fix");
  assert.equal(classifyVerdict({ id: "b4", outcome: "retried", verdict_at: 13, members: [] }), null);
  assert.equal(claimIssue("lane/8981-greenlane-wake"), 8981);
  assert.equal(claimIssue("lane/kimi-pulse-8898"), 8898);
  assert.equal(claimIssue("lane/no-issue-here"), null);
});

test("emitWakes is idempotent, suppresses infra holds, and detects cross-lane flakes", () => {
  const ws = createWakeState();
  const history: BatchRecord[] = [
    {
      id: "b10",
      base: "main123",
      outcome: "red",
      action: "runner-admission-hold",
      reason: "no runner available",
      verdict_at: 100,
      members: ["lane/8801-infra"],
      heads: ["aaa111"],
    },
    {
      id: "b11",
      base: "main123",
      outcome: "red",
      action: "park",
      reason: "DBG-022 timeout talking to registry at 12345",
      verdict_at: 200,
      members: ["lane/8802-first"],
      heads: ["bbb222"],
    },
    {
      id: "b12",
      base: "main123",
      outcome: "red",
      action: "park",
      reason: "DBG-022 timeout talking to registry at 99999",
      verdict_at: 250,
      members: ["lane/8803-second"],
      heads: ["ccc333"],
    },
    {
      id: "b13",
      base: "main123",
      outcome: "landed",
      verdict_at: 300,
      members: ["lane/8804-done"],
      heads: ["ddd444"],
    },
  ];

  const r1 = emitWakes(history, ws, { nowSec: 320 });
  assert.equal(ws.counters.infra_wakes_suppressed_total, 1);
  assert.equal(r1.emitted.length, 3);
  assert.equal(r1.emitted[0].flake_suspect, false);
  assert.ok(r1.emitted[0].brief.includes("FIX AND REPUSH"));
  assert.ok(r1.emitted[0].brief.includes("DBG-022"));
  // Second distinct lane hitting same normalized failure fingerprint flips flake_suspect=true!
  assert.equal(r1.emitted[1].flake_suspect, true);
  assert.ok(r1.emitted[1].brief.includes("SUSPECTED INFRASTRUCTURE FLAKE"));
  assert.equal(ws.counters.flake_wakes_suppressed_total, 1);
  assert.ok(r1.emitted[2].brief.includes("STAND DOWN"));

  // Replaying exact same history is a strict no-op (watermark + event_id idempotency).
  const r2 = emitWakes(history, ws, { nowSec: 330 });
  assert.equal(r2.emitted.length, 0);
  // Even if watermark is reset, posted event_ids suppress duplicates explicitly.
  ws.watermark = 0;
  const r3 = emitWakes(history, ws, { nowSec: 340 });
  assert.equal(r3.emitted.length, 0);
  assert.equal(ws.counters.duplicates_suppressed_total, 4);
});

test("sweepEscalations escalates unacted fix past SLA once and skips lanes with new heads", () => {
  const ws = createWakeState();
  emitWakes(
    [
      {
        id: "b20",
        outcome: "red",
        verdict_at: 1000,
        members: ["lane/8898-stalled", "lane/8899-moved"],
        heads: ["head-old-1", "head-old-2"],
      },
    ],
    ws,
    { nowSec: 1000 },
  );

  // Before SLA -> 0 escalations.
  assert.equal(sweepEscalations(ws, {}, { nowSec: 2000, slaSec: 1800 }).escalations.length, 0);

  // Past SLA: stalled escalates once; moved pushed new head so skipped.
  const sw = sweepEscalations(
    ws,
    { "lane/8898-stalled": "head-old-1", "lane/8899-moved": "head-new-2" },
    { nowSec: 3000, slaSec: 1800 },
  );
  assert.equal(sw.escalations.length, 1);
  assert.equal(sw.escalations[0].lane, "lane/8898-stalled");
  assert.equal(sw.escalations[0].issue, 8898);
  assert.equal(ws.counters.escalations_total, 1);

  // Second sweep does not re-escalate the same event.
  assert.equal(
    sweepEscalations(
      ws,
      { "lane/8898-stalled": "head-old-1", "lane/8899-moved": "head-new-2" },
      { nowSec: 4000, slaSec: 1800 },
    ).escalations.length,
    0,
  );
});

test("laneInPartition partitions lanes disjointly and fails closed on invalid bounds", () => {
  const lanes = Array.from({ length: 40 }, (_, i) => `lane/kimi-${8800 + i}`);
  for (const lane of lanes) {
    const hits = [0, 1, 2, 3].filter((idx) => laneInPartition(lane, idx, 4));
    assert.equal(hits.length, 1);
  }
  assert.throws(() => laneInPartition("lane/x", 4, 4), /BLIND/);
  assert.ok(wakeEventId({ id: "b1", outcome: "red", verdict_at: 1, members: [] }, "lane/Kimi_Pulse", "fix").includes("kimi-pulse"));
});

test("Worker HTTP /wake/emit, /wake/sweep, /wake/metrics fail closed unauthenticated and persist in PromoterDO", async () => {
  const env = {
    MODE: "production",
    TARGET_BRANCH: "main",
    REPO: "chidionyema/idp",
    COMMIT_SHA: "wake-sha",
    FOUNDER_PUBLIC_KEY_PEM: "",
    VERIFIER_KEY: "v-key",
    WEBHOOK_SECRET: "w-sec",
    ADMIT_TOKEN: "a-tok",
    PROMOTE_TOKEN: "p-tok",
    GITHUB_TOKEN: "gh-tok",
    PROMOTER: null as unknown as { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } },
  };
  const doInst = new PromoterDO(fakeSqlState(), env);
  env.PROMOTER = { idFromName: (n) => n, get: () => ({ fetch: (r) => doInst.fetch(r) }) };

  // Unauthenticated must be 401.
  const unauth = await worker.fetch(new Request("https://lightspeed.meridianlabs.cloud/wake/metrics"), env);
  assert.equal(unauth.status, 401);

  // Emit wakes via POST /wake/emit.
  const emitRes = await worker.fetch(
    new Request("https://lightspeed.meridianlabs.cloud/wake/emit", {
      method: "POST",
      headers: { Authorization: "Bearer p-tok", "Content-Type": "application/json" },
      body: JSON.stringify({
        now_sec: 1000,
        history: [
          { id: "b99", outcome: "red", verdict_at: 990, members: ["lane/8981-wake"], heads: ["h1"] },
        ],
      }),
    }),
    env,
  );
  assert.equal(emitRes.status, 200);
  const emitBody = (await emitRes.json()) as { emitted: unknown[]; counters: { posted_total: number } };
  assert.equal(emitBody.emitted.length, 1);
  assert.equal(emitBody.counters.posted_total, 1);

  // Sweep past SLA via POST /wake/sweep.
  const sweepRes = await worker.fetch(
    new Request("https://lightspeed.meridianlabs.cloud/wake/sweep", {
      method: "POST",
      headers: { Authorization: "Bearer p-tok", "Content-Type": "application/json" },
      body: JSON.stringify({ now_sec: 3000, sla_sec: 1800, current_lane_heads: { "lane/8981-wake": "h1" } }),
    }),
    env,
  );
  assert.equal(sweepRes.status, 200);
  const sweepBody = (await sweepRes.json()) as { escalations: unknown[] };
  assert.equal(sweepBody.escalations.length, 1);

  // Read durable counters via GET /wake/metrics.
  const metRes = await worker.fetch(
    new Request("https://lightspeed.meridianlabs.cloud/wake/metrics", {
      headers: { Authorization: "Bearer p-tok" },
    }),
    env,
  );
  assert.equal(metRes.status, 200);
  const metBody = (await metRes.json()) as { counters: { posted_total: number; escalations_total: number } };
  assert.equal(metBody.counters.posted_total, 1);
  assert.equal(metBody.counters.escalations_total, 1);
});
