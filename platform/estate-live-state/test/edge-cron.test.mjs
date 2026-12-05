import test from "node:test";
import assert from "node:assert/strict";
import { EDGE_CRONS, dueCrons, runEdgeCrons } from "../src/edge-cron.mjs";

const at = (iso) => Date.parse(iso);
const ghWith = ({ actions = "write", permsOk = true, dispatch = { ok: true } } = {}) => {
  const calls = [];
  return { calls, tokenPermissions: async () => (permsOk ? { ok: true, data: { actions } } : { ok: false, error: "token mint HTTP 401" }), dispatchWorkflow: async (f) => { calls.push(f); return dispatch; } };
};

test("the AI Studio mirror is due at :00 :15 :30 :45 and at no other minute", () => {
  for (const m of ["00", "15", "30", "45"]) assert.deepEqual(dueCrons(at(`2026-12-05T17:${m}:20Z`)).map((c) => c.name), ["aistudio-apps-sync"]);
  for (const m of ["01", "07", "14", "16", "44", "59"]) assert.deepEqual(dueCrons(at(`2026-12-05T17:${m}:20Z`)), []);
});
test("a due workflow is dispatched by file name", async () => {
  const gh = ghWith();
  const r = await runEdgeCrons({ gh, nowMs: at("2026-12-05T17:30:05Z") });
  assert.deepEqual(r, [{ name: "aistudio-apps-sync", ok: true }]);
  assert.deepEqual(gh.calls, ["aistudio-apps-sync.yml"]);
});
test("nothing is dispatched in a minute with nothing due", async () => {
  const gh = ghWith();
  assert.deepEqual(await runEdgeCrons({ gh, nowMs: at("2026-12-05T17:31:05Z") }), []);
  assert.deepEqual(gh.calls, []);
});
test("every refusal is returned with its cause, never swallowed", async () => {
  const now = at("2026-12-05T17:45:00Z");
  assert.match((await runEdgeCrons({ gh: null, nowMs: now }))[0].error, /not provisioned/);
  assert.match((await runEdgeCrons({ gh: ghWith({ permsOk: false }), nowMs: now }))[0].error, /token mint HTTP 401/);
  assert.match((await runEdgeCrons({ gh: ghWith({ actions: "read" }), nowMs: now }))[0].error, /lacks actions:write \(actions: read\)/);
  const bad = ghWith({ dispatch: { ok: false, error: "POST /repos/x/actions/workflows/y/dispatches HTTP 404" } });
  assert.equal((await runEdgeCrons({ gh: bad, nowMs: now }))[0].ok, false);
});
test("the declared clock matches the workflow it wakes", () => {
  assert.equal(EDGE_CRONS.length, 1);
  assert.equal(EDGE_CRONS[0].workflow, "aistudio-apps-sync.yml");
  assert.ok(Object.isFrozen(EDGE_CRONS));
});
