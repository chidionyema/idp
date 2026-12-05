// Layer 2: a seeded, deterministic fuzz of every instruction door (#9172). The generator is a fixed-seed PRNG, so every
// run sees the same hostile requests. Invariants, not expected outputs (no oracle needed): no request is ever a 5xx; an
// unauthenticated write is never a 2xx; a refused request leaves the store byte-identical; every stored record keeps its
// content-addressed id and a hash chain that recomputes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { canonicalJson, sha256Hex, INST_PREFIX } from "../src/instruction-custody.mjs";

function memoryState() {
  const m = new Map();
  const storage = {
    async get(k) { return structuredClone(m.get(k)); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { return m.delete(k); },
    async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)])); },
    async transaction(fn) {
      const snap = new Map([...m].map(([k, v]) => [k, structuredClone(v)]));
      try { return await fn(storage); } catch (e) { m.clear(); for (const [k, v] of snap) m.set(k, v); throw e; }
    },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  return { storage, getWebSockets: () => [], acceptWebSocket() {}, _m: m };
}

function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const ROUTES = ["/api/instructions/intake", "/api/instructions/summary", "/api/instructions/coverage", "/api/instructions/work-packet", "/api/instructions/actions", "/api/instructions/adversarial-backfill", "/api/instructions/founder", "/api/instructions/telegram", "/api/instructions/inst-0123456789abcdef/clarify", "/api/instructions/inst-0123456789abcdef/scenarios/adv-fail-closed/verify", "/instructions", "/api/instructions/action-watch"];
const PATH_MUTATIONS = [(p) => p, (p) => `${p}/`, (p) => `${p}/..`, (p) => p.replace("/api/", "/api/%2e%2e/"), (p) => `${p}%00`, (p) => `${p}%2f..%2f`, (p) => p.toUpperCase(), (p) => `${p}?x=${"y".repeat(2000)}`, (p) => `${p};a=b`, (p) => `${p}#frag`, (p) => p.replace(/\//g, "//")];
const METHODS = ["GET", "POST", "POST", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"];
const AUTHS = [null, "Bearer i-secret", "Bearer r-secret", "Bearer ", "Bearer a.b.c", "Basic aTpz", "bearer i-secret", "Bearer i-secret ", "i-secret", `Bearer ${"x".repeat(5000)}`, "Bearer eyJhbGciOiJub25lIn0.e30."];
const STRINGS = ["", " ", "x", "x".repeat(70000), "\u0000", "\u202e", "\ud83d\ude00", "\u00e9\u0301", "../../etc/passwd", "https://evil.example", "javascript:alert(1)", "<script>", "'; DROP TABLE x;--", "${jndi:ldap://x}", "{{7*7}}", "-1", "0", "NaN", "\r\nX: y", "inst-0123456789abcdef", "a".repeat(64)];
const pick = (r, a) => a[Math.floor(r() * a.length)];
function value(r, depth = 0) {
  const k = r();
  if (k < 0.3) return pick(r, STRINGS);
  if (k < 0.45) return pick(r, [0, 1, -1, 1.5, 2 ** 53, Number.MAX_SAFE_INTEGER, 1e308]);
  if (k < 0.55) return pick(r, [true, false, null]);
  if (depth > 4) return "deep";
  if (k < 0.75) return Array.from({ length: Math.floor(r() * 4) }, () => value(r, depth + 1));
  const o = {};
  for (let i = 0; i < Math.floor(r() * 5); i++) o[pick(r, ["prompt", "verbatim_text", "text", "actor", "surface", "provider", "scenarios", "issue", "agent", "paths", "claim_url", "observed", "surface_id", "status", "door", "falsifier_receipt_sha256", "answer", "receipt_sha256", "refusal_receipt_sha256", "production_evidence_url", "attested_identity", "attested_actor", "verified_by", "__proto__", "constructor", "source_issue"])] = value(r, depth + 1);
  return o;
}
function body(r) {
  const k = r();
  if (k < 0.1) return undefined;
  if (k < 0.2) return pick(r, ["not json", "{", "[", "null", "\u0000", "{\"a\":", "[1,2", "42", "\"s\""]);
  return JSON.stringify(value(r));
}

function rig() {
  const st = memoryState();
  const obj = new EstateLiveStateDO(st, {});
  const env = { LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) }, LIVE_STATE_READ_TOKEN: "r-secret", LIVE_STATE_INGEST_TOKEN: "i-secret", COMMIT_SHA: "fuzz", TELEGRAM_WEBHOOK_SECRET: "tg-secret", TELEGRAM_FOUNDER_CHAT_ID: "42" };
  return { st, env, send: (req) => worker.fetch(req, env) };
}
const snapshot = (st) => JSON.stringify([...st._m].sort(([a], [b]) => (a < b ? -1 : 1)));

async function chainOk(rec) {
  let prev = "0".repeat(64);
  for (const h of rec.history_chain ?? []) {
    if (h.prev_hash !== prev) return false;
    const want = await sha256Hex(`${prev}|${canonicalJson({ seq: h.seq, event: h.event, actor: h.actor, ts_ms: h.ts_ms, detail: h.detail })}`);
    if (h.hash !== want) return false;
    prev = h.hash;
  }
  return true;
}

for (const seed of [1, 20261205, 987654321]) {
  test(`fuzz seed ${seed}: no 5xx, no unauthenticated write, a refusal changes nothing, every record keeps its identity and chain`, async () => {
    const r = prng(seed);
    const { st, send } = rig();
    // a few good instructions first, so there is state to corrupt
    for (const text of ["Rotate the API token every hour and never print it.", "Show the founder every failed deploy within one minute.", "Fix it. Fix it."]) {
      const ok = await send(new Request("https://live.meridianlabs.cloud/api/instructions/intake", { method: "POST", headers: { authorization: "Bearer i-secret", "content-type": "application/json" }, body: JSON.stringify({ prompt: text, actor: "a", source_issue: 5 }) }));
      assert.equal(ok.status, 201);
    }
    let refused = 0;
    for (let i = 0; i < 160; i++) {
      const method = pick(r, METHODS);
      const path = pick(r, PATH_MUTATIONS)(pick(r, ROUTES));
      const auth = pick(r, AUTHS);
      const headers = { ...(auth ? { authorization: auth } : {}), ...(r() < 0.6 ? { "content-type": "application/json" } : {}), ...(r() < 0.2 ? { origin: pick(r, ["https://evil.example", "null", "https://live.meridianlabs.cloud"]) } : {}), ...(r() < 0.1 ? { cookie: pick(r, ["aei_session=forged", "aei_session=", "x"]) } : {}) };
      const tg = r();
      if (tg < 0.3) headers["x-telegram-bot-api-secret-token"] = pick(r, ["tg-secret", "tg-secre", "", "tg-secret ", "x".repeat(4000)]);
      const credentialed = Boolean(headers.cookie) || headers["x-telegram-bot-api-secret-token"] === "tg-secret";
      const b = method === "GET" || method === "HEAD" || method === "OPTIONS" ? undefined : body(r);
      const before = snapshot(st);
      let res;
      try {
        res = await send(new Request(`https://live.meridianlabs.cloud${path}`, { method, headers, body: b }));
      } catch (e) {
        assert.fail(`seed ${seed} #${i}: ${method} ${path.slice(0, 80)} threw ${e.message}`);
      }
      const label = `seed ${seed} #${i}: ${method} ${path.slice(0, 80)} auth=${String(auth).slice(0, 20)}`;
      assert.ok(res.status < 500, `${label} -> ${res.status}`);
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && (!auth || !/^Bearer (i-secret|[^ ]+\.[^ ]+\.[^ ]*)$/.test(auth)) && !credentialed) {
        assert.ok(res.status >= 400, `${label}: an unauthenticated write was ${res.status}`);
      }
      if (res.status >= 400) {
        refused += 1;
        assert.equal(snapshot(st), before, `${label} -> ${res.status} changed the store`);
      }
    }
    assert.ok(refused > 60, "the fuzz exercised the refusal paths");
    for (const [k, rec] of await st.storage.list({ prefix: INST_PREFIX })) {
      assert.equal(rec.instruction_id, `inst-${(await sha256Hex(rec.verbatim_text)).slice(0, 16)}`, `${k} keeps its content-addressed id`);
      assert.ok(await chainOk(rec), `${k} keeps a hash chain that recomputes`);
    }
  });
}
