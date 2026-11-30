// Falsifiers for the worker and the Durable Object, run against an in-memory storage double.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { fold, snapshotHash } from "../src/fold.mjs";

function memoryState() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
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
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  return { storage, getWebSockets: () => [], acceptWebSocket() {}, _m: m };
}

function rig(secrets = {}) {
  // `in`, not a default parameter: passing read: undefined must mean "not provisioned".
  const read = "read" in secrets ? secrets.read : "r-secret";
  const ingest = "ingest" in secrets ? secrets.ingest : "i-secret";
  const obj = new EstateLiveStateDO(memoryState(), {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: read,
    LIVE_STATE_INGEST_TOKEN: ingest,
    COMMIT_SHA: "abc123",
  };
  const call = (path, { method = "GET", token, body } = {}) =>
    worker.fetch(
      new Request(`https://x${path}`, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { call, obj };
}

const good = (subject, over = {}) => ({ source: "sweep", kind: "optimus", subject, status: "DIRECT", value: 1, interval_s: 900, ...over });

test("/health needs no secret and reports the deployed sha", async () => {
  const { call } = rig();
  const r = await call("/health");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, schema: "estate-live-state.v1", zone: null, commit_sha: "abc123" });
});

test("auth fails closed: wrong token 401, no token 401, unprovisioned secret 503, read token cannot write", async () => {
  const { call } = rig();
  assert.equal((await call("/snapshot")).status, 401);
  assert.equal((await call("/snapshot", { token: "nope" })).status, 401);
  assert.equal((await call("/append", { method: "POST", token: "r-secret", body: good("a") })).status, 401, "a read token must not write");
  assert.equal((await call("/snapshot", { token: "i-secret" })).status, 401, "an ingest token must not read");
  const open = rig({ read: undefined, ingest: "" });
  assert.equal((await open.call("/snapshot", { token: "" })).status, 503, "missing secret refuses everyone, empty token included");
  assert.equal((await open.call("/append", { method: "POST", body: good("a") })).status, 503);
});

test("append then snapshot: the served hash is the hash of the fold, and 0 stays 0", async () => {
  const { call, obj } = rig();
  const w = await call("/append", { method: "POST", token: "i-secret", body: [good("a", { value: 0 }), good("b", { status: "BLIND", value: null, reason: "no producer" })] });
  assert.equal(w.status, 200);
  assert.deepEqual(await w.json(), { accepted: 2, seq: 2 });
  const snap = await (await call("/snapshot", { token: "r-secret" })).json();
  assert.equal(snap.subjects["optimus:a"].value, 0);
  assert.equal(snap.subjects["optimus:b"].status, "BLIND");
  const stored = [...(await obj.state.storage.list({ prefix: "k:" })).values()];
  assert.equal(snap.hash, await snapshotHash(fold(stored, Date.parse(snap.as_of) || Date.now())));
});

test("a batch with one bad event lands nothing", async () => {
  const { call } = rig();
  const r = await call("/append", { method: "POST", token: "i-secret", body: [good("a"), good("b", { value: undefined })] });
  assert.equal(r.status, 422);
  assert.deepEqual((await r.json()).refused.map((x) => x.i), [1]);
  const snap = await (await call("/snapshot", { token: "r-secret" })).json();
  assert.deepEqual(Object.keys(snap.subjects), [], "good event in a refused batch must not land");
});

test("producer silence flips to BLIND on the next read", async () => {
  const { call } = rig();
  await call("/append", { method: "POST", token: "i-secret", body: good("old", { ts: Date.now() - 10_000, interval_s: 1 }) });
  const snap = await (await call("/snapshot", { token: "r-secret" })).json();
  assert.equal(snap.subjects["optimus:old"].status, "BLIND");
  assert.match(snap.subjects["optimus:old"].reason, /^stale:/);
});

test("bad JSON and oversize batches are 400, unknown paths 404", async () => {
  const { call } = rig();
  const bad = await worker.fetch(new Request("https://x/append", { method: "POST", headers: { authorization: "Bearer i-secret" }, body: "{" }), {
    LIVE_STATE: { idFromName: () => "e", get: () => ({ fetch: (req) => new EstateLiveStateDO(memoryState(), {}).fetch(req) }) },
    LIVE_STATE_INGEST_TOKEN: "i-secret",
  });
  assert.equal(bad.status, 400);
  const big = await call("/append", { method: "POST", token: "i-secret", body: Array.from({ length: 101 }, (_, i) => good(`s${i}`)) });
  assert.equal(big.status, 400);
  assert.equal((await call("/nope")).status, 404);
});

test("multi-door /health reports exact service identity for submit, mcp, and beast", async () => {
  const obj = new EstateLiveStateDO(memoryState(), {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: "r-secret",
    LIVE_STATE_INGEST_TOKEN: "i-secret",
    DEPLOYMENT_ZONE: "zone-b-cloudflare-edge",
    COMMIT_SHA: "deadbeef",
  };
  for (const [host, expectedService] of [
    ["submit.example.test", "submit-edge"],
    ["mcp.example.test", "mcp-edge"],
    ["beast.example.test", "beast-edge"],
  ]) {
    const r = await worker.fetch(new Request(`https://${host}/health`), env);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, expectedService);
    assert.equal(body.host, host);
    assert.equal(body.commit_sha, "deadbeef");
  }
});

test("submit POST /packet fails closed on auth and persists SHA-256 receipt in DO", async () => {
  const { call } = rig();
  assert.equal((await call("/packet", { method: "POST", body: { id: "p1" } })).status, 401);
  assert.equal((await call("/packet", { method: "POST", token: "r-secret", body: { id: "p1" } })).status, 401);
  const res = await call("/packet", { method: "POST", token: "i-secret", body: { id: "p1", task: "ship" } });
  assert.equal(res.status, 201);
  const receipt = await res.json();
  assert.equal(receipt.ok, true);
  assert.equal(receipt.service, "submit-edge");
  assert.equal(receipt.subject, "p1");
  assert.match(receipt.packet_sha256, /^[0-9a-f]{64}$/);
  assert.equal(receipt.seq, 1);
  const snap = await (await call("/snapshot", { token: "r-secret" })).json();
  assert.equal(snap.subjects["packet:p1"].value.sha256, receipt.packet_sha256);
});

test("mcp POST /mcp fails closed and serves JSON-RPC initialize, tools/list, and tools/call", async () => {
  const { call } = rig();
  assert.equal((await call("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "initialize" } })).status, 401);
  const initRes = await call("/mcp", { method: "POST", token: "r-secret", body: { jsonrpc: "2.0", id: 1, method: "initialize" } });
  assert.equal(initRes.status, 200);
  const initBody = await initRes.json();
  assert.equal(initBody.result.serverInfo.name, "estate-mcp-edge");

  const listRes = await call("/mcp", { method: "POST", token: "r-secret", body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
  const listBody = await listRes.json();
  assert.deepEqual(listBody.result.tools.map((t) => t.name), ["estate_infra_status", "estate_live_state_snapshot", "estate_session_eval_summary"]);

  await call("/append", { method: "POST", token: "i-secret", body: good("door_ok", { value: 1 }) });
  const callRes = await call("/mcp", {
    method: "POST",
    token: "r-secret",
    body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "estate_infra_status" } },
  });
  assert.equal(callRes.status, 200);
  const callBody = await callRes.json();
  assert.equal(callBody.result.structuredContent.live_state.seq, 1);
  assert.equal(callBody.result.structuredContent.live_state.direct_count, 1);
});

test("Founder session evaluation POST /eval validates 0-10 bounds, persists in DO, and aggregates across /infra and MCP", async () => {
  const { call } = rig();
  assert.equal((await call("/eval", { method: "POST", body: { session_id: "s1", score: 9 } })).status, 401);
  assert.equal((await call("/eval", { method: "POST", token: "r-secret", body: { session_id: "s1", score: 9 } })).status, 401);
  assert.equal((await call("/eval", { method: "POST", token: "i-secret", body: { session_id: "s1", score: 11 } })).status, 422);
  assert.equal((await call("/eval", { method: "POST", token: "i-secret", body: { session_id: "s1", score: -1 } })).status, 422);
  assert.equal((await call("/eval", { method: "POST", token: "i-secret", body: { session_id: "", score: 8 } })).status, 422);

  const r1 = await call("/eval", {
    method: "POST",
    token: "i-secret",
    body: { session_id: "sess-1", score: 9, surface: "claude-code", note: "zero 525s" },
  });
  assert.equal(r1.status, 201);
  const b1 = await r1.json();
  assert.equal(b1.score, 9);
  assert.match(b1.eval_sha256, /^[0-9a-f]{64}$/);

  const r2 = await call("/eval", {
    method: "POST",
    token: "i-secret",
    body: { session_id: "sess-2", score: 6, surface: "browser-hud", root_class: "CF_525_UNBOUND", note: "fix edge routes" },
  });
  assert.equal(r2.status, 201);

  const infra = await (await call("/infra")).json();
  assert.equal(infra.founder_eval.count, 2);
  assert.equal(infra.founder_eval.mean_score_out_of_10, 7.5);
  assert.deepEqual(infra.founder_eval.open_improvement_classes, ["CF_525_UNBOUND"]);

  const mcpRes = await call("/mcp", {
    method: "POST",
    token: "r-secret",
    body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "estate_session_eval_summary" } },
  });
  assert.equal(mcpRes.status, 200);
  const mcpBody = await mcpRes.json();
  assert.equal(mcpBody.result.structuredContent.mean_score_out_of_10, 7.5);
  assert.equal(mcpBody.result.structuredContent.count, 2);
});

test("Founder visibility /infra JSON and /board HTML reflect live DO state", async () => {
  const { call } = rig();
  await call("/append", { method: "POST", token: "i-secret", body: [good("a"), good("b", { status: "BLIND", value: null, reason: "offline" })] });
  const infraRes = await call("/infra");
  assert.equal(infraRes.status, 200);
  const infra = await infraRes.json();
  assert.equal(infra.ok, true);
  assert.deepEqual(infra.doors, ["live", "submit", "mcp", "beast"]);
  assert.equal(infra.live_state.seq, 2);
  assert.equal(infra.live_state.direct_count, 1);
  assert.equal(infra.live_state.blind_count, 1);

  const boardRes = await call("/board");
  assert.equal(boardRes.status, 200);
  assert.match(boardRes.headers.get("content-type"), /^text\/html/);
  const html = await boardRes.text();
  assert.match(html, /ESTATE EXTREME INFRA HUD/);
  assert.match(html, /FOUNDER SESSION EVALUATION/);
});
