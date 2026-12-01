// The pi extension, driven end to end with a fake pi: the assessment tool is registered, an edit
// is refused until it is assessed, a push is refused until it is assessed as protected, and reads
// are never refused. `typebox` is stubbed (schemas only describe arguments; the contract validates
// them), so this runs with no pi install: node --experimental-strip-types --import
// ./typebox-stub.mjs --test foresight.index.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.HOME = mkdtempSync(path.join(tmpdir(), "pi-foresight-"));
const ext = (await import("./index.ts")).default;

function fakePi() {
  const tools = new Map<string, any>();
  const on = new Map<string, any>();
  ext({ registerTool: (t: any) => tools.set(t.name, t), on: (e: string, f: any) => on.set(e, f) } as any);
  const call = (toolName: string, input: unknown) => on.get("tool_call")({ toolName, input }, {});
  const run = async (name: string, params: unknown) => (await tools.get(name).execute("id", params)).content[0].text as string;
  return { tools, on, call, run };
}

const plan = { goal: "ship the assessed change", subgoals: [{ id: "g1", text: "first step" }] };
const pred = [{ claim: "the suite passes", observable: "node --test exits 0", disconfirmed_if: "any failing test" }];

test("the assessment tool is registered beside the plan tools", () => {
  const pi = fakePi();
  for (const t of ["declare_plan", "assess_foresight"]) assert.ok(pi.tools.has(t), t);
});

test("an edit waits for an assessment; a read never does", async () => {
  const pi = fakePi();
  await pi.on.get("session_start")();
  assert.match(await pi.run("declare_plan", plan), /Plan declared/);
  const refused = await pi.call("edit", { path: "x" });
  assert.equal(refused?.block, true);
  assert.match(refused.reason, /assess_foresight/);
  assert.equal(await pi.call("read", { path: "x" }), undefined);
  assert.equal(await pi.call("bash", { command: "git status" }), undefined);
  assert.match(await pi.run("assess_foresight", { risk: "routine", predictions: pred, no_hazard_because: "a local edit, undone by git checkout" }), /Assessment recorded/);
  assert.equal(await pi.call("edit", { path: "x" }), undefined);
});

test("a push needs a protected assessment; a refused assessment records nothing", async () => {
  const pi = fakePi();
  await pi.on.get("session_start")();
  await pi.run("declare_plan", plan);
  await pi.run("assess_foresight", { risk: "routine", predictions: pred, no_hazard_because: "a local edit, undone by git checkout" });
  const push = { command: "git push origin HEAD:refs/heads/lane/x" };
  assert.match((await pi.call("bash", push)).reason, /protected/);
  assert.match(await pi.run("assess_foresight", { risk: "protected", predictions: pred }), /Refused/);
  assert.match((await pi.call("bash", push)).reason, /protected/);
  const ok = await pi.run("assess_foresight", {
    risk: "protected",
    horizon: "one Greenlane tick",
    constraints: [{ id: "c1", statement: "the lane is pushed non-force", evidence: "git push without --force, pre-push hook green" }],
    foresight: [{ trajectory: "the lane is queued", consequence: "Greenlane judges it" }],
    hazards: [{ trajectory: "a red lane reaches the founder", prevention: "run lane-tests first", recovery: "revert the lane commit" }],
    predictions: pred,
  });
  assert.match(ok, /Assessment recorded \(protected/);
  assert.equal(await pi.call("bash", push), undefined);
});

test("revising the plan makes the assessment stale", async () => {
  const pi = fakePi();
  await pi.on.get("session_start")();
  await pi.run("declare_plan", plan);
  await pi.run("assess_foresight", { risk: "routine", predictions: pred, no_hazard_because: "a local edit, undone by git checkout" });
  await pi.run("revise_plan", { goal: "ship a different change", subgoals: plan.subgoals });
  assert.match((await pi.call("edit", { path: "x" })).reason, /stale/);
});
