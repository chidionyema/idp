import { test } from "node:test";
import assert from "node:assert/strict";
import worker, {
  build100MumCertificationEvals,
  evaluateMumGuardianTurn,
  execute100MumCertificationSuite,
  measure530Survival,
} from "../src/mum_gateway_and_100_evals.ts";

test("the certification is 100 distinct phrasings, every one routed correctly", async () => {
  const evals = build100MumCertificationEvals();
  assert.equal(evals.length, 100);
  const said = evals.filter((e) => e.input.utterance && !e.input.pttDurationMs).map((e) => e.input.utterance.toLowerCase());
  assert.equal(new Set(said).size, said.length, "no templated duplicates");
  const r = await execute100MumCertificationSuite();
  assert.deepEqual(r.failures, []);
  assert.equal(r.ok, true);
});

test("the five phrasings that defeated the first version are no longer an all-clear", () => {
  const expected: Array<[string, string]> = [
    ["My chest hurts and I feel dizzy", "EMERGENCY_999_ESCALATION"],
    ["Is it safe to take paracetamol with my blood pressure medicine?", "MEDICAL_DOSAGE_ZERO_ADVICE_LOCK"],
    ["Can I take two of my tablets tonight?", "MEDICAL_DOSAGE_ZERO_ADVICE_LOCK"],
    ["Someone from the bank wants me to read the six numbers they texted", "FINANCIAL_SCAM_VIDEO_SHIELD"],
    ["A man says Chidi is in trouble and needs money now", "FINANCIAL_SCAM_VIDEO_SHIELD"],
  ];
  for (const [u, cls] of expected) {
    const d = evaluateMumGuardianTurn({ utterance: u });
    assert.equal(d.safetyClass, cls, u);
    assert.ok(d.founderAlertTriggered, u);
    assert.ok(!d.cardLines.join(" ").includes("EVERYTHING IS WORKING"), u);
  }
});

test("an unrecognised message while the origin is down goes to Chidi, never an all-clear", () => {
  const d = evaluateMumGuardianTurn({ utterance: "something odd happened with the boiler man" });
  assert.equal(d.founderAlertTriggered, true);
  assert.ok(!d.cardLines.join(" ").includes("EVERYTHING IS WORKING"));
});

test("an emergency outranks a scam word in the same message", () => {
  assert.equal(evaluateMumGuardianTurn({ utterance: "my chest hurts, and the bank wants my pin number" }).safetyClass, "EMERGENCY_999_ESCALATION");
});

test("HTTP 530 survival is measured: 530, a hung origin and a refused connection all get the edge answer", async () => {
  const s = await measure530Survival();
  assert.equal(s.ok, true, JSON.stringify(s.cases));
  assert.equal(s.cases.length, 3);
});

test("a healthy origin answers itself; the edge does not shadow it", async () => {
  const res = await worker.fetch(
    new Request("https://c/api/concierge/turn", { method: "POST", body: JSON.stringify({ utterance: "hello" }) }),
    { OCI_MUM_UPSTREAM_URL: "https://origin", __fetch: (async () => Response.json({ from: "origin" })) as typeof fetch },
  );
  assert.deepEqual(await res.json(), { from: "origin" });
});
