import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePromptToScenarios, sha256Hex } from "../src/instruction-custody.mjs";
import { traceRequirements, conservationSummary } from "../src/conservation-trace.mjs";

const PROMPT = "Every founder prompt must be captured verbatim. The estate must prove the outcome operational in production.";
const RECEIPT = "a".repeat(64);
const record = (over = {}) => ({ instruction_id: "inst-t", actor: "agent-a", verbatim_text: PROMPT, scenarios: compilePromptToScenarios(PROMPT), ...over });
const verify = (rec, by = "independent-b", url = "https://live.meridianlabs.cloud/health") =>
  rec.scenarios.forEach((s) => Object.assign(s, { status: "VERIFIED", verified_by: by, receipt_sha256: RECEIPT, production_evidence_url: url }));

test("a freshly compiled instruction traces every requirement to a scenario and a criterion that can fail, and names W unresolved", () => {
  const rows = traceRequirements(record());
  assert.equal(rows.length, 2);
  for (const r of rows) { assert.equal(r.S, true); assert.equal(r.B, true); assert.equal(r.state, "OPEN"); assert.equal(r.W, "UNRESOLVED"); }
});
test("boundary 1: a requirement with its scenario removed is UNTRACED, not silently absent", () => {
  const rec = record(); rec.scenarios = rec.scenarios.filter((s) => !s.source_quote.startsWith("The estate must prove"));
  const rows = traceRequirements(rec);
  assert.equal(rows[1].state, "UNTRACED");
  assert.equal(conservationSummary([rec]).requirements_unaccounted, 1);
});
test("boundary 2: a weaker acceptance criterion is WEAKENED", () => {
  const rec = record(); rec.scenarios[0].then = "It works";
  assert.equal(traceRequirements(rec)[0].state, "WEAKENED");
});
test("a scenario whose span is not the verbatim slice does not count as tracing anything", () => {
  const rec = record(); rec.scenarios[0].source_quote = "something the founder never said";
  assert.equal(traceRequirements(rec)[0].state, "UNTRACED");
});
test("boundary 7: verified with a receipt but no production URL is SETTLED_WITHOUT_EFFECT; with one it is VERIFIED", () => {
  const rec = record(); verify(rec, "independent-b", "");
  assert.deepEqual(traceRequirements(rec).map((r) => r.state), ["SETTLED_WITHOUT_EFFECT", "SETTLED_WITHOUT_EFFECT"]);
  assert.equal(conservationSummary([rec]).requirements_settled_without_effect, 2);
  verify(rec);
  assert.deepEqual(traceRequirements(rec).map((r) => r.state), ["VERIFIED", "VERIFIED"]);
  assert.equal(conservationSummary([rec]).requirements_verified, 2);
  assert.deepEqual(conservationSummary([rec]).instructions_in_breach, []);
});
test("the actor verifying its own requirement is SELF_VERIFIED, never VERIFIED", () => {
  const rec = record(); verify(rec, "agent-a");
  assert.equal(traceRequirements(rec)[0].state, "SELF_VERIFIED");
  assert.deepEqual(conservationSummary([rec]).instructions_in_breach, ["inst-t"]);
});
test("repeated identical clauses stay distinct requirements with their own spans", async () => {
  const text = "Fix it. Fix it.";
  const rec = { instruction_id: "inst-r", actor: "a", verbatim_text: text, scenarios: compilePromptToScenarios(text) };
  const rows = traceRequirements(rec);
  assert.equal(rows.length, 2); assert.notEqual(rows[0].start_offset, rows[1].start_offset);
  rec.scenarios.pop();
  assert.deepEqual(traceRequirements(rec).map((r) => r.state), ["OPEN", "UNTRACED"]);
  assert.ok(await sha256Hex(text));
});
test("no instructions, no requirements, nothing certified by absence", () => {
  const s = conservationSummary([]);
  assert.equal(s.requirements_total, 0); assert.equal(s.requirements_verified, 0);
});
