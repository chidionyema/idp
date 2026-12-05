#!/usr/bin/env node
// Layer 4 of the instruction-entry adversarial testing (idp#9172): every failure class the estate has recorded must be
// routed to at least one probe family, and every instruction must compile the universal probes. Prints
// optimus.instructions.estate_failure_classes_without_probe=N. BLIND (exit 2) if the catalog cannot be read, records no
// classes, or the universal catalogue compiles nothing for a plain instruction (the control).
import { readFileSync } from "node:fs";
import { compileAdversarialScenarios, estateCoverage, UNIVERSAL } from "../src/adversarial-classes.mjs";

let classes;
try {
  classes = JSON.parse(readFileSync(new URL("../../../catalog/issue-classes.json", import.meta.url), "utf8")).classes;
} catch (e) {
  console.error(`BLIND   catalog/issue-classes.json is unreadable: ${e.message}`);
  process.exit(2);
}
if (!Array.isArray(classes) || classes.length === 0) { console.error("BLIND   the catalog records no failure classes"); process.exit(2); }
if (compileAdversarialScenarios("The estate must prove the outcome operational in production.").length < UNIVERSAL.length) {
  console.error("BLIND   a plain instruction does not compile the universal adversarial scenarios");
  process.exit(2);
}
const { total, unrouted } = estateCoverage(classes);
for (const c of unrouted) console.log(`UNROUTED ${c}`);
console.log(`classes=${total} routed=${total - unrouted.length}`);
console.log(`optimus.instructions.estate_failure_classes_without_probe=${unrouted.length}`);
process.exit(unrouted.length === 0 ? 0 : 1);
