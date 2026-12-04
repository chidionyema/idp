// Falsifiers for authenticated /api/atlas, /api/fleet, /api/specialists worker routes
// and estate-live-state-wide CodeQL #832 cryptographic randomness invariant.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { ATLAS_SCHEMA, SPECIALISTS_SCHEMA } from "../src/atlas-catalog.mjs";
import { FLEET_REACTOR_SCHEMA } from "../src/fleet-reactor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "../src");

function makeRig() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))); },
    async transaction(fn) { return fn(storage); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  const obj = new EstateLiveStateDO({ storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: "r-secret",
    LIVE_STATE_INGEST_TOKEN: "i-secret",
    COMMIT_SHA: "testsha",
  };
  const call = (p, { method = "GET", headers = {}, body } = {}) =>
    worker.fetch(
      new Request(`https://live.meridianlabs.cloud${p}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { call };
}

test("authenticated /api/atlas, /api/fleet, /api/specialists fail closed (401) anonymously and answer 200 with Bearer or session cookie", async () => {
  const { call } = makeRig();

  // Negative controls: anonymous and bad Bearer refused with 401
  for (const route of ["/api/atlas", "/api/fleet", "/api/specialists"]) {
    assert.equal((await call(route)).status, 401, `${route} must refuse anonymous`);
    assert.equal((await call(route, { headers: { authorization: "Bearer wrong" } })).status, 401, `${route} must refuse wrong token`);
  }

  // Seed real subjects (capability, agent-session, concierge, optimus)
  const now = Date.now();
  const ap = await call("/append", {
    method: "POST",
    headers: { authorization: "Bearer i-secret" },
    body: [
      { source: "registry-sweep", kind: "capability-registry", subject: "main", ts: now, status: "DIRECT", value: { records: 1 }, evidence: { sha256: "deadbeef1234" } },
      { source: "registry-sweep", kind: "capability", subject: "cap:live", ts: now, status: "DIRECT", value: { kind: "service", plane: "cloud", health: "verified", owner: "idp", summary: "ok" } },
      { source: "agent-session-do", kind: "agent-session", subject: "sess-edge-1", ts: now, status: "DIRECT", value: { agent: "worker", model: "minimax", authority: "cloud", status: "RUNNING", mission: "verify" } },
      { source: "mums-concierge", kind: "concierge", subject: "eval", ts: now, status: "DIRECT", value: { ok: true, passed: 50, total: 50, purchases_enabled: false } },
      { source: "mums-concierge", kind: "concierge", subject: "money", ts: now, status: "DIRECT", value: { purchases_enabled: false, daily_spend_ceiling_gbp: 20 } },
      { source: "optimus-sweep", kind: "optimus", subject: "drift", ts: now, status: "DIRECT", value: 0 },
    ],
  });
  assert.equal(ap.status, 200);

  // Positive control 1: Bearer token
  const bearer = { authorization: "Bearer r-secret" };
  const atlasRes = await call("/api/atlas", { headers: bearer });
  assert.equal(atlasRes.status, 200);
  assert.equal(atlasRes.headers.get("cache-control"), "no-store");
  const atlas = await atlasRes.json();
  assert.equal(atlas.schema, ATLAS_SCHEMA);
  assert.equal(atlas.registry.total, 1);
  assert.equal(atlas.registry.verified, 1);
  assert.equal(atlas.transport.polling_interval_ms, 0);

  const fleetRes = await call("/api/fleet", { headers: bearer });
  assert.equal(fleetRes.status, 200);
  const fleet = await fleetRes.json();
  assert.equal(fleet.schema, FLEET_REACTOR_SCHEMA);
  assert.equal(fleet.summary.sessions_running, 1);
  assert.equal(fleet.sessions[0].controls.ws, "/sessions/sess-edge-1/ws");

  const specRes = await call("/api/specialists", { headers: bearer });
  assert.equal(specRes.status, 200);
  const spec = await specRes.json();
  assert.equal(spec.schema, SPECIALISTS_SCHEMA);
  const conc = spec.surfaces.find((s) => s.id === "concierge");
  assert.equal(conc.status, "DIRECT");
  assert.equal(conc.telemetry.purchases_enabled, false);
  assert.equal(conc.embed_policy, "link-only");

  // Positive control 2: HttpOnly aei_session cookie issued by POST /auth/session
  const login = await call("/auth/session", { method: "POST", headers: bearer });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  assert.match(cookie, /^aei_session=/);
  for (const route of ["/api/atlas", "/api/fleet", "/api/specialists"]) {
    const r = await call(route, { headers: { cookie } });
    assert.equal(r.status, 200, `${route} must accept valid aei_session cookie`);
  }
});

test("CodeQL #832 static falsifier: zero Math.random() calls in platform/estate-live-state/src/", () => {
  const files = readdirSync(SRC_DIR).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = readFileSync(path.join(SRC_DIR, file), "utf8");
    assert.doesNotMatch(text, /Math\.random\s*\(/, `${file} must not use Math.random() (CodeQL #832)`);
  }
});
