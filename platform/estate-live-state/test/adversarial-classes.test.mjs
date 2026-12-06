// The adversarial catalogue is deterministic and applies to every instruction (#9172). These tests attack it: the same
// words must always give the same scenarios, no caller may soften or drop them, and no input may crash the compiler.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { compileAdversarialScenarios, adversarialAudit, adversarialProjection, estateCoverage, UNIVERSAL, TRIGGERED, isAdversarial } from "../src/adversarial-classes.mjs";
import { acceptanceCanFail, intakeInstruction, verifyScenario, backfillAdversarial, INST_PREFIX } from "../src/instruction-custody.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const store = () => {
  const m = new Map();
  const st = { _m: m, get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)), delete: async (k) => m.delete(k), list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])), transaction: async (fn) => fn(st) };
  return st;
};
// A fixed-seed generator: every run of this suite sees the same hostile inputs.
function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const WORDS = ["token", "deploy", "every", "never", "hour", "queue", "url", "path", "founder", "surface", "build", "new", "secret", "3", "exactly", "retry", "lane", "limit", "show", "fix", "the", "estate", "must", "prove", "operational", "in", "production"];
const EDGE = ["", " ", "\n", "\r\n", ".", "...", "?!", "\u0000", "a", "\u00e9\u0301", "\u200b\u200b", "\u202eabc", "\ud83d\ude00".repeat(50), "x".repeat(10000), "Fix it. Fix it.", "A\r\nB\r\nC", "\t\t", "no terminator", "!!!", "1", "a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p"];

test("the same words always compile to the same scenarios, byte for byte, with unique ids and exact quotes", () => {
  const rnd = prng(20261205);
  for (let n = 0; n < 300; n++) {
    const text = Array.from({ length: 1 + Math.floor(rnd() * 40) }, () => WORDS[Math.floor(rnd() * WORDS.length)] + (rnd() < 0.15 ? "." : "")).join(" ");
    const a = compileAdversarialScenarios(text);
    const b = compileAdversarialScenarios(text);
    assert.equal(JSON.stringify(a), JSON.stringify(b), "deterministic");
    assert.equal(new Set(a.map((s) => s.id)).size, a.length, "unique ids");
    assert.ok(a.length >= UNIVERSAL.length && a.length <= 96);
    assert.deepEqual(a.slice(0, UNIVERSAL.length).map((s) => s.id), UNIVERSAL.map((u) => `adv-${u.id}`), "the universal set is always first and in order");
    for (const s of a) {
      assert.equal(text.slice(s.start_offset, s.end_offset), s.source_quote, `${s.id} quotes the instruction exactly`);
      assert.ok(acceptanceCanFail(s.then), `${s.id} has a criterion that can fail`);
      assert.ok(isAdversarial(s) && s.status === "PENDING_PRODUCTION_EVIDENCE" && s.refusal_receipt_sha256 === null);
    }
  }
});

test("hostile and degenerate texts never crash the compiler, and empty text compiles to nothing", () => {
  for (const t of EDGE) {
    const out = compileAdversarialScenarios(t);
    if (t.trim() === "") assert.deepEqual(out, [], JSON.stringify(t));
    else assert.ok(out.length >= UNIVERSAL.length, JSON.stringify(t.slice(0, 20)));
  }
  for (const bad of [undefined, null, 0, [], {}, ["a"]]) assert.doesNotThrow(() => compileAdversarialScenarios(bad));
  const long = compileAdversarialScenarios("x".repeat(10000));
  assert.ok(long[0].source_quote.length <= 4000);
});

test("a requirement's own words add exactly the probes they touch", () => {
  const ids = (t) => compileAdversarialScenarios(t).map((s) => s.id);
  assert.deepEqual(ids("Think about it."), UNIVERSAL.map((u) => `adv-${u.id}`));
  const big = ids("Rotate the API token every hour and never print it. Build a new gateway.");
  for (const want of ["adv-authorisation-1", "adv-clock-boundary-1", "adv-secret-hygiene-1", "adv-negation-quantity-1", "adv-partial-failure-2", "adv-duplicate-layer-2"]) assert.ok(big.includes(want), want);
  assert.ok(!big.includes("adv-founder-visibility-1"));
  for (const t of TRIGGERED) assert.ok(t.re instanceof RegExp && t.given && t.when && acceptanceCanFail(t.then), t.id);
});

test("every instruction takes the whole set at intake; a caller can neither supply, soften nor omit it", async () => {
  const st = store();
  const TEXT = "Rotate the API token every hour and never print it.";
  const weak = { id: "adv-fail-closed", kind: "adversarial_fail_closed", source_quote: TEXT, given: "g", when: "w", then: "it works fine and is all good and complete" };
  assert.equal((await intakeInstruction(store(), { prompt: TEXT, actor: "a", scenarios: [weak] })).status, 422, "a criterion that cannot fail is refused outright");
  const softer = { ...weak, then: "a receipt is recorded for the happy path only, nothing else is checked" };
  const own = { id: "sc-1", source_quote: TEXT, given: "any", when: "rotation due", then: "the token is rotated and a receipt with a sha256 is recorded exactly once" };
  const r = await intakeInstruction(st, { prompt: TEXT, actor: "a", scenarios: [softer, own] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const sc = r.body.instruction.scenarios;
  const expected = compileAdversarialScenarios(TEXT);
  assert.equal(sc.filter(isAdversarial).length, expected.length);
  assert.equal(sc.find((s) => s.id === "adv-fail-closed").then, expected.find((s) => s.id === "adv-fail-closed").then, "the caller's softer version is replaced");
  assert.ok(sc.some((s) => s.id === "sc-1"), "the caller's own scenario is kept");
  assert.deepEqual(adversarialAudit(r.body.instruction), { expected: expected.length, missing: [], altered: [] });
  const none = await intakeInstruction(store(), { prompt: TEXT, actor: "a" });
  assert.equal(none.body.instruction.scenarios.filter(isAdversarial).length, expected.length, "also without any proposal");
});

test("an adversarial scenario closes only on two distinct receipts: the effect and the refused breach", async () => {
  const st = store();
  const inst = (await intakeInstruction(st, { prompt: "Expose a live health probe and verify HTTP 200.", actor: "agent-a" })).body.instruction;
  const sc = inst.scenarios.find(isAdversarial).id;
  const base = { attested_identity: "gha:chidionyema/idp/.github/workflows/v.yml", receipt_sha256: sha("e"), production_evidence_url: "https://live.meridianlabs.cloud/health", evidence_summary: "operational HTTP 200 verified live in production" };
  for (const refusal of [undefined, "", "abc", sha("e"), "A".repeat(63), ["x"], 5]) {
    const r = await verifyScenario(st, inst.instruction_id, sc, { ...base, refusal_receipt_sha256: refusal });
    assert.equal(r.status, 422, JSON.stringify(refusal));
    assert.equal(r.body.error, "REFUSAL_RECEIPT_REQUIRED");
  }
  assert.equal((await verifyScenario(st, inst.instruction_id, sc, { ...base, refusal_receipt_sha256: sha("r") })).status, 200);
});

test("backfill gives every stored instruction the set, restores altered scenarios, reopens a VERIFIED one, and is idempotent", async () => {
  const st = store();
  const TEXT = "Show the founder every failed deploy within one minute.";
  const legacy = { schema: "estate-instruction-custody.v1", instruction_id: "inst-legacy", verbatim_text: TEXT, actor: "a", status: "VERIFIED", scenarios: [{ id: "sc-1", kind: "x", source_quote: TEXT, start_offset: 0, end_offset: TEXT.length, given: "g", when: "w", then: "receipt exactly once", status: "VERIFIED", receipt_sha256: sha("1"), verified_by: "gha:x" }], history_chain: [] };
  await st.put(`${INST_PREFIX}inst-legacy`, legacy);
  const first = await backfillAdversarial(st, 1000);
  assert.equal(first.body.instructions_changed, 1);
  let rec = await st.get(`${INST_PREFIX}inst-legacy`);
  assert.equal(rec.status, "FORMALIZED", "new unverified scenarios reopen a verified instruction");
  assert.ok(rec.scenarios.some((s) => s.id === "sc-1" && s.status === "VERIFIED"), "existing scenarios are untouched");
  assert.deepEqual(adversarialAudit(rec).missing, []);
  assert.equal(rec.history_chain.at(-1).event, "adversarial.backfilled");
  // tamper: soften one scenario's criterion
  rec.scenarios.find((s) => s.id === "adv-fail-closed").then = "ok it is fine and good enough for everything here";
  await st.put(`${INST_PREFIX}inst-legacy`, rec);
  assert.deepEqual(adversarialAudit(rec).altered, ["adv-fail-closed"]);
  assert.equal((await backfillAdversarial(st, 2000)).body.instructions_changed, 1);
  rec = await st.get(`${INST_PREFIX}inst-legacy`);
  assert.deepEqual(adversarialAudit(rec), { expected: rec.scenarios.filter(isAdversarial).length, missing: [], altered: [] });
  assert.equal((await backfillAdversarial(st, 3000)).body.instructions_changed, 0, "idempotent");
});

test("the projection ignores verification state but not wording or anchor", () => {
  const [a] = compileAdversarialScenarios("Fix the thing.");
  assert.equal(adversarialProjection(a), adversarialProjection({ ...a, status: "VERIFIED", receipt_sha256: "x", verified_by: "y" }));
  for (const k of ["then", "when", "given", "source_quote", "start_offset", "end_offset", "kind", "id"]) assert.notEqual(adversarialProjection(a), adversarialProjection({ ...a, [k]: k.endsWith("offset") ? 9 : "changed" }), k);
});

test("estate failure classes: every class the catalog records is routed to at least one probe family", () => {
  const classes = JSON.parse(fs.readFileSync(new URL("../../../catalog/issue-classes.json", import.meta.url))).classes;
  const c = estateCoverage(classes);
  assert.ok(c.total >= 100);
  assert.deepEqual(c.unrouted, [], `no probe family for: ${c.unrouted.join(", ")}`);
  assert.deepEqual(estateCoverage([{ class: "zzz-unrelated", gap: "qqq" }]).unrouted, ["zzz-unrelated"], "an unroutable class is reported, not hidden");
});

test("incompatible trainer/exporter interpreters route to a falsifiable toolchain isolation scenario",()=>{assert.deepEqual(estateCoverage([{class:"exporter-shares-trainer-interpreter",gap:"incompatible upstream and downstream pins"}]).unrouted,[]);const s=compileAdversarialScenarios("Export the trained model using a separate exporter interpreter.").find(x=>x.kind==="adversarial_toolchain_isolation");assert.ok(s);assert.match(s.then,/refused before paid compute/);assert.ok(acceptanceCanFail(s.then));});


test("one-shot certification requires all ten fault obligations before any clause cap", () => {
  const ids = [
    "transport-failover", "provider-expiry", "agent-death", "lost-ack", "duplicate-packet",
    "intentional-repeat", "concurrent-promotion", "ci-exhaustion", "deploy-failure", "false-success",
  ].map((id) => "adv-one-shot-" + id);
  for (const prompt of [
    "Certify the mathematical one-shot law.",
    "Full autonomous certification.",
    "Deploy the unified execution machinery.",
    "Rotate the token every hour and build a new gateway. ".repeat(120) + "Certify one shot.",
  ]) {
    const scenarios = compileAdversarialScenarios(prompt);
    const actual = scenarios.filter((s) => s.id.startsWith("adv-one-shot-"));
    assert.deepEqual(actual.map((s) => s.id), ids);
    assert.equal(new Set(scenarios.map((s) => s.id)).size, scenarios.length);
    assert.ok(scenarios.length <= 96);
    for (const s of actual) {
      assert.equal(prompt.slice(s.start_offset, s.end_offset), s.source_quote);
      assert.ok(acceptanceCanFail(s.then), s.id);
      assert.equal(s.status, "PENDING_PRODUCTION_EVIDENCE");
      assert.equal(s.receipt_sha256, null);
      assert.equal(s.refusal_receipt_sha256, null);
    }
    assert.deepEqual(compileAdversarialScenarios(prompt), scenarios);
  }
  assert.ok(!compileAdversarialScenarios("Fix the thing.").some((s) => s.id.startsWith("adv-one-shot-")));
});

test("a missing or weakened one-shot fault obligation is detected by existing custody audit", () => {
  const prompt = "Certify the one-shot law.";
  const scenarios = compileAdversarialScenarios(prompt);
  const required = scenarios.filter((s) => s.id.startsWith("adv-one-shot-"));
  assert.equal(required.length, 10);
  for (const target of required) {
    const absent = scenarios.filter((s) => s.id !== target.id);
    assert.deepEqual(adversarialAudit({ verbatim_text: prompt, scenarios: absent }).missing, [target.id]);
    const altered = scenarios.map((s) => s.id === target.id ? { ...s, then: "A green build is enough." } : s);
    assert.deepEqual(adversarialAudit({ verbatim_text: prompt, scenarios: altered }).altered, [target.id]);
  }
});
