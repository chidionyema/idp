// Falsifiers for the validated #8415 5-Dimensional Founder Domain Model projection (src/founder-5d.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { FOUNDER_5D_SCHEMA, classifyCapabilityStage, projectFounder5D } from "../src/founder-5d.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function makeDO() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async transaction(fn) { return fn(storage); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  return new EstateLiveStateDO({ storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
}

test("falsifier 1 (Capture != Commitment != Effect): empty capture feed is BLIND; capture-only never enters committed or verified_effects", () => {
  const now = 1_764_700_000_000;
  const emptyProj = projectFounder5D({ subjects: {}, blind: [] }, now);
  assert.equal(emptyProj.schema, FOUNDER_5D_SCHEMA);
  assert.equal(emptyProj.operational.capture_feed.status, "BLIND");
  assert.equal(emptyProj.operational.capture_feed.count, null);

  const proj = projectFounder5D(
    {
      subjects: {
        "instruction:raw-1": { status: "DIRECT", source: "ledger", ts: now - 5_000, seq: 1, value: { title: "voice thought", state: "captured" }, evidence: null },
        "instruction:plan-2": { status: "DIRECT", source: "ledger", ts: now - 4_000, seq: 2, value: { title: "ship 5d view", commitment_state: "executing" }, evidence: null },
        "instruction:done-3": { status: "DIRECT", source: "ledger", ts: now - 3_000, seq: 3, value: { title: "verified fix", commitment_state: "verified" }, evidence: "pr:9013" },
        "instruction:old-4": { status: "DIRECT", source: "ledger", ts: now - 2_000, seq: 4, value: { title: "amended draft", superseded_by: "instruction:plan-2" }, evidence: null },
      },
      blind: [],
    },
    now,
  );
  assert.equal(proj.operational.capture_feed.status, "DIRECT");
  assert.deepEqual(proj.operational.capture_only.map((x) => x.key), ["instruction:raw-1"]);
  assert.deepEqual(proj.operational.committed.map((x) => x.key), ["instruction:plan-2"]);
  assert.deepEqual(proj.operational.verified_effects.map((x) => x.key), ["instruction:done-3"]);
  assert.deepEqual(proj.operational.superseded.map((x) => x.key), ["instruction:old-4"]);
});

test("falsifier 2 (Knowledge != Execution Authority): execution_authority:none NEVER leaks into committed", () => {
  const now = 1_764_700_000_000;
  const proj = projectFounder5D(
    {
      subjects: {
        "instruction:arch-note": { status: "DIRECT", source: "dsh", ts: now - 1_000, seq: 1, value: { title: "compare two schemas", commitment_state: "executing", execution_authority: "none" } },
        "ruling:8415": { status: "DIRECT", source: "synapse", ts: now - 1_000, seq: 2, value: { title: "5D domain model validated" } },
        "agent-session:sess-1": { status: "DIRECT", source: "agent-session-do", ts: now - 1_000, seq: 3, value: { agent: "claude", status: "RUNNING", mission: "real mission" } },
      },
      blind: [],
    },
    now,
  );
  assert.deepEqual(proj.knowledge.items.map((x) => x.key), ["instruction:arch-note", "ruling:8415"]);
  assert.deepEqual(proj.operational.committed.map((x) => x.key), ["agent-session:sess-1"]);
});

test("falsifier 3 (Declared != Operational 01..06): DIRECT registry record with health=declared stays at 02 Constructed, never 05/06", () => {
  const subjects = {
    "capability:gortex": { status: "DIRECT", source: "registry", ts: 1000, seq: 1, value: { kind: "kernel", plane: "context", health: "declared", owner: "idp", summary: "context compiler" }, evidence: "registry:snapshot" },
    "capability:concierge": { status: "DIRECT", source: "registry", ts: 1000, seq: 2, value: { kind: "product", plane: "commerce", health: "yielding", yielding: true, owner: "mums-concierge", summary: "live concierge" }, evidence: "eval:9f8e7d6c" },
    "capability:broken": { status: "BLIND", source: "registry", ts: null, seq: 3, value: null, reason: "stale" },
  };
  const gortex = classifyCapabilityStage("capability:gortex", subjects["capability:gortex"], subjects);
  assert.equal(gortex.stage_code, "02");
  assert.equal(gortex.declared_only, true);

  const concierge = classifyCapabilityStage("capability:concierge", subjects["capability:concierge"], subjects);
  assert.equal(concierge.stage_code, "06");
  assert.equal(concierge.declared_only, false);

  const broken = classifyCapabilityStage("capability:broken", subjects["capability:broken"], subjects);
  assert.equal(broken.stage_code, "01");

  const proj = projectFounder5D({ subjects, blind: ["capability:broken"] }, 2000);
  assert.equal(proj.capabilities.total, 3);
  assert.equal(proj.capabilities.declared_only_count, 2);
  assert.equal(proj.capabilities.operational_or_yielding_count, 1);
});

test("falsifier 4 (Cross-Surface Attention +/-15m + Concierge + Legion): folds live subjects and marks missing/stale as BLIND", () => {
  const now = 1_764_700_000_000;
  const proj = projectFounder5D(
    {
      subjects: {
        "agent-session:s1": { status: "DIRECT", source: "agent-session-do", ts: now - 30_000, seq: 1, value: { agent: "antigravity", status: "RUNNING", mission: "5d upgrade" } },
        "concierge:eval": { status: "DIRECT", source: "mums-concierge", ts: now - 60_000, seq: 2, value: { verdict: "PASS", passed: 50, total: 50, failed: 0, sha: "abc123" }, evidence: "eval:1234567890abcdef" },
        "concierge:money": { status: "DIRECT", source: "mums-concierge", ts: now - 60_000, seq: 3, value: { purchases_enabled: false, confirm_every_purchase: true, daily_spend_gbp: 0, daily_spend_ceiling_gbp: 50 } },
        "legion-muster:fleet": { status: "DIRECT", source: "legion-muster", ts: now - 45_000, seq: 4, value: { workers: { active: 2 }, lanes: { fit: 3 }, formations: { certified: 4 } } },
        "host:old-box": { status: "DIRECT", source: "sweep", ts: now - 3_600_000, seq: 5, value: { ok: true } },
      },
      blind: [],
    },
    now,
  );
  assert.equal(proj.attention.cross_surface_active, true);
  assert.deepEqual(proj.attention.active_surfaces, ["concierge", "legion", "session:antigravity"]);
  assert.ok(!proj.attention.active_surfaces.includes("host"), "events outside +/-15m window must not count as concurrent");
  assert.equal(proj.commerce.live_count, 2);
  assert.equal(proj.commerce.eval.status, "DIRECT");
  assert.equal(proj.commerce.agent.status, "BLIND");
  assert.equal(proj.legion.fleet.status, "DIRECT");
});

test("falsifier 5 (End-to-End EstateLiveStateDO fold -> projectFounder5D): folds real DO snapshot faithfully", async () => {
  const obj = makeDO();
  const now = Date.now();
  const appendRes = await obj.fetch(
    new Request("https://live-state/append", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([
        { source: "mums-concierge", kind: "concierge", subject: "eval", status: "DIRECT", ts: now - 5_000, value: { verdict: "PASS", passed: 50, failed: 0, total: 50 }, evidence: "eval:deadbeef12345678" },
        { source: "legion-muster", kind: "legion-muster", subject: "fleet", status: "DIRECT", ts: now - 5_000, value: { workers: { active: 1 }, lanes: { fit: 2 }, formations: { certified: 3 } } },
        { source: "registry", kind: "capability", subject: "gortex", status: "DIRECT", ts: now - 5_000, value: { kind: "kernel", plane: "context", health: "declared", owner: "idp", summary: "declared only" }, evidence: "registry:snap" },
        { source: "synapse", kind: "ruling", subject: "8415-model", status: "DIRECT", ts: now - 5_000, value: { title: "validated 5D model", execution_authority: "none" } },
      ]),
    }),
  );
  assert.equal(appendRes.status, 200);
  const snap = await (await obj.fetch(new Request("https://live-state/snapshot"))).json();
  const proj = projectFounder5D(snap, now);
  assert.equal(proj.commerce.eval.status, "DIRECT");
  assert.equal(proj.commerce.eval.value.passed, 50);
  assert.equal(proj.legion.fleet.status, "DIRECT");
  assert.equal(proj.capabilities.declared_only_count, 1);
  assert.equal(proj.capabilities.operational_or_yielding_count, 0);
  assert.equal(proj.knowledge.count, 1);
  assert.equal(proj.operational.committed.length, 0);
  assert.equal(proj.operational.capture_feed.status, "BLIND");
});

test("falsifier 6 (Determinism & 7-bit ASCII purity): identical snapshot+now produces identical output and source is pure ASCII", () => {
  const now = 1_764_700_000_000;
  const snap = {
    subjects: {
      "concierge:eval": { status: "DIRECT", source: "mums-concierge", ts: now - 10_000, seq: 1, value: { verdict: "PASS", passed: 50, total: 50 }, evidence: "eval:1111" },
    },
    blind: [],
  };
  assert.deepEqual(projectFounder5D(snap, now), projectFounder5D(snap, now));
  const src = readFileSync(join(here, "..", "src", "founder-5d.mjs"), "utf8");
  const nonAscii = [...src].findIndex((ch) => ch.charCodeAt(0) > 127);
  assert.equal(nonAscii, -1, `src/founder-5d.mjs must stay pure 7-bit ASCII (found non-ASCII at index ${nonAscii})`);
});
