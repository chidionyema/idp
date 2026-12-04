// Falsifiers for the capability registry in the live state: the sweep publishes every record, an
// unreadable registry is BLIND (never empty), and the public view leaks no other kind.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import worker, { PUBLIC_KINDS } from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { eventProblem } from "../src/fold.mjs";
import { SUMMARY_MAX, recordsOf, registryBlind, registryBlindCount, registryEvents } from "../scripts/registry-lib.mjs";
import { ATLAS_SCHEMA, BACKSTAGE_LITE_PROVENANCE, SPECIALISTS_SCHEMA, projectAtlasCatalog, projectSpecialistSurfaces } from "../src/atlas-catalog.mjs";

const rec = (id, over = {}) => ({ id, kind: "tool", plane: "idp", owner: "o", path: `bin/${id}`, summary: "s", health: { state: "declared" }, ...over });
const doc = (records) => Buffer.from(JSON.stringify({ generator: "g", counts: { tool: records.length }, records }));
const script = fileURLToPath(new URL("../scripts/sweep.mjs", import.meta.url));

test("registryEvents: one valid DIRECT event per record plus a summary carrying the file sha256", () => {
  const bytes = doc([rec("cap:a"), rec("cap:b", { summary: "x".repeat(5000) })]);
  const ev = registryEvents(bytes, { now: 1000 });
  assert.equal(ev.length, 3);
  for (const e of ev) assert.equal(eventProblem(e), null, JSON.stringify(e).slice(0, 200));
  assert.deepEqual(ev[0].value, { kind: "tool", plane: "idp", health: "declared", owner: "o", path: "bin/cap:a", summary: "s" });
  assert.equal(ev[1].value.summary.length, SUMMARY_MAX);
  const sum = ev[2];
  assert.equal(`${sum.kind}:${sum.subject}`, "capability-registry:main");
  assert.equal(sum.value.records, 2);
  assert.equal(sum.evidence.sha256, createHash("sha256").update(bytes).digest("hex"));
});

test("recordsOf refuses what is not a registry: no list, empty, missing id, a duplicate", () => {
  for (const bad of [null, {}, { records: [] }, { records: [{ kind: "tool" }] }, { records: [rec("cap:a"), rec("cap:a")] }]) {
    assert.throws(() => recordsOf(bad), undefined, JSON.stringify(bad));
  }
  assert.throws(() => registryEvents(Buffer.from("{"), { now: 1 }));
  const b = registryBlind("why", { now: 1 });
  assert.equal(eventProblem(b), null);
  assert.equal(b.status, "BLIND");
});

function rig() {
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
  return call;
}

test("/registry.json needs no token and shows only the registry kinds; /snapshot still refuses without one", async () => {
  const call = rig();
  const now = Date.now();
  const events = [
    ...registryEvents(doc([rec("cap:a")]), { now }),
    { source: "optimus-sweep", kind: "optimus", subject: "secret.metric", ts: now, status: "DIRECT", value: 42 },
    { source: "x", kind: "capabilityx", subject: "lookalike", ts: now, status: "DIRECT", value: 1 },
    { source: "x", kind: "other", subject: "capability:in-subject", ts: now, status: "BLIND", reason: "r" },
  ];
  const ap = await call("/append", { method: "POST", token: "i-secret", body: events });
  assert.equal(ap.status, 200);
  const r = await call("/registry.json");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const body = await r.json();
  assert.deepEqual(Object.keys(body.subjects).sort(), ["capability-registry:main", "capability:cap:a"]);
  for (const k of Object.keys(body.subjects)) assert.ok(PUBLIC_KINDS.includes(k.split(":")[0]), k);
  assert.deepEqual(body.blind, []);
  assert.equal(JSON.stringify(body).includes("secret.metric"), false);
  assert.equal((await call("/snapshot")).status, 401);
  assert.equal((await call("/registry.json", { method: "POST" })).status, 404);
  const page = await call("/registry");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /^text\/html/);
  const html = await page.text();
  assert.match(html, /fetch\("\/registry\.json"/);
  assert.equal(/innerHTML/.test(html), false, "record values must be written as text, never markup");
  assert.equal(/setInterval\s*\(/.test(html), false, "Atlas /registry must be event-driven with zero polling");
  assert.equal(/127\.0\.0\.1|localhost/.test(html), false, "Atlas /registry must never reference localhost");
  assert.match(html, /href="\/"/, "Atlas /registry must navigate back to AEI-2300 shell");
  assert.match(html, /https:\/\/llm\.meridianlabs\.cloud\/health/, "Atlas /registry must link to cloud router authority");
});

test("the sweep CLI publishes the registry, and an unreadable one is a BLIND line, not a failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "reg-"));
  const cat = join(dir, "c.json");
  writeFileSync(cat, JSON.stringify({ metrics: [{ name: "t.one", measure: [process.execPath, "-e", "console.log('optimus.t.one=1')"], unit: "n", better: "lower", owner: "o" }] }));
  const env = { PATH: process.env.PATH, LIVE_STATE_URL: "http://127.0.0.1:9" };
  const run = (...a) => spawnSync(process.execPath, [script, ...a], { env, encoding: "utf8", cwd: dir });
  const missing = run("--dry-run", "--catalog", cat);
  assert.equal(missing.status, 0);
  assert.match(missing.stdout, /^registry {2}BLIND {2}\(catalog\/estate-capability-registry\.json: /m);
  mkdirSync(join(dir, "catalog"));
  writeFileSync(join(dir, "catalog", "estate-capability-registry.json"), doc([rec("cap:a"), rec("cap:b")]));
  const ok = run("--dry-run", "--catalog", cat);
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^registry {2}records=2 {2}sha256=[0-9a-f]{16}$/m);
});

test("registryBlindCount: BLIND subjects plus a missing summary; null for anything that is not a view", () => {
  const v = (subjects, blind) => ({ schema: "estate-live-state.v1", subjects, blind });
  assert.equal(registryBlindCount(v({ "capability-registry:main": {} }, [])), 0);
  assert.equal(registryBlindCount(v({ "capability-registry:main": {}, "capability:a": {} }, ["capability:a"])), 1);
  assert.equal(registryBlindCount(v({}, [])), 1, "nothing published is not 0");
  for (const bad of [null, {}, { schema: "x", subjects: {}, blind: [] }, v(null, []), v({}, null)]) assert.equal(registryBlindCount(bad), null);
});

test("projectAtlasCatalog: Backstage Lite cloud provenance, honest declared vs verified separation, zero polling", () => {
  const now = 1_700_000_000_000;
  const snap = {
    schema: "estate-live-state.v1",
    subjects: {
      "capability-registry:main": { status: "DIRECT", ts: now - 60_000, evidence: { sha256: "abc123def456" }, value: { records: 3 } },
      "capability:cap:verified": { status: "DIRECT", ts: now - 60_000, value: { kind: "service", plane: "cloud", health: "verified", owner: "idp", summary: "live" } },
      "capability:cap:declared": { status: "DIRECT", ts: now - 60_000, value: { kind: "tool", plane: "idp", health: "declared", owner: "idp", summary: "decl" } },
      "capability:cap:blind": { status: "BLIND", ts: now - 60_000, reason: "stale", value: { kind: "tool", plane: "idp", owner: "idp" } },
    },
  };
  const atlas = projectAtlasCatalog(snap, now);
  assert.equal(atlas.schema, ATLAS_SCHEMA);
  assert.equal(atlas.transport.polling_interval_ms, 0);
  assert.equal(atlas.provenance.recovered_legacy_lite.commit, BACKSTAGE_LITE_PROVENANCE.recovered_legacy_lite.commit);
  assert.equal(atlas.registry.status, "DIRECT");
  assert.equal(atlas.registry.total, 3);
  assert.equal(atlas.registry.verified, 1);
  assert.equal(atlas.registry.declared, 1);
  assert.equal(atlas.registry.blind, 1);
  assert.equal(atlas.by_plane.cloud, 1);
  assert.equal(atlas.by_plane.idp, 2);

  const empty = projectAtlasCatalog({ subjects: {} }, now);
  assert.equal(empty.registry.status, "BLIND");
});

test("projectSpecialistSurfaces: Concierge purchases_enabled=false guard, Optimus counts, honest BLIND for unbridged surfaces", () => {
  const now = 1_700_000_000_000;
  const snap = {
    subjects: {
      "concierge:eval": { status: "DIRECT", ts: now - 10_000, value: { ok: true, passed: 50, total: 50, purchases_enabled: false } },
      "concierge:money": { status: "DIRECT", ts: now - 10_000, value: { purchases_enabled: false, daily_spend_ceiling_gbp: 20 } },
      "concierge:agent": { status: "DIRECT", ts: now - 10_000, value: { status: "ready" } },
      "optimus:drift": { status: "DIRECT", ts: now - 5_000, value: 0 },
      "optimus:broken": { status: "BLIND", ts: now - 5_000, reason: "timeout" },
    },
  };
  const spec = projectSpecialistSurfaces(snap, now);
  assert.equal(spec.schema, SPECIALISTS_SCHEMA);
  assert.equal(spec.summary.total, 6);
  assert.equal(spec.summary.direct, 2);
  assert.equal(spec.summary.blind, 4);

  const concierge = spec.surfaces.find((s) => s.id === "concierge");
  assert.equal(concierge.status, "DIRECT");
  assert.equal(concierge.embed_policy, "link-only");
  assert.equal(concierge.telemetry.purchases_enabled, false);
  assert.equal(concierge.telemetry.eval_passed, 50);
  assert.match(concierge.effect_class, /purchases-disabled/);

  const optimus = spec.surfaces.find((s) => s.id === "assurance");
  assert.equal(optimus.status, "DIRECT");
  assert.equal(optimus.telemetry.metrics_direct, 1);
  assert.equal(optimus.telemetry.metrics_blind, 1);

  for (const blindId of ["delivery", "science", "commerce", "broadcast"]) {
    const s = spec.surfaces.find((x) => x.id === blindId);
    assert.equal(s.status, "BLIND", `${blindId} must stay BLIND when no DO subject exists`);
  }
});

test("registryEvents: a witness without a counts header still summarises its kinds (idp#9164)", () => {
  const bytes = Buffer.from(JSON.stringify({ generator: "g", records: [rec("cap:a"), rec("cap:b", { kind: "layer" }), rec("cap:c")] }));
  const summary = registryEvents(bytes, { now: 1000 }).at(-1);
  assert.deepEqual(summary.value.counts, { layer: 1, tool: 2 });
  assert.equal(summary.value.records, 3);
});
