#!/usr/bin/env node
// How many deliberately seeded conservation breaches the audit FAILS to flag (idp#9172, parent #8415). 0 means the
// audit catches an omitted requirement, a weakened criterion, a settlement without effect and a self-verification.
// Prints optimus.instructions.conservation_falsifiers_missed=N. BLIND (exit 2) if the clean control is not clean.
import { compilePromptToScenarios } from "../src/instruction-custody.mjs";
import { traceRequirements } from "../src/conservation-trace.mjs";

const PROMPT = "Every founder prompt must be captured verbatim. The estate must prove the outcome operational in production.";
const fresh = () => ({ instruction_id: "inst-o", actor: "agent-a", verbatim_text: PROMPT, scenarios: compilePromptToScenarios(PROMPT) });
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
console.log(`optimus.instructions.conservation_falsifiers_missed=${missed}`);
