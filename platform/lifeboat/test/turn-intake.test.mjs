// idp#9260: the AI Studio / Gemini Web browser door answers its pre-flight, and every turn reaches
// PRIVATE custody before the browser hears success. The end-to-end case runs the real lifeboat
// worker against the real TurnCustodyDO behind the live state's /api/custody/turn contract
// (ingest bearer in, the object's answer out); only GitHub is faked.
import { test } from "node:test";
import assert from "node:assert/strict";

import lifeboat from "../src/index.js";
import { buildTurn, corsFor } from "../src/turn-intake.js";
import { TurnCustodyDO } from "../../estate-live-state/src/turn-custody.mjs";

const SECRET = "ingest-secret";
const INGEST = "live-ingest";

function storage() {
  const m = new Map();
  return {
    async get(k) { return structuredClone(m.get(k)); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort()); },
  };
}

function estate({ githubDown = false } = {}) {
  const kept = new Map();
  const writer = async (path, text) => {
    if (githubDown) throw new Error("contents HTTP 503");
    if (kept.has(path)) return "EXISTS";
    kept.set(path, text);
    return "CREATED";
  };
  const live = { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("{}") }) };
  const custody = new TurnCustodyDO({ storage: storage() }, { __writer: writer, LIVE_STATE: live });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== "https://live.test/api/custody/turn") throw new Error(`unexpected network call ${url}`);
    const req = new Request(url, init);
    if (req.headers.get("authorization") !== `Bearer ${INGEST}`) return new Response('{"error":"unauthorized"}', { status: 401 });
    return custody.fetch(new Request("https://turn-custody/turn", { method: "POST", body: await req.text() }));
  };
  const env = { AI_STUDIO_INGEST_SECRET: SECRET, LIVE_STATE_INGEST_TOKEN: INGEST, LIVE_STATE_URL: "https://live.test" };
  return { env, kept, restore: () => { globalThis.fetch = realFetch; } };
}

const turnBody = (text = "```ts src/a.ts\nexport const a = 1;\n```") =>
  JSON.stringify({ source: "stream", turn: { thread_id: "prompts/xyz", turn_idx: 7, text, captured_at: "2026-12-05T07:00:00Z" } });

const req = (origin, init = {}) => new Request("https://lifeboat.test/api/ingest/stream", {
  method: "POST",
  ...init,
  headers: { origin, "content-type": "application/json", "x-genesis-ingest-token": SECRET, ...(init.headers || {}) },
});

test("pre-flight is answered for AI Studio and Gemini Web only, never '*'", async () => {
  for (const origin of ["https://aistudio.google.com", "https://gemini.google.com"]) {
    const r = await lifeboat.fetch(new Request("https://lifeboat.test/api/ingest/stream", {
      method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" },
    }), {}, {});
    assert.equal(r.status, 204, origin);
    assert.equal(r.headers.get("access-control-allow-origin"), origin);
    assert.match(r.headers.get("access-control-allow-headers"), /X-Genesis-Ingest-Token/);
    assert.match(r.headers.get("access-control-allow-headers"), /X-Meridian-Idempotency-Key/);
  }
  const evil = await lifeboat.fetch(new Request("https://lifeboat.test/api/ingest/stream", {
    method: "OPTIONS", headers: { origin: "https://evil.example" },
  }), {}, {});
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(corsFor("*"), {});
});

test("an AI Studio turn lands in private custody end to end, once, and idp is never touched", async () => {
  const e = estate();
  try {
    const r = await lifeboat.fetch(req("https://aistudio.google.com", { body: turnBody() }), e.env, {});
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(r.headers.get("access-control-allow-origin"), "https://aistudio.google.com");
    assert.equal(body.custody.custody, "KEPT");
    assert.equal(body.public.state, "HELD");
    assert.match(body.custody.path, /^custody\/streams\/aistudio\//);
    assert.equal(JSON.parse(e.kept.get(body.custody.path)).text.includes("export const a"), true);
    const again = await (await lifeboat.fetch(req("https://aistudio.google.com", { body: turnBody() }), e.env, {})).json();
    assert.equal(again.custody.deduped, true);
    assert.equal(e.kept.size, 1);
  } finally { e.restore(); }
});

test("a Gemini Web turn is kept under its own surface", async () => {
  const e = estate();
  try {
    const body = await (await lifeboat.fetch(req("https://gemini.google.com", { body: turnBody("plan: ship it") }), e.env, {})).json();
    assert.match(body.custody.path, /^custody\/streams\/gemini-web\//);
  } finally { e.restore(); }
});

test("custody down means the browser is told to retry; success is never claimed", async () => {
  const noToken = await lifeboat.fetch(req("https://aistudio.google.com", { body: turnBody() }), { AI_STUDIO_INGEST_SECRET: SECRET }, {});
  assert.equal(noToken.status, 503);
  assert.equal((await noToken.json()).retry, true);
  const e = estate({ githubDown: true });
  try {
    const r = await lifeboat.fetch(req("https://aistudio.google.com", { body: turnBody() }), e.env, {});
    assert.equal(r.status, 202, "queued durably at the edge, delivered by the clock");
    assert.equal((await r.json()).custody.custody, "QUEUED");
  } finally { e.restore(); }
});

test("wrong token, foreign origin and a surface that contradicts the origin are refused", async () => {
  const e = estate();
  try {
    assert.equal((await lifeboat.fetch(req("https://aistudio.google.com", { body: turnBody(), headers: { "x-genesis-ingest-token": "no" } }), e.env, {})).status, 401);
    assert.equal((await lifeboat.fetch(req("https://evil.example", { body: turnBody() }), e.env, {})).status, 403);
    assert.equal((await lifeboat.fetch(req("https://aistudio.google.com", { body: turnBody(), headers: { "x-meridian-surface": "gemini-web" } }), e.env, {})).status, 422);
    assert.equal(e.kept.size, 0);
  } finally { e.restore(); }
});

test("a legacy files-only payload still becomes a kept turn", () => {
  const t = buildTurn({ files: [{ path: "src/a.ts" }] }, "aistudio", new Request("https://x/"));
  assert.equal(t.schema, "MERIDIAN-TURN-V1");
  assert.equal(t.thread_id, "unthreaded");
  assert.equal(t.files.length, 1);
});
