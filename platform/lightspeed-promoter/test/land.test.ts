// idp#9210: the driver certifies only an exact head that is green on every required check and
// already contains live main; everything else waits or is skipped with its reason.
import assert from "node:assert/strict";
import test from "node:test";

import { judge, requiredContexts } from "../scripts/land.mjs";

const REQ = new Set(["ci-success", "bdd"]);
const ok = (name: string) => ({ name, status: "completed", conclusion: "success", started_at: "2026-12-04T06:00:00Z" });
const PR = { draft: false, labels: [], base: { ref: "main" } };
const CURRENT = { status: "ahead", behind_by: 0 };

test("L01 the required set is the ruleset's own", () => {
  const req = requiredContexts();
  for (const n of ["fast-gate / fast-gate", "bdd", "ci-success", "portal-app"]) assert.ok(req.has(n), n);
});

test("L02 green and current is READY", () => {
  assert.equal(judge(PR, [ok("ci-success"), ok("bdd")], CURRENT, REQ)[0], "READY");
});

test("L03 a finished head behind main is refreshed, never certified; a running one waits", () => {
  const behind = { status: "diverged", behind_by: 3 };
  const [v, why] = judge(PR, [ok("ci-success"), ok("bdd")], behind, REQ);
  assert.equal(v, "REFRESH");
  assert.match(why, /behind main by 3/);
  assert.equal(judge(PR, [ok("ci-success"), { ...ok("bdd"), conclusion: "failure" }], behind, REQ)[0], "REFRESH", "red only because main moved on");
  assert.equal(judge(PR, [ok("ci-success"), { ...ok("bdd"), status: "in_progress", conclusion: null }], behind, REQ)[0], "WAIT");
});

test("L04 a missing, running or red required check never certifies", () => {
  assert.equal(judge(PR, [ok("ci-success")], CURRENT, REQ)[0], "WAIT");
  assert.equal(judge(PR, [ok("ci-success"), { ...ok("bdd"), status: "in_progress", conclusion: null }], CURRENT, REQ)[0], "WAIT");
  assert.equal(judge(PR, [ok("ci-success"), { ...ok("bdd"), conclusion: "failure" }], CURRENT, REQ)[0], "SKIP");
});

test("L05 the newest run of a check decides, not an older green one", () => {
  const old = { ...ok("bdd"), started_at: "2026-12-04T05:00:00Z" };
  const newer = { ...ok("bdd"), conclusion: "failure", started_at: "2026-12-04T06:30:00Z" };
  assert.equal(judge(PR, [ok("ci-success"), old, newer], CURRENT, REQ)[0], "SKIP");
});

test("L06 drafts, held labels and other bases are skipped", () => {
  assert.equal(judge({ ...PR, draft: true }, [], CURRENT, REQ)[0], "SKIP");
  assert.equal(judge({ ...PR, labels: [{ name: "hold" }] }, [], CURRENT, REQ)[0], "SKIP");
  assert.equal(judge({ ...PR, base: { ref: "release/x" } }, [], CURRENT, REQ)[0], "SKIP");
});
