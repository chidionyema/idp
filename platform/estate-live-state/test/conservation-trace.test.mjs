import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePromptToScenarios, sha256Hex } from "../src/instruction-custody.mjs";
import { compileAdversarialScenarios, isAdversarial } from "../src/adversarial-classes.mjs";
import fs from "node:fs";
import { traceRequirements, conservationSummary, LEARNING } from "../src/conservation-trace.mjs";

const PROMPT = "Every founder prompt must be captured verbatim. The estate must prove the outcome operational in production.";
const RECEIPT = "a".repeat(64);
const record = (over = {}) => ({ instruction_id: "inst-t", actor: "agent-a", actor_attested: true, verbatim_text: PROMPT, scenarios: [...compilePromptToScenarios(PROMPT), ...compileAdversarialScenarios(PROMPT)], ...over });
const verify = (rec, by = "independent-b", url = "https://live.meridianlabs.cloud/health") =>
  rec.scenarios.forEach((s) => Object.assign(s, { status: "VERIFIED", verified_by: by, receipt_sha256: RECEIPT, production_evidence_url: url, ...(isAdversarial(s) ? { refusal_receipt_sha256: "b".repeat(64) } : {}) }));

test("a freshly compiled instruction traces every requirement to a scenario and a criterion that can fail, and names W unbound", () => {
  const rows = traceRequirements(record());
  assert.equal(rows.length, 2);
  for (const r of rows) { assert.equal(r.S, true); assert.equal(r.B, true); assert.equal(r.state, "OPEN"); assert.equal(r.W, "UNBOUND"); }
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
  const positive = compilePromptToScenarios(text);
  const rec = { instruction_id: "inst-r", actor: "a", verbatim_text: text, scenarios: [...positive, ...compileAdversarialScenarios(text)] };
  const rows = traceRequirements(rec);
  assert.equal(rows.length, 2); assert.notEqual(rows[0].start_offset, rows[1].start_offset);
  rec.scenarios.splice(positive.length - 1, 1);
  assert.deepEqual(traceRequirements(rec).map((r) => r.state), ["OPEN", "UNTRACED"]);
  assert.ok(await sha256Hex(text));
});
test("no instructions, no requirements, nothing certified by absence", () => {
  const s = conservationSummary([]);
  assert.equal(s.requirements_total, 0); assert.equal(s.requirements_verified, 0);
});

test("a verifier that cannot be told apart from an unattested raiser proves nothing: INDEPENDENCE_UNPROVEN", () => {
  const rec = record({ actor_attested: false }); verify(rec);
  assert.deepEqual(traceRequirements(rec).map((r) => r.state), ["INDEPENDENCE_UNPROVEN", "INDEPENDENCE_UNPROVEN"]);
  assert.equal(traceRequirements(rec)[0].V, false);
  const sum = conservationSummary([rec]);
  assert.equal(sum.requirements_independence_unproven, 2);
  assert.equal(sum.requirements_verified, 0);
  assert.deepEqual(sum.instructions_in_breach, ["inst-t"]);
  const legacy = record(); delete legacy.actor_attested; verify(legacy);
  assert.equal(traceRequirements(legacy)[0].state, "INDEPENDENCE_UNPROVEN", "a record from before attestation is not credited");
});
test("a workflow that raised or claimed the instruction is SELF_VERIFIED when it verifies, however its actor is spelled", () => {
  const rec = record({ actor: "agent-a", touched_by: ["gha:chidionyema/idp/.github/workflows/builder.yml"] });
  verify(rec, "gha:chidionyema/idp/.github/workflows/builder.yml");
  assert.deepEqual(traceRequirements(rec).map((r) => r.state), ["SELF_VERIFIED", "SELF_VERIFIED"]);
  const other = record({ touched_by: ["gha:chidionyema/idp/.github/workflows/builder.yml"] });
  verify(other, "gha:chidionyema/idp/.github/workflows/verifier.yml");
  assert.deepEqual(traceRequirements(other).map((r) => r.state), ["VERIFIED", "VERIFIED"]);
});

test("memory -> decision: a clarification resolved from a precedent must cite an instruction that is in memory", () => {
  const a = record({ instruction_id: "inst-a" });
  const b = record({ instruction_id: "inst-b", clarification_resolution: { precedent_instruction_id: "inst-a" } });
  const ghost = record({ instruction_id: "inst-g", clarification_resolution: { precedent_instruction_id: "inst-nowhere" } });
  const self = record({ instruction_id: "inst-s", clarification_resolution: { precedent_instruction_id: "inst-s" } });
  assert.deepEqual([conservationSummary([a, b]).decisions_total, conservationSummary([a, b]).decisions_without_memory], [1, 0]);
  const bad = conservationSummary([a, b, ghost, self]);
  assert.deepEqual([bad.decisions_total, bad.decisions_without_memory], [3, 2], "a precedent that is not stored, or is itself, is no memory");
});

test("action and progress are read from what the edge observed, not from the instruction's own claims", () => {
  const none = record({ work_packets: [{ packet_id: "wp-1" }] });
  assert.equal(traceRequirements(none)[0].A, false);
  const open = record({ work_packets: [{ packet_id: "wp-1" }], actions: [{ number: 1, merged_at: null }] });
  assert.deepEqual([traceRequirements(open)[0].A, traceRequirements(open)[0].P], [true, false]);
  const merged = record({ work_packets: [{ packet_id: "wp-1" }], actions: [{ number: 1, merged_at: "2026-12-05T18:00:00Z" }] });
  assert.deepEqual([traceRequirements(merged)[0].A, traceRequirements(merged)[0].P], [true, true]);
  const sum = conservationSummary([none, open, merged]);
  assert.deepEqual([sum.requirements_without_action, sum.requirements_action_unmerged], [2, 2], "two requirements per record");
});

test("failure -> learning: every breach state names a failure class and a debug pack that exist in the repository", () => {
  const classes = JSON.parse(fs.readFileSync(new URL("../../../catalog/issue-classes.json", import.meta.url))).classes.map((c) => c.class);
  const packs = JSON.parse(fs.readFileSync(new URL("../../../docs/debugging-packs.json", import.meta.url))).packs.map((p) => p.id);
  for (const [state, l] of Object.entries(LEARNING)) {
    assert.ok(classes.includes(l.class), `${state}: class ${l.class} is not in catalog/issue-classes.json`);
    assert.ok(packs.includes(l.pack), `${state}: pack ${l.pack} is not in docs/debugging-packs.json`);
  }
  for (const state of ["UNTRACED", "WEAKENED", "SELF_VERIFIED", "SETTLED_WITHOUT_EFFECT", "INDEPENDENCE_UNPROVEN"]) assert.ok(LEARNING[state], `${state} has no learning entry`);
  assert.equal(conservationSummary([record()]).breach_states_without_learning, 0);
});

test("layer 1: an instruction whose adversarial scenarios were deleted is ADVERSARIAL_MISSING, and closing everything else does not settle it", () => {
  const rec = record(); rec.scenarios = rec.scenarios.filter((s) => !isAdversarial(s));
  assert.ok(traceRequirements(rec).every((r) => r.state === "ADVERSARIAL_MISSING"));
  verify(rec);
  assert.ok(traceRequirements(rec).every((r) => r.state === "ADVERSARIAL_MISSING"), "verified positives cannot hide missing adversarial scenarios");
  const sum = conservationSummary([rec]);
  assert.equal(sum.requirements_adversarial_gap, 2);
  assert.deepEqual(sum.instructions_in_breach, ["inst-t"]);
});
test("layer 1: an adversarial scenario whose criterion was softened is ADVERSARIAL_TAMPERED", () => {
  const rec = record(); const adv = rec.scenarios.find(isAdversarial); adv.then = "It works";
  assert.ok(traceRequirements(rec).every((r) => r.state === "ADVERSARIAL_TAMPERED"));
  assert.equal(conservationSummary([rec]).requirements_adversarial_gap, 2);
});
test("layer 1: an adversarial scenario closed with one receipt (no distinct refusal receipt) leaves the requirement OPEN", () => {
  const rec = record(); verify(rec);
  const adv = rec.scenarios.find(isAdversarial); adv.refusal_receipt_sha256 = adv.receipt_sha256;
  assert.ok(traceRequirements(rec).every((r) => r.state === "OPEN"));
  adv.refusal_receipt_sha256 = null;
  assert.ok(traceRequirements(rec).every((r) => r.state === "OPEN"));
});
