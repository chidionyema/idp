#!/usr/bin/env node
// Layer 3 of the instruction-entry adversarial testing (idp#9172): guard-deletion mutation testing, deterministic.
// Each mutant deletes ONE refusal in the custody write path (by exact text), in a scratch copy of src/ and test/, and
// the custody suites must FAIL. A mutant that still passes is a guard no test defends. The mutant list is fixed, the
// order is fixed, no clock or randomness is used. Prints optimus.instructions.custody_mutants_surviving=N.
// BLIND (exit 2) if the unmutated control does not pass, or if a mutation's target text is not found (the list went stale).
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SUITES = ["test/instruction-custody.test.mjs", "test/adversarial-classes.test.mjs", "test/instruction-fuzz.test.mjs"];
const C = "src/instruction-custody.mjs";
const MUTANTS = [
  ["verifier-not-attested", C, "if (!/^gha:\\S+$/.test(verified_by)) return", "if (false) return"],
  ["receipt-hash-unchecked", C, "if (!SHA256_RE.test(receipt_sha256)) return", "if (false) return"],
  ["self-verification-allowed", C, "if (verified_by === rec.actor || (Array.isArray(rec.touched_by) && rec.touched_by.includes(verified_by))) {", "if (false) {"],
  ["touched-by-ignored", C, "|| (Array.isArray(rec.touched_by) && rec.touched_by.includes(verified_by))", ""],
  ["closure-without-production-url", C, "if (!/^https:\\/\\/\\S+$/.test(production_evidence_url)) {", "if (false) {"],
  ["adversarial-one-receipt", C, "if (isAdversarial(sc) && (!SHA256_RE.test(refusal_receipt_sha256) || refusal_receipt_sha256 === receipt_sha256)) {", "if (false) {"],
  ["adversarial-receipts-may-match", C, "|| refusal_receipt_sha256 === receipt_sha256)) {", ")) {"],
  ["acceptance-that-cannot-fail", C, "if (!acceptanceCanFail(sc.then)) return", "if (false) return"],
  ["span-not-compared-to-verbatim", C, "end !== start + q.length || v.slice(start, end) !== q) {", "end !== start + q.length) {"],
  ["duplicate-scenario-id-accepted", C, "if (typeof id !== \"string\" || !id.trim() || ids.has(id)) {", "if (typeof id !== \"string\" || !id.trim()) {"],
  ["dropped-requirement-accepted", C, "if (!spans.some(([start, end]) => start <= i && i < end)) {", "if (false) {"],
  ["caller-adversarial-scenarios-kept", C, "if (isAdversarial(compiled[i]) || String(compiled[i].id).startsWith(\"adv-\")) compiled.splice(i, 1);", ""],
  ["body-names-attested-actor", C, "const actor_attested = attestedIdentity !== \"\" || body?.attested_actor === true;", "const actor_attested = true;"],
];

const run = (dir) => spawnSync(process.execPath, ["--test", ...SUITES], { cwd: dir, encoding: "utf8", timeout: 90000 });
const scratch = (mutate) => {
  // the scratch copy is a sibling of this package: src and test import their neighbours (../../founder-passkey, ../../../catalog) by relative path
  const dir = mkdtempSync(join(ROOT, "..", ".custody-mutant-"));
  cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(ROOT, "test"), join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "package.json"), readFileSync(join(ROOT, "package.json")));
  const stale = mutate ? mutate(dir) : false;
  return { dir, stale };
};

const control = scratch();
const base = run(control.dir);
rmSync(control.dir, { recursive: true, force: true });
if (base.status !== 0) { console.error("BLIND   the unmutated control does not pass the custody suites"); process.exit(2); }

let surviving = 0;
for (const [name, file, from, to] of MUTANTS) {
  const m = scratch((dir) => {
    const p = join(dir, file);
    const text = readFileSync(p, "utf8");
    if (text.split(from).length !== 2) return true;       // the target must occur exactly once
    writeFileSync(p, text.replace(from, () => to));
    return false;
  });
  if (m.stale) { console.error(`BLIND   mutant ${name}: target text is not found exactly once (the mutant list is stale)`); rmSync(m.dir, { recursive: true, force: true }); process.exit(2); }
  const out = run(m.dir);
  rmSync(m.dir, { recursive: true, force: true });
  const killed = out.status !== 0;
  if (!killed) surviving += 1;
  console.log(`${killed ? "KILLED  " : "SURVIVED"} ${name}`);
}
console.log(`optimus.instructions.custody_mutants_surviving=${surviving}`);
process.exit(surviving === 0 ? 0 : 1);
