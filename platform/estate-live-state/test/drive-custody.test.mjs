// What landed in Drive custody is judged, and the beat says so only from a result it can validate
// (idp#9317). The result file comes from a job that ran untrusted bundle code, so these hold the
// properties that keep a forged or half-written file from reading as healthy.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gradeCustody, readCounts, STATUSES } from "../scripts/drive-custody.mjs";
import { SYNC_ENTITIES } from "../src/sync-entities.mjs";
import { AISTUDIO_SYNC } from "../src/aistudio-page.mjs";

const result = (counts) => {
  const c = Object.fromEntries(STATUSES.map((s) => [s, counts[s] ?? 0]));
  return { artifacts: Object.values(c).reduce((a, b) => a + b, 0), counts: c, receipts: [] };
};

test("only references: every artifact has a verdict and nothing is left to operate, so it beats", () => {
  const g = gradeCustody(result({ REFERENCE: 6 }));
  assert.equal(g.tempo_kind, "heartbeat");
  assert.equal(g.verdict, "OK");
  assert.equal(g.metrics.awaiting_operation, 0);
});

test("a candidate nobody has landed is work left, never green", () => {
  const g = gradeCustody(result({ CANDIDATE: 1, REFERENCE: 6 }));
  assert.equal(g.tempo_kind, "anomaly");
  assert.equal(g.verdict, "ATTENTION");
  assert.equal(g.metrics.awaiting_operation, 1);
});

test("the real landing of 2026-12-04 reads as three artifacts awaiting operation", () => {
  const g = gradeCustody(result({ CANDIDATE: 1, NEEDS_DECISION: 1, FAILING: 1, REFERENCE: 6 }));
  assert.equal(g.verdict, "ATTENTION");
  assert.deepEqual([g.metrics.candidate, g.metrics.needs_decision, g.metrics.failing, g.metrics.reference], [1, 1, 1, 6]);
  assert.equal(g.metrics.awaiting_operation, 3);
});

test("unproven and unpackable also wait: nothing failed is not something passed", () => {
  assert.equal(gradeCustody(result({ UNPROVEN: 1 })).verdict, "ATTENTION");
  assert.equal(gradeCustody(result({ UNPACKABLE: 1 })).verdict, "ATTENTION");
});

test("an empty custody is an anomaly: nothing was read", () => {
  const g = gradeCustody(result({}));
  assert.equal(g.verdict, "CUSTODY_EMPTY");
  assert.equal(g.tempo_kind, "anomaly");
});

test("a missing, malformed, forged or unbalanced result reads UNCONFIGURED, never healthy", () => {
  for (const bad of [
    null, {}, { artifacts: 1 }, { artifacts: "6", counts: {} },
    { artifacts: 6, counts: { ...result({ REFERENCE: 6 }).counts, REFERENCE: -1 } },
    { artifacts: 5, counts: result({ REFERENCE: 6 }).counts },
    { artifacts: 6, counts: { ...result({ REFERENCE: 6 }).counts, REFERENCE: "6" } },
    { artifacts: 1e9, counts: { ...result({}).counts, REFERENCE: 1e9 } },
  ]) {
    assert.equal(readCounts(bad), null, JSON.stringify(bad));
    const g = gradeCustody(bad);
    assert.equal(g.verdict, "UNCONFIGURED");
    assert.equal(g.tempo_kind, "anomaly");
  }
});

test("the entity is a self-beating github-actions sync that /aistudio lists, with its producer named", () => {
  const e = SYNC_ENTITIES.find((x) => x.entity_id === "sync:aistudio-drive-operate");
  assert.ok(e, "the entity exists");
  assert.equal(e.sync.home_status, "github-actions");
  assert.equal(e.sync.probe.self_beating, true);
  assert.ok(AISTUDIO_SYNC.test(e.entity_id), "the AI Studio page lists it");
  for (const src of ["scripts/drive-custody.mjs", "drive-custody-operate.yml", "bin/drive-custody-operate"]) {
    assert.ok(e.sync.sources.some((s) => s.endsWith(src)), `names ${src}`);
  }
});

test("no secret is present in the job that runs bundle code", () => {
  const wf = readFileSync(new URL("../../../.github/workflows/drive-custody-operate.yml", import.meta.url), "utf8");
  const judge = wf.split("\n  judge:")[1].split("\n  beat:")[0];
  assert.ok(!/secrets\./.test(judge), "judge references no secret");
  assert.ok(!/steps\.(app|tokens)\./.test(judge), "judge references no token");
  const fetchJob = wf.split("\n  fetch:")[1].split("\n  judge:")[0];
  assert.ok(!/drive-custody-operate\b.*--repo/.test(fetchJob), "the job that holds the App token runs no bundle code");
  assert.ok(/persist-credentials: false/.test(fetchJob), "the custody checkout leaves no git credential");
  const beat = wf.split("\n  beat:")[1];
  assert.ok(!/drive-custody-operate --custody|python/.test(beat), "the job that holds the live-state secret runs no bundle code");
});

import { gradeSync, SYNC_STALE_MS } from "../scripts/drive-custody.mjs";

const NOW = Date.parse("2026-12-04T21:40:00Z");
const ledger = (o = {}) => ({ cursor_before: "2026-11-25T00:00:00.000Z", cursor_after: "2026-11-26T00:00:00.000Z", window_hours: 24, committed: 12, scanned_in_window: 300, window_drained: false, at_head: false, backlog_remaining_in_window: 5, run_at: "2026-12-04T21:38:00.000Z", schema: "v2", ...o });

test("the sync: a fresh run that moved the cursor is DRAINING with its lag and backlog on the surface", () => {
  const g = gradeSync(ledger(), NOW);
  assert.equal(g.verdict, "DRAINING");
  assert.equal(g.tempo_kind, "heartbeat");
  assert.equal(g.metrics.lag_hours, Math.round(((NOW - Date.parse("2026-11-26T00:00:00.000Z")) / 3600000) * 10) / 10);
  assert.equal(g.metrics.backlog_remaining, 5);
  assert.equal(g.metrics.run_age_min, 2);
});

test("the sync: drained to the head reads AT_HEAD", () => {
  assert.equal(gradeSync(ledger({ window_drained: true, at_head: true, cursor_after: "2026-12-04T21:33:00.000Z" }), NOW).verdict, "AT_HEAD");
});

test("the sync: a ledger older than 15 minutes is STALLED, whatever it says", () => {
  const g = gradeSync(ledger({ window_drained: true, at_head: true, run_at: new Date(NOW - SYNC_STALE_MS - 1000).toISOString() }), NOW);
  assert.equal(g.verdict, "STALLED");
  assert.equal(g.tempo_kind, "anomaly");
});

test("the sync: a Drive error, an unscannable window and a run that moved nothing are each named anomalies", () => {
  assert.equal(gradeSync(ledger({ note: "drive_error", error: "Drive REST 403" }), NOW).verdict, "DRIVE_ERROR");
  assert.equal(gradeSync(ledger({ note: "window_halved" }), NOW).verdict, "CANNOT_SCAN_WINDOW");
  assert.equal(gradeSync(ledger({ committed: 0, cursor_after: "2026-11-25T00:00:00.000Z" }), NOW).verdict, "NO_PROGRESS");
});

test("the sync: a missing, forged or unparseable ledger is UNCONFIGURED, never healthy", () => {
  for (const bad of [null, undefined, "x", {}, { run_at: "nope", cursor_after: "nope" }, ledger({ run_at: "garbage" })]) {
    const g = gradeSync(bad, NOW);
    assert.equal(g.verdict, "UNCONFIGURED");
    assert.equal(g.tempo_kind, "anomaly");
  }
});

test("the sync is a registered entity the /aistudio page lists", () => {
  assert.ok(SYNC_ENTITIES.some((e) => e.entity_id === "sync:aistudio-drive-sync"));
  assert.match("sync:aistudio-drive-sync", /^sync:(ge)?aistudio/);
});

test("the sync shows how far the older backlog still has to go, without grading it as a fault", () => {
  const g = gradeSync(ledger({ backfill: { cursor_after: "2026-11-20T00:00:00.000Z", end: "2026-12-02T21:00:00.000Z", done: false } }), NOW);
  assert.equal(g.verdict, "DRAINING");
  assert.equal(g.metrics.backfill_lag_hours, Math.round(((Date.parse("2026-12-02T21:00:00.000Z") - Date.parse("2026-11-20T00:00:00.000Z")) / 3600000) * 10) / 10);
  assert.equal(gradeSync(ledger({ backfill: { skipped: "backfill_done" } }), NOW).metrics.backfill_lag_hours, 0);
});
