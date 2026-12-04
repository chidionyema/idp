// #9284: LightSpeed settles a delivery only on independent production proof.
import test from "node:test";
import assert from "node:assert/strict";
import { settle } from "../src/settle.ts";

const SHA = "a".repeat(40);
const p = (surface: string, state: string, description?: string) => ({ context: `production-proof/${surface}`, state, description });
const r = (surface: string, state: string) => ({ context: `production-recovery/${surface}`, state });

test("every shipped surface proven: settled", () => {
  const s = settle(SHA, [p("estate-live-state", "success"), p("public-sites-edge", "success"), { context: "ci", state: "failure" }]);
  assert.equal(s.verdict, "SETTLED");
  assert.equal(s.settled, true);
});

test("no production proof at all is unproven, never settled", () => {
  const s = settle(SHA, [{ context: "ci-success", state: "success" }]);
  assert.equal(s.verdict, "UNPROVEN");
  assert.equal(s.settled, false);
});

test("a failed proof is failed and names why", () => {
  const s = settle(SHA, [p("estate-live-state", "success"), p("lightspeed-promoter", "failure", "production runs b, not the shipped a")]);
  assert.equal(s.verdict, "FAILED");
  assert.match(s.surfaces["lightspeed-promoter"].why ?? "", /not the shipped/);
});

test("a failed proof with recovery in flight keeps the obligation open", () => {
  const s = settle(SHA, [p("estate-live-state", "failure"), r("estate-live-state", "pending")]);
  assert.equal(s.verdict, "RECOVERING");
  assert.equal(s.settled, false);
});

test("the newest status per context wins", () => {
  const s = settle(SHA, [p("estate-live-state", "success"), p("estate-live-state", "failure")]);
  assert.equal(s.verdict, "SETTLED");
});

test("a proof still running is pending", () => {
  assert.equal(settle(SHA, [p("estate-live-state", "pending")]).verdict, "PENDING");
});

test("GET /delivery/<sha> with no App identity is BLIND, never settled", async () => {
  const { default: worker } = await import("../src/index.ts");
  const res = await worker.fetch(new Request(`https://x/delivery/${SHA}`), { REPO: "o/r" } as never);
  assert.equal(res.status, 503);
  const body = (await res.json()) as { verdict: string; settled: boolean };
  assert.equal(body.verdict, "BLIND");
  assert.equal(body.settled, false);
});
