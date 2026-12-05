#!/usr/bin/env node
// How many deliberately seeded conservation breaches the audit FAILS to flag (idp#9172, parent #8415). 0 means the
// audit catches an omitted requirement, a weakened criterion, a settlement without effect and a self-verification, and
// that the write path refuses a criterion that cannot fail, a closure by a typed name and a closure with no production URL.
// Prints optimus.instructions.conservation_falsifiers_missed=N. BLIND (exit 2) if the clean control is not clean.
import { compilePromptToScenarios, intakeInstruction, verifyScenario } from "../src/instruction-custody.mjs";
import { traceRequirements, conservationSummary } from "../src/conservation-trace.mjs";

const PROMPT = "Every founder prompt must be captured verbatim. The estate must prove the outcome operational in production.";
const fresh = () => ({ instruction_id: "inst-o", actor: "agent-a", actor_attested: true, verbatim_text: PROMPT, scenarios: compilePromptToScenarios(PROMPT) });
const states = (rec) => traceRequirements(rec).map((r) => r.state);
const verify = (rec, by, url) => rec.scenarios.forEach((s) => Object.assign(s, { status: "VERIFIED", verified_by: by, receipt_sha256: "a".repeat(64), production_evidence_url: url }));

if (states(fresh()).some((s) => s !== "OPEN")) { console.error("BLIND   the clean control did not trace cleanly"); process.exit(2); }
let missed = 0;
const omitted = fresh(); omitted.scenarios = omitted.scenarios.filter((x) => !x.source_quote.startsWith("The estate must prove"));
if (!states(omitted).includes("UNTRACED")) missed += 1;                       // prompt -> specification
const weak = fresh(); weak.scenarios[0].then = "It works";
if (!states(weak).includes("WEAKENED")) missed += 1;                          // specification -> acceptance criterion
const noEffect = fresh(); verify(noEffect, "independent-b", "");
if (!states(noEffect).includes("SETTLED_WITHOUT_EFFECT")) missed += 1;        // deployment -> settlement
const own = fresh(); verify(own, "agent-a", "https://live.meridianlabs.cloud/health");
if (!states(own).includes("SELF_VERIFIED")) missed += 1;                       // independent verification
const typed = fresh(); typed.actor_attested = false; verify(typed, "independent-b", "https://live.meridianlabs.cloud/health");
if (!states(typed).includes("INDEPENDENCE_UNPROVEN")) missed += 1;            // a verifier cannot be proven independent of an unattested raiser
const toucher = fresh(); toucher.touched_by = ["gha:chidionyema/idp/.github/workflows/b.yml"]; verify(toucher, "gha:chidionyema/idp/.github/workflows/b.yml", "https://live.meridianlabs.cloud/health");
if (!states(toucher).includes("SELF_VERIFIED")) missed += 1;                   // the workflow that claimed it verifying it

const ghost = fresh(); ghost.clarification_resolution = { precedent_instruction_id: "inst-nowhere" };
if (conservationSummary([ghost]).decisions_without_memory !== 1) missed += 1;   // memory -> decision: a precedent that is not stored
const idle = fresh(); idle.work_packets = [{ packet_id: "wp-1", issue: 1 }];
if (conservationSummary([idle]).requirements_without_action < 1) missed += 1;   // work packet -> action: a claim nobody acted on
const store = () => {
  const m = new Map();
  const st = { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)), delete: async (k) => m.delete(k), list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix))), transaction: async (fn) => fn(st) };
  return st;
};
const SAID = "Every surface must enforce instruction custody.";
const proposed = (then) => ({ prompt: SAID, actor: "agent-a", scenarios: [{ id: "sc-1", source_quote: SAID, given: "any surface", when: "a prompt arrives", then }] });
if ((await intakeInstruction(store(), proposed("a receipt with a 64-hex sha256 is recorded and an unreceipted surface is reported UNENFORCED"))).status !== 201) { console.error("BLIND   a checkable criterion was refused"); process.exit(2); }
if ((await intakeInstruction(store(), proposed("It works"))).status !== 422) missed += 1;                  // write path: a criterion that cannot fail
const st = store();
const inst = (await intakeInstruction(st, { prompt: PROMPT, actor: "agent-a" })).body.instruction;
const good = { receipt_sha256: "a".repeat(64), production_evidence_url: "https://live.meridianlabs.cloud/health", evidence_summary: "operational HTTP 200 verified live in production" };
if ((await verifyScenario(st, inst.instruction_id, inst.scenarios[0].id, { ...good, verified_by: "independent-b" })).status !== 403) missed += 1;   // write path: a typed name verifies
if ((await verifyScenario(st, inst.instruction_id, inst.scenarios[0].id, { ...good, attested_identity: "gha:chidionyema/idp/.github/workflows/v.yml", production_evidence_url: "" })).status !== 422) missed += 1; // write path: no production URL
console.log(`optimus.instructions.conservation_falsifiers_missed=${missed}`);
