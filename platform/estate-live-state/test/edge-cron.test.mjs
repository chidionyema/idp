import test from "node:test";
import assert from "node:assert/strict";
import { minutesOf, declaredCrons, clockedFiles, dueNow, runEdgeCrons } from "../src/edge-cron.mjs";

const at = (iso) => Date.parse(iso);
const YML = "on:\n  schedule:\n    - cron: '*/15 * * * *'\n  workflow_dispatch:\n";
const ghWith = ({ yml = YML, srcOk = true, actions = "write", permsOk = true, dispatch = { ok: true } } = {}) => {
  const calls = [];
  return { calls,
    workflowSource: async () => (srcOk ? { ok: true, data: yml } : { ok: false, error: "GET contents HTTP 404" }),
    tokenPermissions: async () => (permsOk ? { ok: true, data: { actions } } : { ok: false, error: "token mint HTTP 401" }),
    dispatchWorkflow: async (f) => { calls.push(f); return dispatch; } };
};
const F = ["aistudio-apps-sync.yml"];

test("the cadence is the workflow's own cron: due at :00 :15 :30 :45 and no other minute", async () => {
  for (const m of ["00", "15", "30", "45"]) assert.equal((await runEdgeCrons({ gh: ghWith(), nowMs: at(`2026-12-05T17:${m}:20Z`), files: F })).results.length, 1);
  for (const m of ["01", "07", "14", "16", "44", "59"]) assert.equal((await runEdgeCrons({ gh: ghWith(), nowMs: at(`2026-12-05T17:${m}:20Z`), files: F })).results.length, 0);
});
test("a changed cadence in the workflow changes the edge with no edit here", async () => {
  const gh = ghWith({ yml: "on:\n  schedule:\n    - cron: \"7-59/30 * * * *\"\n" });
  assert.equal((await runEdgeCrons({ gh, nowMs: at("2026-12-05T17:37:00Z"), files: F })).results.length, 1);
  assert.equal((await runEdgeCrons({ gh, nowMs: at("2026-12-05T17:15:00Z"), files: F })).results.length, 0);
});
test("minutesOf reads exact forms and returns null for anything else", () => {
  assert.deepEqual([...minutesOf("*/15 * * * *")], [0, 15, 30, 45]);
  assert.deepEqual([...minutesOf("5,35 * * * *")], [5, 35]);
  assert.deepEqual([...minutesOf("7-59/30 * * * *")], [7, 37]);
  assert.equal(minutesOf("0 */6 * * *"), null);
  assert.equal(minutesOf("*/0 * * * *"), null);
  assert.equal(minutesOf("61 * * * *"), null);
  assert.equal(dueNow(["*/15 * * * *", "banana"], 0), null);
});
test("declaredCrons and clockedFiles", () => {
  assert.deepEqual(declaredCrons(YML), ["*/15 * * * *"]);
  assert.deepEqual(clockedFiles(" a.yml, b.yml ,"), ["a.yml", "b.yml"]);
  assert.deepEqual(clockedFiles(undefined), []);
});
test("a due workflow is dispatched by file name and the beat is OK", async () => {
  const gh = ghWith();
  const { results, beat } = await runEdgeCrons({ gh, nowMs: at("2026-12-05T17:30:05Z"), files: F });
  assert.deepEqual(results, [{ name: "aistudio-apps-sync.yml", ok: true }]);
  assert.deepEqual(gh.calls, ["aistudio-apps-sync.yml"]);
  assert.equal(beat.entity_id, "sync:edge-clock"); assert.equal(beat.verdict, "OK"); assert.equal(beat.metrics.dispatched_this_minute, 1);
});
test("an idle minute still beats, so the founder sees the clock alive", async () => {
  const { results, beat } = await runEdgeCrons({ gh: ghWith(), nowMs: at("2026-12-05T17:31:05Z"), files: F });
  assert.deepEqual(results, []); assert.equal(beat.verdict, "OK"); assert.equal(beat.metrics.clocked, 1);
});
test("every refusal is returned with its cause and turns the beat REFUSED", async () => {
  const now = at("2026-12-05T17:45:00Z");
  const one = async (o) => runEdgeCrons({ gh: o === null ? null : ghWith(o), nowMs: now, files: F });
  assert.match((await one(null)).results[0].error, /not provisioned/);
  assert.match((await one({ srcOk: false })).results[0].error, /HTTP 404/);
  assert.match((await one({ yml: "on: push\n" })).results[0].error, /declares no on.schedule/);
  assert.match((await one({ yml: "on:\n  schedule:\n    - cron: '0 */6 * * *'\n" })).results[0].error, /not readable exactly/);
  assert.match((await one({ permsOk: false })).results[0].error, /token mint HTTP 401/);
  assert.match((await one({ actions: "read" })).results[0].error, /lacks actions:write \(actions: read\)/);
  const bad = await one({ dispatch: { ok: false, error: "POST dispatches HTTP 404" } });
  assert.equal(bad.results[0].ok, false); assert.equal(bad.beat.verdict, "REFUSED"); assert.equal(bad.beat.exit_code, 1);
});
test("only plain workflow file names are admitted", async () => {
  const { results } = await runEdgeCrons({ gh: ghWith(), nowMs: 0, files: ["../x.yml"] });
  assert.match(results[0].error, /not a workflow file name/);
});

test("release clock wakes custody without unconditional workflow dispatch",async()=>{
 const gh=ghWith(),file="estate-live-state-release.yml";
 const a=await runEdgeCrons({gh,nowMs:at("2026-12-05T17:30:00Z"),files:[file],recoverRelease:async()=>({state:"EXISTING_RELEASE_ACTIVE",dispatched:false})});
 assert.equal(a.beat.metrics.dispatched_this_minute,0);assert.equal(a.beat.metrics.release_recovery,"EXISTING_RELEASE_ACTIVE");assert.deepEqual(gh.calls,[]);
 const b=await runEdgeCrons({gh,nowMs:at("2026-12-05T17:30:00Z"),files:[file]});assert.equal(b.beat.verdict,"REFUSED");assert.deepEqual(gh.calls,[]);
});
