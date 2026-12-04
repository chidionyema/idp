// idp#8165: every sync in the estate is visible on the founder surface, and a new one cannot ship
// without appearing. Run: node --test test/sync-visibility.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { SYNC_ENTITIES, SYNC_ENTITY_IDS, NOT_A_SYNC, HOME_STATUSES } from "../src/sync-entities.mjs";
import { ESTATE_HEARTBEAT_ENTITIES, evaluateHeartbeats, normalizeHeartbeatInput, chainHeartbeatAtom, GENESIS_HASH } from "../src/heartbeat-engine.mjs";
import { gradeWorkflowRuns, probeSyncs, beatFor, edgeUrl, gradeEdgeHealth } from "../scripts/sync-probe-lib.mjs";
import { SYNCS_PAGE } from "../src/syncs-page.mjs";
import { findSyncMechanisms, uncovered } from "../scripts/sync-coverage.mjs";
import worker from "../src/index.mjs";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const NOW = Date.parse("2026-12-04T12:00:00Z");
const iso = (agoS) => new Date(NOW - agoS * 1000).toISOString();
const run = (conclusion, agoS, id = 1) => ({ id, conclusion, updated_at: iso(agoS), html_url: `https://github.com/o/r/actions/runs/${id}` });

// ---- inventory --------------------------------------------------------------------------------
test("every sync is a unique, well-formed canonical heartbeat entity", () => {
  assert.equal(new Set(SYNC_ENTITY_IDS).size, SYNC_ENTITY_IDS.length);
  for (const e of SYNC_ENTITIES) {
    assert.match(e.entity_id, /^sync:[a-z0-9-]+$/);
    assert.equal(e.kind, "sync");
    for (const f of ["from", "to", "data", "mechanism", "trigger"]) assert.ok(e.sync[f], `${e.entity_id} lacks ${f}`);
    assert.ok(HOME_STATUSES.includes(e.sync.home_status), `${e.entity_id} home_status ${e.sync.home_status}`);
    assert.ok(e.interval_s > 0 && e.interval_s <= 86_400, `${e.entity_id} interval`);
    assert.ok(["github_workflow", "edge_health", "none"].includes(e.sync.probe.kind));
    if (e.sync.probe.kind === "none") assert.ok(e.sync.probe.reason.length > 20, `${e.entity_id} must say why it is unobserved`);
  }
});

test("Bitwarden sync is on the surface, in both of its places", () => {
  for (const id of ["sync:bitwarden-secrets", "sync:human-vault-bridge"]) {
    assert.ok(ESTATE_HEARTBEAT_ENTITIES.some((e) => e.entity_id === id), id);
  }
  const bws = SYNC_ENTITIES.find((e) => e.entity_id === "sync:bitwarden-secrets");
  assert.equal(bws.sync.home_status, "laptop-client", "a laptop daemon is a client, never a home");
});

test("an unobserved sync never claims a verified home", () => {
  for (const e of SYNC_ENTITIES) {
    if (e.sync.probe.kind === "none") {
      assert.ok(["laptop-client", "cluster-unverified"].includes(e.sync.home_status), `${e.entity_id} is unobserved, so it cannot be a verified home`);
    }
  }
  for (const e of SYNC_ENTITIES) {
    if (/launchd/.test(e.sync.mechanism)) assert.equal(e.sync.home_status, "laptop-client", `${e.entity_id} is a device job`);
  }
});

test("the founder-surface report lists every sync, BLIND when unobserved, never green", async () => {
  const report = await evaluateHeartbeats({}, NOW);
  const syncs = report.entities.filter((e) => e.kind === "sync");
  assert.equal(syncs.length, SYNC_ENTITIES.length);
  for (const s of syncs) {
    assert.equal(s.illumination, "BLIND", `${s.entity_id} was never observed`);
    assert.ok(s.sync && s.sync.from, "the descriptor rides along so the page can show it");
  }
});

// ---- the completeness ratchet ------------------------------------------------------------------
function mechanisms() {
  return findSyncMechanisms(ROOT);
}

test("a sync-shaped mechanism in the repository cannot be invisible", () => {
  const missing = uncovered(ROOT);
  assert.deepEqual(missing, [], `these look like syncs but no entity in src/sync-entities.mjs covers them (add one, or add to NOT_A_SYNC with the reason):\n${missing.join("\n")}`);
});

test("the ratchet can see: it finds the mechanisms it is meant to guard", () => {
  const m = mechanisms();
  assert.ok(m.includes("bin/estate-bws-sync"), "BLIND: the scan did not find the Bitwarden sync");
  assert.ok(m.length >= 10, `BLIND: scan found only ${m.length}`);
});

test("every source an entity names exists", () => {
  for (const e of SYNC_ENTITIES) for (const s of e.sync.sources) assert.ok(statSync(join(ROOT, s)).isFile(), `${e.entity_id}: ${s}`);
  for (const s of Object.keys(NOT_A_SYNC)) assert.ok(statSync(join(ROOT, s)).isFile(), s);
});

// ---- grading: what a probe may and may not claim ------------------------------------------------
test("a fresh success is OK", () => {
  const g = gradeWorkflowRuns({ runs: [run("success", 60)], maxAgeS: 3600, now: NOW });
  assert.equal(g.verdict, "OK"); assert.equal(g.tempo_kind, "heartbeat");
});
test("a stale success is OVERDUE and an anomaly, not green", () => {
  const g = gradeWorkflowRuns({ runs: [run("success", 7200)], maxAgeS: 3600, now: NOW });
  assert.equal(g.verdict, "OVERDUE"); assert.equal(g.tempo_kind, "anomaly");
});
test("an event-driven sync (no max age) is judged on its last result only", () => {
  assert.equal(gradeWorkflowRuns({ runs: [run("success", 9_999_999)], maxAgeS: null, now: NOW }).verdict, "OK");
});
test("a failure is FAIL and counts the run of failures", () => {
  const g = gradeWorkflowRuns({ runs: [run("failure", 10, 3), run("failure", 100, 2), run("success", 200, 1)], maxAgeS: 3600, now: NOW });
  assert.equal(g.verdict, "FAIL"); assert.equal(g.metrics.consecutive_failures, 2); assert.ok(g.metrics.last_success_at);
});
test("13 failures and no success is FAIL with no last success", () => {
  const runs = Array.from({ length: 13 }, (_, i) => run("failure", 100 * (i + 1), i));
  const g = gradeWorkflowRuns({ runs, maxAgeS: 129_600, now: NOW });
  assert.equal(g.verdict, "FAIL"); assert.equal(g.metrics.consecutive_failures, 13); assert.equal(g.metrics.last_success_at, null);
});
test("cancelled and skipped runs prove nothing", () => {
  const g = gradeWorkflowRuns({ runs: [run("cancelled", 5), run("skipped", 6), run("success", 60)], maxAgeS: 3600, now: NOW });
  assert.equal(g.verdict, "OK");
  assert.equal(gradeWorkflowRuns({ runs: [run("cancelled", 5)], maxAgeS: 3600, now: NOW }).observable, false);
});
test("no runs, junk, or a bad timestamp is unobservable, never OK", () => {
  for (const runs of [[], null, undefined, [{ conclusion: "success", updated_at: "not a date" }], "x"]) {
    assert.equal(gradeWorkflowRuns({ runs, maxAgeS: 3600, now: NOW }).observable, false);
  }
});

// ---- probing: every way the read can fail leaves the sync BLIND, never green ---------------------
const entity = SYNC_ENTITIES.find((e) => e.entity_id === "sync:argon-guardian-relay");
const reply = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });
async function probeWith(fetchFn, entities = [entity]) { return probeSyncs({ entities, fetchFn, now: NOW }); }

test("a readable healthy workflow posts one OK beat", async () => {
  const r = await probeWith(reply(200, { workflow_runs: [run("success", 120)] }));
  assert.equal(r.beats.length, 1); assert.equal(r.beats[0].verdict, "OK"); assert.equal(r.beats[0].entity_id, entity.entity_id);
});
for (const [name, fetchFn, expect] of [
  ["404 private or missing", reply(404, {}), /not readable without a token/],
  ["403 rate limited", reply(403, {}), /refused the read/],
  ["429 rate limited", reply(429, {}), /refused the read/],
  ["500", reply(500, {}), /HTTP 500/],
  ["network down", async () => { throw new Error("ECONNRESET"); }, /unreachable/],
  ["not JSON", async () => ({ status: 200, ok: true, json: async () => { throw new Error("bad json"); } }), /not JSON/],
  ["no workflow_runs key", reply(200, { nope: 1 }), /no workflow_runs/],
]) {
  test(`probe ${name}: no beat is posted, the reason is reported`, async () => {
    const r = await probeWith(fetchFn);
    assert.equal(r.beats.length, 0);
    assert.equal(r.report[0].status, "BLIND");
    assert.match(r.report[0].detail, expect);
  });
}
test("a probe: none sync posts no beat and says why", async () => {
  const bws = SYNC_ENTITIES.find((e) => e.entity_id === "sync:bitwarden-secrets");
  const r = await probeWith(reply(200, { workflow_runs: [run("success", 1)] }), [bws]);
  assert.equal(r.beats.length, 0); assert.match(r.report[0].detail, /emits no beat/);
});
test("probeSyncs never throws, even on an unknown probe kind", async () => {
  const bad = { ...entity, sync: { ...entity.sync, probe: { kind: "telepathy" } } };
  const r = await probeWith(reply(200, {}), [bad]);
  assert.equal(r.report[0].status, "BLIND");
});
test("the token is sent only when provided and never appears in the report", async () => {
  let seen;
  const fetchFn = async (_u, init) => { seen = init.headers; return { status: 200, ok: true, json: async () => ({ workflow_runs: [run("success", 1)] }) }; };
  const withTok = await probeSyncs({ entities: [entity], fetchFn, now: NOW, token: "SECRET-VALUE" });
  assert.equal(seen.authorization, "Bearer SECRET-VALUE");
  assert.ok(!JSON.stringify(withTok).includes("SECRET-VALUE"));
  await probeSyncs({ entities: [entity], fetchFn, now: NOW });
  assert.equal(seen.authorization, undefined);
});

// ---- the AI Studio edge intake: the door being open and armed is what is graded -------------------
const edgeEnt = SYNC_ENTITIES.find((e) => e.entity_id === "sync:aistudio-edge-intake");
const EDGE_BASE = "https://live.example.test";
const edgeProbe = (fetchFn, base = EDGE_BASE) => probeSyncs({ entities: [edgeEnt], fetchFn, now: NOW, base });
test("the AI Studio edge intake is an entity on the edge, probed by health", () => {
  assert.ok(edgeEnt, "sync:aistudio-edge-intake exists");
  assert.equal(edgeEnt.sync.home_status, "edge");
  assert.equal(edgeEnt.sync.probe.kind, "edge_health");
});
test("the edge host is the live-state host with its first label swapped, no zone typed", () => {
  assert.equal(edgeUrl("https://live.example.test", "lifeboat-llm", "/health"), "https://lifeboat-llm.example.test/health");
  assert.equal(edgeUrl("not a url", "x", "/h"), null);
  assert.equal(edgeUrl("http://localhost:8787", "x", "/h"), null);
});
test("an armed edge answer is one OK beat naming the host it asked", async () => {
  let asked;
  const r = await edgeProbe(async (u) => { asked = u; return reply(200, { status: "afloat", ingest: true, door: true })(); });
  assert.equal(asked, "https://lifeboat-llm.example.test/health");
  assert.equal(r.beats.length, 1); assert.equal(r.beats[0].verdict, "OK"); assert.equal(r.beats[0].tempo_kind, "heartbeat");
});
for (const [name, status, body] of [
  ["answers but the intake secret is absent", 200, { status: "afloat", ingest: false }],
  ["answers with a status that is not afloat", 200, { status: "sinking", ingest: true }],
  ["answers HTTP 503", 503, { status: "afloat", ingest: true }],
  ["answers HTTP 200 with a body that is not the contract", 200, { hello: "world" }],
]) {
  test(`the edge ${name}: FAIL as an anomaly, never green`, async () => {
    const r = await edgeProbe(reply(status, body));
    assert.equal(r.beats.length, 1); assert.equal(r.beats[0].verdict, "FAIL"); assert.equal(r.beats[0].tempo_kind, "anomaly");
    assert.equal(gradeEdgeHealth({ httpStatus: status, body, require: edgeEnt.sync.probe.require }).exit_code, 1);
  });
}
test("an edge that cannot be reached, or has no origin to derive from, is BLIND with the reason", async () => {
  const down = await edgeProbe(async () => { throw new Error("ECONNRESET"); });
  assert.equal(down.beats.length, 0); assert.equal(down.report[0].status, "BLIND"); assert.match(down.report[0].detail, /unreachable/);
  const noBase = await edgeProbe(reply(200, { status: "afloat", ingest: true }), "");
  assert.equal(noBase.beats.length, 0); assert.match(noBase.report[0].detail, /no live-state origin/);
});

// ---- the beat is accepted by the real engine and the verdict survives ----------------------------
test("the engine accepts a sync beat and an OVERDUE beat shows as ANOMALY, a FAIL as ANOMALY", async () => {
  for (const [grade, want] of [["OVERDUE", "ANOMALY"], ["FAIL", "ANOMALY"], ["OK", "PROVISIONAL"]]) {
    const g = grade === "OK" ? gradeWorkflowRuns({ runs: [run("success", 60)], maxAgeS: 3600, now: NOW })
      : grade === "FAIL" ? gradeWorkflowRuns({ runs: [run("failure", 60)], maxAgeS: 3600, now: NOW })
      : gradeWorkflowRuns({ runs: [run("success", 7200)], maxAgeS: 3600, now: NOW });
    const norm = normalizeHeartbeatInput(beatFor(entity, g, NOW), NOW);
    assert.ok(norm.ok, norm.error);
    const atom = await chainHeartbeatAtom(norm.atomCore, GENESIS_HASH, 1);
    const report = await evaluateHeartbeats({ [entity.entity_id]: [atom] }, NOW + 1000);
    const row = report.entities.find((e) => e.entity_id === entity.entity_id);
    assert.equal(row.illumination, want, `${grade} -> ${row.illumination}`);
    assert.equal(row.verdict, g.verdict);
    assert.equal(row.metrics.conclusion, g.metrics.conclusion);
  }
});

// ---- the page -----------------------------------------------------------------------------------
test("the page never writes API data as HTML and never polls", () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(SYNCS_PAGE));
  assert.ok(!/setInterval/.test(SYNCS_PAGE), "zero client polling (I-8090)");
  assert.match(SYNCS_PAGE, /textContent/);
  assert.match(SYNCS_PAGE, /never shown as healthy/);
});
test("the page script parses", () => {
  const sc = SYNCS_PAGE.split("<script>")[1].split("</script>")[0];
  assert.doesNotThrow(() => new Function(sc));
});
test("GET /syncs serves the page with hardened headers", async () => {
  const res = await worker.fetch(new Request("https://live.meridianlabs.cloud/syncs"), { LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("{}") }) } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(await res.text(), /Syncs/);
});
