// Falsifiers for the trace spine at the live door (#8415): the page is served, reads need the read
// credential, writes need the ingest credential and the spine's admission rules, a write is
// idempotent by causal id, a changed meaning under the same id is a conflict, custody intake
// writes into the spine, and the cron tick records why it could not read GitHub instead of inventing.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { TRACE_PAGE } from "../src/trace-page.mjs";

function memoryState(sockets = []) {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async transaction(fn) {
      const snap = new Map(m);
      try {
        return await fn(storage);
      } catch (e) {
        m.clear();
        for (const [k, v] of snap) m.set(k, v);
        throw e;
      }
    },
    async getAlarm() { return 1; },
    async setAlarm() {},
  };
  return { storage, getWebSockets: () => sockets, acceptWebSocket() {}, _m: m };
}

function rig(sockets = []) {
  const state = memoryState(sockets);
  const obj = new EstateLiveStateDO(state, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: "r-secret",
    LIVE_STATE_INGEST_TOKEN: "i-secret",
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
  return { call, obj, state, env };
}

const NOW = Date.now();
const e1 = { id: "aei:obs:1", source: "aei-collector", kind: "aei.observed", entity: "pr:1", stage: "claimed", t: { occurred: NOW - 5000, observed: NOW - 4000 }, links: [{ rel: "part_of", to: "issue:8415" }] };

test("GET /trace serves the page without a secret; it is 7-bit ASCII and mobile-first", async () => {
  const { call } = rig();
  const r = await call("/trace");
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.equal(html, TRACE_PAGE);
  for (let i = 0; i < html.length; i++) assert.ok(html.charCodeAt(i) < 128, `non-ASCII byte at ${i}`);
  assert.match(html, /width=device-width/);
  assert.doesNotMatch(html, /setInterval/, "realtime is pushed, never polled");
  assert.match(html, /m\.type==="trace"/);
  // no fixed width wider than the smallest phone
  for (const m of html.matchAll(/(?:^|[;{\s])(?:min-)?width:(\d+)px/g)) assert.ok(Number(m[1]) <= 360, `fixed width ${m[1]}px`);
});

test("reads need the read credential; writes need the ingest credential", async () => {
  const { call } = rig();
  assert.equal((await call("/api/trace")).status, 401);
  assert.equal((await call("/api/trace/append", { method: "POST", body: [e1] })).status, 401);
  assert.equal((await call("/api/trace/append", { method: "POST", token: "r-secret", body: [e1] })).status, 401);
  const w = await call("/api/trace/append", { method: "POST", token: "i-secret", body: [e1] });
  assert.equal(w.status, 200);
  assert.equal((await w.json()).accepted, 1);
  const v = await call("/api/trace", { token: "r-secret" });
  assert.equal(v.status, 200);
  const view = await v.json();
  assert.equal(view.schema, "estate-trace-spine.v1");
  assert.equal(view.events, 1);
});

test("writes are idempotent by causal id; a different meaning under the same id is a conflict; malformed refuses the batch", async () => {
  const { call } = rig();
  const w = (body) => call("/api/trace/append", { method: "POST", token: "i-secret", body }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal((await w([e1])).body.accepted, 1);
  const again = await w([e1]);
  assert.deepEqual([again.body.accepted, again.body.duplicates], [0, 1]);
  const changed = await w([{ ...e1, stage: "gated" }]);
  assert.deepEqual(changed.body.conflicts, ["aei:obs:1"]);
  const bad = await w([{ ...e1, id: "aei:obs:2" }, { ...e1, id: "aei:obs:3", consequential: true }]);
  assert.equal(bad.status, 422);
  assert.equal(bad.body.accepted, 0);
  assert.match(bad.body.refused[0].problem, /evidence/);
});

test("the server stamps ingested and committed in ms; projection is stamped only when a view received the batch", async () => {
  const sent = [];
  const { call, state } = rig([{ send: (m) => sent.push(m) }]);
  await call("/api/trace/append", { method: "POST", token: "i-secret", body: [e1] });
  const stored = state._m.get("trace:ev:aei:obs:1");
  assert.ok(stored.t.ingested >= stored.t.observed);
  assert.ok(stored.t.committed >= stored.t.ingested);
  assert.deepEqual(JSON.parse(sent.at(-1)), { type: "trace", batch: 1 });
  assert.equal(typeof state._m.get("trace:batch:1").projected, "number");
  const lat = (await (await call("/api/trace", { token: "r-secret" })).json()).latency["aei-collector"];
  assert.equal(lat["occurred->observed"].p50, 1000);
  assert.equal(lat["committed->projected"].n, 1);

  const quiet = rig([]);
  await quiet.call("/api/trace/append", { method: "POST", token: "i-secret", body: [e1] });
  assert.equal(quiet.state._m.get("trace:batch:1").projected, null, "no view, no projection claimed");
});

test("lineage reads both ways; an unknown entity is a 404 that names it", async () => {
  const { call } = rig();
  await call("/api/trace/append", { method: "POST", token: "i-secret", body: [e1] });
  const l = await (await call("/api/trace/entity?id=issue:8415", { token: "r-secret" })).json();
  assert.deepEqual(l.forward.sort(), ["issue:8415", "pr:1"]);
  const miss = await call("/api/trace/entity?id=pr:404", { token: "r-secret" });
  assert.equal(miss.status, 404);
  assert.match((await miss.json()).error, /pr:404/);
});

test("custody intake writes the instruction into the spine, linked to its obligation", async () => {
  const { call } = rig();
  const r = await call("/api/instructions/intake", {
    method: "POST",
    token: "i-secret",
    body: { verbatim_text: "It's basically real time instruction track and trace", surface: "telegram", provider: "founder-messaging", obligation: 8415, occurred_at_ms: NOW - 60_000 },
  });
  assert.ok(r.status < 300, `intake ${r.status}`);
  const view = await (await call("/api/trace", { token: "r-secret" })).json();
  const inst = view.work.find((w) => w.entity.startsWith("inst:"));
  assert.ok(inst, "instruction parcel present");
  assert.equal(inst.stage, "compiled");
  const l = await (await call(`/api/trace/entity?id=${encodeURIComponent(inst.entity)}`, { token: "r-secret" })).json();
  assert.ok(l.backward.includes("issue:8415"));
});

test("the tick without a GitHub App records why, requests nothing, and claims nothing", async () => {
  const { obj } = rig();
  const r = await obj.fetch(new Request("https://live-state/trace/tick", { method: "POST" }));
  const rep = await r.json();
  assert.match(rep.errors[0], /not provisioned/);
  assert.equal(rep.loop.discovered, 0);
  assert.match(rep.loop.dof, /unknown/);
  assert.equal(rep.loop.dispatched, null);
  const view = await (await obj.fetch(new Request("https://live-state/trace/view"))).json();
  assert.equal(view.generaliser.loop.class, "green-pr-not-landed");
  assert.equal(view.completeness.status, "BLIND");
  assert.ok(!JSON.stringify(view.work).includes('"yielded"'), "nothing reached yield");
  assert.equal(view.fitness.ok, true, "the edge self-test ran the real loop code");
  assert.equal(view.fitness.second_home_silent, true);
});

test("attestations need a GitHub OIDC token at the door, and each role its own identity inside", async () => {
  const { call, obj } = rig();
  assert.equal((await call("/api/trace/attest", { method: "POST", body: { type: "dof.lease" } })).status, 401);
  assert.equal((await call("/api/trace/attest", { method: "POST", token: "i-secret", body: { type: "dof.lease" } })).status, 401, "the ingest credential is not an identity");
  const at = (identity, body) => obj.fetch(new Request("https://live-state/trace/attest", { method: "POST", body: JSON.stringify({ identity, claims: { run_id: "5" }, body }) })).then(async (r) => ({ status: r.status, body: await r.json() }));
  const REL = "gha:chidionyema/idp/.github/workflows/estate-live-state-release.yml";
  const MWG = "gha:chidionyema/idp/.github/workflows/merge-when-green.yml";
  assert.equal((await at(MWG, { type: "dof.lease", lease: {} })).status, 403);
  assert.equal((await at(REL, { type: "execution", landed: [1] })).status, 403);
  assert.equal((await at(MWG, { type: "verification", obligation_id: "x", verdict: "verified" })).status, 403);
  assert.equal((await at("gha:chidionyema/idp/.github/workflows/ci.yml", { type: "observation", events: [] })).status, 403);
  const lease = await at(REL, { type: "dof.lease", lease: { level: "L0", lease: "full", open_incidents: [] } });
  assert.equal(lease.status, 200);
  assert.equal(lease.body.dof.mode, "full");
  const view = await (await obj.fetch(new Request("https://live-state/trace/view"))).json();
  assert.equal(view.dof.mode, "full");
});

test("export then restore into an empty home rebuilds the identical view", async () => {
  const a = rig([{ send() {} }]);
  const evs = [e1, { ...e1, id: "aei:obs:2", entity: "pr:2", t: { occurred: NOW - 3000, observed: NOW - 2000 } }];
  await a.call("/api/trace/append", { method: "POST", token: "i-secret", body: evs });
  const exp = await (await a.call("/api/trace/export", { token: "r-secret" })).json();
  assert.equal(exp.records.length, 2);
  const b = rig();
  const r = await (await b.call("/api/trace/restore", { method: "POST", token: "i-secret", body: exp })).json();
  assert.equal(r.restored, 2);
  const at = NOW + 60_000;
  const va = await (await a.call(`/api/trace?at=${at}`, { token: "r-secret" })).json();
  const vb = await (await b.call(`/api/trace?at=${at}`, { token: "r-secret" })).json();
  assert.equal(vb.view_sha256, va.view_sha256);
  const again = await (await b.call("/api/trace/restore", { method: "POST", token: "i-secret", body: exp })).json();
  assert.deepEqual([again.restored, again.present], [0, 2]);
  assert.equal((await b.call("/api/trace/restore", { method: "POST", token: "r-secret", body: exp })).status, 401);
});

test("pinned export excludes concurrent later batches and rebuilds its original view", async () => {
  const a = rig([{ send() {} }]);
  const append = events => a.call("/api/trace/append", { method: "POST", token: "i-secret", body: events });
  await append([e1, { ...e1, id: "aei:obs:2", entity: "pr:2" }]);
  const at = NOW + 60000;
  const first = await (await a.call(`/api/trace/export?limit=1&snapshot_at=${at}`, { token: "r-secret" })).json();
  assert.equal(first.snapshot.record_count, 2);
  assert.equal(first.records.length, 1);
  // This ID sorts between the original pages; without the batch fence it is exported too.
  await append([{ ...e1, id: "aei:obs:1a", entity: "pr:3" }]);
  const next = await (await a.call(`/api/trace/export?limit=1&snapshot_at=${at}&snapshot_head=${first.head}&after=${encodeURIComponent(first.next)}`, { token: "r-secret" })).json();
  assert.equal(next.head, first.head);
  assert.equal(next.next, null);
  assert.equal(next.records[0].id, "aei:obs:2");
  const b = rig();
  const restored = await (await b.call("/api/trace/restore", { method: "POST", token: "i-secret", body: { records: [...first.records, ...next.records], batches: first.batches } })).json();
  assert.equal(restored.restored, 2);
  const view = await (await b.call(`/api/trace?at=${at}`, { token: "r-secret" })).json();
  assert.equal(view.view_sha256, first.snapshot.view_sha256);
  const live = await (await a.call(`/api/trace?at=${at}`, { token: "r-secret" })).json();
  assert.notEqual(live.view_sha256, first.snapshot.view_sha256);
  assert.equal((await a.call(`/api/trace/export?snapshot_at=${at}&after=x`, { token: "r-secret" })).status, 400);
});

test("Conscience: a source cannot retract another's claim; a hypothesis cannot move work", async () => {
  const { call } = rig();
  const w = (body) => call("/api/trace/append", { method: "POST", token: "i-secret", body }).then(async (r) => ({ status: r.status, body: await r.json() }));
  await w([e1]);
  const foreign = await w([{ id: "x:retract", source: "someone-else", kind: "aei.retracted", entity: "pr:1", claim: "retraction", t: { occurred: NOW, observed: NOW }, links: [{ rel: "supersedes", to: "aei:obs:1" }] }]);
  assert.equal(foreign.status, 422);
  assert.match(foreign.body.refused[0].problem, /cannot retract/);
  const own = await w([{ id: "x:retract2", source: "aei-collector", kind: "aei.retracted", entity: "pr:1", claim: "retraction", t: { occurred: NOW, observed: NOW }, links: [{ rel: "supersedes", to: "aei:obs:1" }] }]);
  assert.equal(own.status, 200);
  const hyp = await w([{ id: "h:1", source: "aei-collector", kind: "aei.guess", entity: "pr:1", claim: "hypothesis", stage: "merged", t: { occurred: NOW, observed: NOW } }]);
  assert.equal(hyp.status, 422);
});
