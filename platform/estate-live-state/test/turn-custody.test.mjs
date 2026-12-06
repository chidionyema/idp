// idp#9260: every AI Studio / Gemini Web turn is kept in PRIVATE custody, durably, exactly once.
import { test } from "node:test";
import assert from "node:assert/strict";

import { TURN_SCHEMA, TurnCustodyDO, custodyPath, normalizeTurn, sha256Hex } from "../src/turn-custody.mjs";

function makeStorage() {
  const m = new Map();
  const storage = {
    async get(k) { return structuredClone(m.get(k)); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
  };
  return { storage, m };
}

function makeWriter({ failTimes = 0 } = {}) {
  const files = new Map();
  let fails = failTimes;
  const put = async (path, text) => {
    if (fails > 0) { fails -= 1; throw new Error("contents HTTP 502"); }
    if (files.has(path)) return "EXISTS";
    files.set(path, text);
    return "CREATED";
  };
  return { put, files };
}

function makeLive() {
  const beats = [];
  return {
    beats,
    idFromName: (n) => n,
    get: () => ({ fetch: async (req) => { beats.push(JSON.parse(await req.text())); return new Response("{}"); } }),
  };
}

const turn = (over = {}) => ({
  schema: TURN_SCHEMA, surface: "aistudio", thread_id: "prompts/1AbC", turn_idx: 3,
  captured_at: "2026-12-05T07:00:00.000Z", text: "```ts src/app.ts\nexport const x = 1;\n```", ...over,
});

function doWith({ failTimes = 0, writer } = {}) {
  const w = makeWriter({ failTimes });
  const live = makeLive();
  const { storage, m } = makeStorage();
  const obj = new TurnCustodyDO({ storage }, { __writer: writer === undefined ? w.put : writer, LIVE_STATE: live, __now: () => Date.parse("2026-12-05T07:01:00Z") });
  return { obj, w, live, m };
}

const post = (obj, body) => obj.fetch(new Request("https://turn-custody/turn", { method: "POST", body: JSON.stringify(body) }));

test("a turn is written once to private custody under its surface, content-addressed", async () => {
  const { obj, w, live } = doWith();
  const r = await post(obj, turn());
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.custody, "KEPT");
  assert.match(body.path, /^custody\/streams\/aistudio\/2026-12-05\/prompts-1AbC\/00003-p0-[0-9a-f]{16}\.json$/);
  const kept = JSON.parse(w.files.get(body.path));
  assert.equal(kept.text, turn().text);
  assert.equal(kept.idempotency_key, body.idempotency_key);
  assert.equal(live.beats.at(-1).entity_id, "sync:turn-custody");
  assert.equal(live.beats.at(-1).metrics.committed, 1);
});

test("the same turn sent twice is one file and one record", async () => {
  const { obj, w } = doWith();
  const a = await (await post(obj, turn())).json();
  const b = await (await post(obj, turn())).json();
  assert.equal(a.path, b.path);
  assert.equal(b.deduped, true);
  assert.equal(w.files.size, 1);
});

test("a GitHub outage queues the turn durably and the clock delivers it (zero loss)", async () => {
  const { obj, w, m } = doWith({ failTimes: 1 });
  const r = await post(obj, turn({ surface: "gemini-web", thread_id: "app/abc123" }));
  assert.equal(r.status, 202);
  assert.equal((await r.json()).custody, "QUEUED");
  assert.equal(w.files.size, 0);
  assert.ok([...m.keys()].some((k) => k.startsWith("turn:pending:")), "queued before acknowledgement");
  const tick = await (await obj.fetch(new Request("https://turn-custody/tick", { method: "POST" }))).json();
  assert.equal(tick.kept, 1);
  assert.equal(w.files.size, 1);
  const stats = await (await obj.fetch(new Request("https://turn-custody/stats"))).json();
  assert.equal(stats.queued, 0);
  assert.equal(stats.by_surface["gemini-web"], 1);
});

test("an unprovisioned writer queues and says so on the founder surface, never drops", async () => {
  const { obj, live } = doWith({ writer: null });
  const r = await post(obj, turn());
  assert.equal(r.status, 202);
  assert.equal(live.beats.at(-1).verdict, "UNPROVISIONED");
  assert.equal(live.beats.at(-1).metrics.queued, 1);
});

test("forged digests, unknown surfaces and empty turns are refused", async () => {
  assert.equal((await normalizeTurn(turn({ surface: "chatgpt" }))).error, "TURN_SURFACE");
  assert.equal((await normalizeTurn(turn({ text: "", files: [] }))).error, "TURN_EMPTY");
  assert.equal((await normalizeTurn(turn({ payload_sha: "0".repeat(64) }))).error, "TURN_PAYLOAD_DIGEST");
  const bytes = new TextEncoder().encode("hello");
  const f = { path: "src/a.ts", content_b64: btoa("hello"), sha256: await sha256Hex(bytes), bytes: 5 };
  assert.equal((await normalizeTurn(turn({ files: [{ ...f, sha256: "1".repeat(64) }] }))).error, "TURN_FILE_DIGEST");
  const ok = await normalizeTurn(turn({ files: [f] }));
  assert.equal(ok.ok, true);
  assert.equal(custodyPath(ok.turn).split("/")[2], "aistudio");
});

test("idp#9260 universal surfaces (deepseek-web, agy, claude-web, browser-plane) conserve every turn and guide client quarantine on 422", async () => {
  const { obj, w } = doWith();
  for (const surface of ["deepseek-web", "chatgpt-web", "claude-web", "kimi-web", "zai-web", "agy", "browser-plane"]) {
    const r = await post(obj, turn({
      surface,
      thread_id: `t-${surface}`,
      training_provenance: { eligible: true, consent_basis: "founder-owned", pii_scrubbed: true, wave_target: 1 },
    }));
    assert.equal(r.status, 200, `${surface} must be accepted`);
    const body = await r.json();
    assert.equal(body.custody, "KEPT");
    assert.equal(body.client_action, "ACK_DELETE_FROM_OUTBOX");
  }
  const stats = await (await obj.fetch(new Request("https://turn-custody/stats"))).json();
  assert.equal(stats.committed, 7);
  assert.equal(stats.accepted_unique, 7);
  assert.equal(stats.conservation_ok, true);
  assert.equal(stats.by_surface["deepseek-web"], 1);
  assert.equal(w.files.size, 7);

  const bad = await post(obj, turn({ surface: "unregistered-vendor" }));
  assert.equal(bad.status, 422);
  const badBody = await bad.json();
  assert.equal(badBody.client_action, "QUARANTINE_NEVER_DROP");
});
