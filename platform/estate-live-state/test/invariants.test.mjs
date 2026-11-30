// Falsifiers for the edge invariant console: what the page's data says when the sensor is fine,
// silent or lying, and that the data stays behind the read token.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { cloudEvents } from "../scripts/invariants-forward.mjs";
import { invariantRows, PAGE } from "../src/invariants.mjs";

const NOW = Date.UTC(2026, 10, 30, 23, 30, 0);

function memoryState() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix))); },
    async transaction(fn) { return fn(storage); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  return { storage, getWebSockets: () => [], acceptWebSocket() {} };
}

function rig() {
  const obj = new EstateLiveStateDO(memoryState(), {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (r) => obj.fetch(r) }) },
    LIVE_STATE_READ_TOKEN: "r",
    LIVE_STATE_INGEST_TOKEN: "i",
  };
  const call = (path, init = {}, tok) =>
    worker.fetch(
      new Request("https://live.meridianlabs.cloud" + path, {
        ...init,
        headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(init.headers ?? {}) },
      }),
      env,
    );
  return { call };
}

const laptopEvent = (id, status, ts) => ({
  source: "invariant-watch@laptop",
  kind: "invariant",
  subject: id,
  ts,
  status: "DIRECT",
  value: { status, title: id, console: "ADMISSION", value: 1, detail: "d", checked_at: ts / 1000, changed_at: null },
  interval_s: 120,
});

test("a laptop sensor silent past twice its interval is BLIND with no value, never its last numbers", async () => {
  const { call } = rig();
  await call("/append", { method: "POST", body: JSON.stringify([laptopEvent("gate.bypass_5m", "GO", Date.now() - 600_000)]) }, "i");
  const d = await (await call("/invariants/data", {}, "r")).json();
  assert.equal(d.rows[0].status, "BLIND");
  assert.equal(d.rows[0].value, null);
  assert.match(d.rows[0].detail, /stale: \d+s old, interval 120s/);
  assert.equal(d.verdict, "NO-GO");
});

test("an unreachable cloud check is a WARNING, never a pass", async () => {
  const ev = await cloudEvents(async () => {
    throw new Error("down");
  }, NOW);
  assert.ok(ev.every((e) => e.value.status === "WARNING" && e.value.value === "no answer"));
});

test("/seal returning anything but 410 is a WARNING", async () => {
  const ev = await cloudEvents(async (u) => ({ status: String(u).includes("/seal") ? 405 : 200 }), NOW);
  assert.equal(ev.find((e) => e.subject === "cloud.seal_retired").value.status, "WARNING");
  assert.equal(ev.find((e) => e.subject === "cloud.router_health").value.status, "GO");
});

test("the page is public, the data is not", async () => {
  const { call } = rig();
  const page = await call("/invariants");
  assert.equal(page.status, 200);
  assert.equal(await page.text(), PAGE);
  assert.equal((await call("/invariants/data")).status, 401);
  assert.equal((await call("/invariants/data", {}, "wrong")).status, 401);
});

test("end to end: events in, NO-GO out, worst first, every row timed", async () => {
  const { call } = rig();
  const now = Date.now();
  const events = [laptopEvent("a", "GO", now - 3000), laptopEvent("b", "WARNING", now - 2000)];
  const put = await call("/append", { method: "POST", body: JSON.stringify(events) }, "i");
  assert.equal(put.status, 200);
  const d = await (await call("/invariants/data", {}, "r")).json();
  assert.equal(d.verdict, "NO-GO");
  assert.equal(d.rows[0].id, "b");
  assert.ok(d.rows.every((r) => typeof r.read_at_ms === "number" && typeof r.reported_at_ms === "number"));
});

test("all GO is GO", async () => {
  const { call } = rig();
  await call("/append", { method: "POST", body: JSON.stringify([laptopEvent("a", "GO", Date.now() - 1000)]) }, "i");
  assert.equal((await (await call("/invariants/data", {}, "r")).json()).verdict, "GO");
});

test("no invariant subjects at all is NO-GO, never an empty green", () => {
  assert.equal(invariantRows({ subjects: {} }, NOW).verdict, "NO-GO");
});

test("the page never puts the token in the address", () => {
  assert.ok(!/location\.(search|hash)/.test(PAGE) && PAGE.includes("Authorization:'Bearer '"));
});
