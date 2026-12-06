// Falsifiers for Zero-Deploy Public Website CMS (/cms, /api/cms/*) and AEI-24000
// Multidimensional Estate Registry & Capability Atlas (/registry, /api/atlas, /api/atlas/atom).
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { CMS_SCHEMA, validateCmsPublish } from "../src/cms-content.mjs";
import { ATLAS_SCHEMA, ATLAS_ATOM_SCHEMA, projectAtlasCatalog, projectAtlasAtom } from "../src/atlas-catalog.mjs";
import { registryEvents } from "../scripts/registry-lib.mjs";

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
      new Request(`https://example.invalid${p}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { call };
}

test("CMS guardrails reject XSS, forbidden brand/debt strings, AI-slop tells, and non-HTTPS URLs", () => {
  assert.equal(validateCmsPublish({ site: "meridian", reason: "xss test", slots: { hero_intro: "<script>alert(1)</script>" } }).ok, false);
  assert.equal(validateCmsPublish({ site: "meridian", reason: "js uri", slots: { hero_intro: "javascript:void(0)" } }).ok, false);
  assert.equal(validateCmsPublish({ site: "meridian", reason: "legacy brand", slots: { hero_intro: "Merdian Intelligence preview" } }).ok, false);
  assert.equal(validateCmsPublish({ site: "meridian", reason: "slop", slots: { hero_intro: "We leverage seamless cutting-edge synergy." } }).ok, false);
  assert.equal(validateCmsPublish({ site: "meridian", reason: "missing marker", slots: { hero_preview_note: "No preview label here" } }).ok, false);
  assert.equal(validateCmsPublish({ site: "mumchimp", reason: "bad url", slots: { cta_url: "http://127.0.0.1:3000" } }).ok, false);
  assert.equal(validateCmsPublish({ site: "unknown", reason: "bad site", slots: { a: "b" } }).ok, false);
  assert.equal(validateCmsPublish({ site: "meridian", reason: "ok", slots: { announcement_banner: "Valid update." } }).ok, false, "reason <3 chars rejected");
  assert.equal(
    validateCmsPublish({
      site: "meridian",
      reason: "Founder live update",
      slots: { announcement_banner: "Live Estate Heartbeat is now active across all three edge planes." },
    }).ok,
    true,
  );
});

test("Zero-deploy CMS lifecycle: fail-closed auth, hash-chained publish, public sanitized read, and append-only rollback", async () => {
  const { call } = makeRig();

  // Negative controls: writes and full state refuse anonymous callers
  assert.equal((await call("/api/cms/state?site=meridian")).status, 401);
  assert.equal((await call("/api/cms/publish", { method: "POST", body: { site: "meridian", reason: "unauth", slots: { announcement_banner: "hi" } } })).status, 401);
  assert.equal((await call("/api/cms/rollback", { method: "POST", body: { site: "meridian", target_rev: 0, reason: "unauth" } })).status, 401);
  // Read token cannot publish (least privilege)
  assert.equal((await call("/api/cms/publish", { method: "POST", headers: { authorization: "Bearer r-secret" }, body: { site: "meridian", reason: "read token", slots: { announcement_banner: "hi" } } })).status, 401);

  // Public default read works with rev 0
  const pub0 = await (await call("/api/cms/public?site=meridian")).json();
  assert.equal(pub0.schema, CMS_SCHEMA);
  assert.equal(pub0.rev, 0);
  assert.equal(pub0.slots.announcement_banner, "");

  // Publish rev 1 with write token
  const p1 = await call("/api/cms/publish", {
    method: "POST",
    headers: { authorization: "Bearer i-secret" },
    body: {
      site: "meridian",
      reason: "Founder launch announcement without deploy",
      slots: { announcement_banner: "Meridian Estate Heartbeat is live." },
    },
  });
  assert.equal(p1.status, 200);
  const rev1 = (await p1.json()).revision;
  assert.equal(rev1.rev, 1);
  assert.match(rev1.sha256, /^[a-f0-9]{64}$/);

  // Public read reflects rev 1 immediately and exposes ZERO audit metadata (actor/reason/history)
  const pub1Res = await call("/api/cms/public?site=meridian");
  assert.equal(pub1Res.status, 200);
  assert.match(pub1Res.headers.get("cache-control"), /max-age=15/);
  const pub1 = await pub1Res.json();
  assert.equal(pub1.rev, 1);
  assert.equal(pub1.slots.announcement_banner, "Meridian Estate Heartbeat is live.");
  assert.equal("history" in pub1, false);
  assert.equal("reason" in pub1, false);
  assert.equal("actor" in pub1, false);

  // Rollback to rev 0 appends rev 2 (history preserved)
  const rb = await call("/api/cms/rollback", {
    method: "POST",
    headers: { authorization: "Bearer i-secret" },
    body: { site: "meridian", target_rev: 0, reason: "Clear announcement banner" },
  });
  assert.equal(rb.status, 200);
  const rev2 = (await rb.json()).revision;
  assert.equal(rev2.rev, 2);
  assert.equal(rev2.action, "rollback");
  assert.equal(rev2.prev_sha256, rev1.sha256);
  assert.equal(rev2.slots.announcement_banner, "");

  const stateRes = await call("/api/cms/state?site=meridian", { headers: { authorization: "Bearer r-secret" } });
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.equal(state.history.length, 2);

  // CMS Studio HTML surface invariants
  const pageRes = await call("/cms");
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.equal(/innerHTML/.test(html), false);
  assert.equal(/setInterval\s*\(/.test(html), false);
  assert.equal(/Math\.random\s*\(/.test(html), false);
  assert.equal(/127\.0\.0\.1|localhost/.test(html), false);
});

test("AEI-24000 Registry & Atlas preserves every iota, computes blindness inversion, 3D topology, and 7-axis atom inspection", async () => {
  const { call } = makeRig();
  const now = Date.now();
  const richDoc = Buffer.from(JSON.stringify({
    generator: "bin/capability-index emit",
    records: [
      {
        id: "cap:intent/agent-invoke",
        kind: "intent",
        plane: "estate",
        owner: "estate-runtime",
        writer: "intents",
        path: "platform/estate/intents/agent-invoke.yaml",
        summary: "Invoke an agent via sanctioned door",
        health: { state: "declared", observed_at: null, source: "idp:intents" },
        proof: { receipt: null, proven_at: null, window_s: 2592000 },
        contract: { inputs: ["task"], outputs: ["job"], errors: ["exit"], cost_class: "cheap", latency_class: "seconds" },
        cost: { estimate: null, unit: "usd" },
        depends_on: ["cap:service/live-state"],
        consumers: [],
        mirrors: ["platform/estate/libexec/agent-invoke.sh"],
        blind: ["health", "proof", "metrics"],
        known_issues: ["#7681"],
        metrics: [],
      },
      {
        id: "cap:service/live-state",
        kind: "service",
        plane: "cluster",
        owner: "@chidionyema",
        writer: "services",
        path: "platform/estate-live-state/src/index.mjs",
        summary: "Cloudflare Edge live state authority",
        health: { state: "verified", observed_at: "2026-12-06T15:00:00Z", source: "live-probe" },
        proof: { receipt: "sha256:abc123", proven_at: "2026-12-06T15:00:00Z", window_s: 3600 },
        contract: { inputs: ["event"], outputs: ["snapshot"], errors: ["401"], cost_class: "cheap", latency_class: "ms" },
        cost: { estimate: 0.001, unit: "usd" },
        depends_on: ["cap:intent/agent-invoke"],
        consumers: ["cap:intent/agent-invoke"],
        mirrors: [],
        blind: [],
        known_issues: [],
        metrics: ["latency_ms"],
      },
    ],
  }));

  const events = registryEvents(richDoc, { now });
  assert.equal(events.length, 3);
  assert.deepEqual(events[0].value.depends_on, ["cap:service/live-state"]);
  assert.deepEqual(events[0].value.mirrors, ["platform/estate/libexec/agent-invoke.sh"]);
  assert.deepEqual(events[0].value.known_issues, ["#7681"]);

  const ap = await call("/append", { method: "POST", headers: { authorization: "Bearer i-secret" }, body: events });
  assert.equal(ap.status, 200);

  const atlasRes = await call("/api/atlas", { headers: { authorization: "Bearer r-secret" } });
  assert.equal(atlasRes.status, 200);
  const atlas = await atlasRes.json();
  assert.equal(atlas.schema, ATLAS_SCHEMA);
  assert.equal(atlas.registry.total, 2);
  assert.equal(atlas.registry.verified, 1);
  assert.equal(atlas.registry.declared, 1);
  assert.equal(atlas.blindness_inversion.visibility_score_pct, 50);
  assert.equal(atlas.blindness_inversion.fully_illuminated, 1);
  assert.equal(atlas.blindness_inversion.duplicates_and_mirrors, 1);
  assert.equal(atlas.blindness_inversion.known_issues_total, 1);
  assert.equal(atlas.dimensions.matrix_plane_x_kind.estate.intent.declared, 1);
  assert.equal(atlas.dimensions.matrix_plane_x_kind.cluster.service.verified, 1);
  assert.ok(atlas.topology.edges.some((e) => e.from === "cap:intent/agent-invoke" && e.to === "cap:service/live-state" && e.resolved === true));

  // 7-axis atom inspection route
  assert.equal((await call("/api/atlas/atom?id=cap:intent/agent-invoke")).status, 401);
  const atomRes = await call("/api/atlas/atom?id=cap:intent/agent-invoke", { headers: { authorization: "Bearer r-secret" } });
  assert.equal(atomRes.status, 200);
  const atom = await atomRes.json();
  assert.equal(atom.schema, ATLAS_ATOM_SCHEMA);
  assert.deepEqual(Object.keys(atom.axes).sort(), ["authority", "capability", "causality", "cost", "identity", "state", "time"]);
  assert.deepEqual(atom.axes.causality.depends_on, ["cap:service/live-state"]);
  assert.deepEqual(atom.axes.state.known_issues, ["#7681"]);

  // AEI-24000 /registry page carries 3D cosmos, blindness radar, pivot matrix, and 7-axis inspector with zero forbidden constructs
  const regHtml = await (await call("/registry")).text();
  assert.match(regHtml, /AEI-24000/);
  assert.match(regHtml, /cosmosCanvas/);
  assert.match(regHtml, /Blindness Inversion Radar/);
  assert.match(regHtml, /Multidimensional Cube Pivot/);
  assert.match(regHtml, /href="\/cms"/);
  assert.equal(/innerHTML/.test(regHtml), false);
  assert.equal(/setInterval\s*\(/.test(regHtml), false);
  assert.equal(/Math\.random\s*\(/.test(regHtml), false);
});
