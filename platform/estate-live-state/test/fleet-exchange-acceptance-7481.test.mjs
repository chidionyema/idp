// idp#7481 founder continuation 7402120824: required NEGATIVE acceptance tests for the
// workflow-at-main FleetExchange, run against FleetExchangeDO directly (no network).
//
// N1 effect-class + target binding: only kind workflow-at-main on a .github/workflows path is
//    admitted; an answer for any other path, or with a malformed commit/digest, is refused.
// N2 durable recovery of an interrupted provider operation: a request persisted before the
//    dispatch call returned (instance evicted mid-call) is recovered by the edge clock.
// N3 one fenced effect executor: a worker run whose lease was superseded cannot record a
//    result; only the current lease holder's run can, so there is one logical execution.
// N5 proof settlement only for an existing matching obligation: verify on an unknown id,
//    before a result, or with a mismatching observation never settles VERIFIED.
// N7 restart + replay: a second DO instance over the same storage replays ask/claim/result/
//    verify messages without a second logical execution.

import test from "node:test";
import assert from "node:assert/strict";
import { FleetExchangeDO, LEASE_MS, DELIVER_TIMEOUT_MS } from "../src/fleet-exchange-do.mjs";

const SENDER = "gha:chidionyema/idp/.github/workflows/fleet-exchange-canary.yml";
const WORKER = "gha:chidionyema/idp/.github/workflows/fleet-exchange-worker.yml";
const OBSERVER = "gha:chidionyema/idp/.github/workflows/fleet-exchange-observer.yml";
const Q = { kind: "workflow-at-main", path: ".github/workflows/ci.yml" };
const ANSWER = { path: Q.path, commit: "a".repeat(40), sha256: "b".repeat(64), name: "ci" };

function storage() {
  const m = new Map();
  const s = {
    async get(k) { return structuredClone(m.get(k)); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]));
    },
  };
  return { s, m };
}

function mk(st, { dispatch, clock }) {
  return new FleetExchangeDO({ storage: st.s }, { __now: () => clock.t, __dispatch: dispatch });
}

const post = (fx, p, body) =>
  fx.fetch(new Request(`https://fx${p}`, { method: "POST", body: JSON.stringify(body) })).then(async (r) => ({ status: r.status, body: await r.json() }));

test("N1: effect class and target are bound; anything else is refused", async () => {
  const clock = { t: 1_800_000_000_000 };
  const st = storage();
  const fx = mk(st, { clock, dispatch: async () => ({ ok: true }) });
  assert.equal((await post(fx, "/ask", { sender: SENDER, question: { kind: "shell", path: Q.path } })).status, 422);
  assert.equal((await post(fx, "/ask", { sender: SENDER, question: { kind: Q.kind, path: "bin/x.sh" } })).status, 422);
  assert.equal((await post(fx, "/ask", { sender: SENDER, question: { kind: Q.kind, path: ".github/workflows/../../x.yml" } })).status, 422);
  const a = await post(fx, "/ask", { sender: SENDER, question: Q });
  assert.equal(a.status, 201);
  const { body: { fence } } = await post(fx, "/claim", { identity: WORKER, id: a.body.id, run_id: "r1" });
  for (const bad of [{ ...ANSWER, path: ".github/workflows/other.yml" }, { ...ANSWER, commit: "zz" }, { ...ANSWER, sha256: "c" }]) {
    assert.equal((await post(fx, "/result", { identity: WORKER, id: a.body.id, run_id: "r1", fence, answer: bad })).status, 422);
  }
});

test("N2: a request interrupted inside the provider call is recovered by the edge clock", async () => {
  const clock = { t: 1_800_000_000_000 };
  const st = storage();
  // Instance 1 persists the request, then is evicted while the provider call is in flight.
  let inCall;
  const entered = new Promise((r) => (inCall = r));
  const hang = mk(st, { clock, dispatch: () => (inCall(), new Promise(() => {})) });
  const pending = post(hang, "/ask", { sender: SENDER, question: Q });
  await entered; // deterministic: the provider call has started and will never return
  const [stranded] = [...(await st.s.list({ prefix: "req:" })).values()];
  assert.ok(stranded, "the request was persisted before the provider call");
  void pending;
  // Instance 2 (restart) runs the clock after the delivery window.
  const calls = [];
  const fx = mk(st, { clock, dispatch: async (ev, p) => (calls.push([ev, p.request_id]), { ok: true }) });
  clock.t += DELIVER_TIMEOUT_MS + 1;
  const tick = await (await fx.fetch(new Request("https://fx/tick", { method: "POST" }))).json();
  assert.deepEqual(tick.touched.map((x) => x.id), [stranded.id], "the stranded request was not recovered");
  assert.deepEqual(calls, [["fleet-exchange-ask", stranded.id]]);
  const rec = await st.s.get(`req:${stranded.id}`);
  assert.equal(rec.state, "DELIVERED");
  assert.ok(rec.receipts.some((r) => r.stage === "REDELIVERED"));
});

test("N3: a superseded worker run cannot record a result (fenced single executor)", async () => {
  const clock = { t: 1_800_000_000_000 };
  const st = storage();
  const fx = mk(st, { clock, dispatch: async () => ({ ok: true }) });
  const { body: { id } } = await post(fx, "/ask", { sender: SENDER, question: Q });
  const c1 = await post(fx, "/claim", { identity: WORKER, id, run_id: "run-A" });
  assert.equal(c1.status, 200);
  assert.ok(c1.body.fence, "claim returns a fencing token");
  clock.t += LEASE_MS + 1;
  await fx.fetch(new Request("https://fx/tick", { method: "POST" }));
  const c2 = await post(fx, "/claim", { identity: WORKER, id, run_id: "run-B" });
  assert.equal(c2.status, 200);
  assert.ok(c2.body.fence > c1.body.fence, "a new lease carries a higher fence");
  // run-A wakes up late and answers with its stale fence: refused, nothing applied.
  const stale = await post(fx, "/result", { identity: WORKER, id, run_id: "run-A", fence: c1.body.fence, answer: ANSWER });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.fenced, true);
  // An answer with no fence is refused too.
  assert.equal((await post(fx, "/result", { identity: WORKER, id, run_id: "run-B", answer: ANSWER })).status, 409);
  const ok = await post(fx, "/result", { identity: WORKER, id, run_id: "run-B", fence: c2.body.fence, answer: ANSWER });
  assert.equal(ok.status, 200);
  const rec = await st.s.get(`req:${id}`);
  assert.equal(rec.receipts.filter((r) => r.stage === "RESULT_RECORDED").length, 1);
  assert.equal(rec.receipts.find((r) => r.stage === "RESULT_RECORDED").run_id, "run-B");
});

test("N5: settlement only for an existing, matching obligation", async () => {
  const clock = { t: 1_800_000_000_000 };
  const st = storage();
  const fx = mk(st, { clock, dispatch: async () => ({ ok: true }) });
  assert.equal((await post(fx, "/verify", { identity: OBSERVER, id: "fx-1800000000000-deadbeef", observed: ANSWER })).status, 404);
  const { body: { id } } = await post(fx, "/ask", { sender: SENDER, question: Q });
  assert.equal((await post(fx, "/verify", { identity: OBSERVER, id, observed: ANSWER })).status, 409, "no settlement before a result");
  const { body: { fence } } = await post(fx, "/claim", { identity: WORKER, id, run_id: "r1" });
  await post(fx, "/result", { identity: WORKER, id, run_id: "r1", fence, answer: ANSWER });
  assert.equal((await post(fx, "/verify", { identity: WORKER, id, observed: ANSWER })).status, 403);
  const bad = await post(fx, "/verify", { identity: OBSERVER, id, observed: { ...ANSWER, sha256: "c".repeat(64) } });
  assert.equal(bad.body.state, "VERIFY_FAILED");
  assert.equal((await post(fx, "/verify", { identity: OBSERVER, id, observed: ANSWER })).status, 409, "a failed settlement is terminal");
});

test("N7: restart and replay never produce a second logical execution", async () => {
  const clock = { t: 1_800_000_000_000 };
  const st = storage();
  const calls = [];
  const dispatch = async (ev, p) => (calls.push([ev, p.request_id]), { ok: true });
  const fx1 = mk(st, { clock, dispatch });
  const { body: { id } } = await post(fx1, "/ask", { sender: SENDER, question: Q });
  const { body: { fence } } = await post(fx1, "/claim", { identity: WORKER, id, run_id: "r1" });
  const fx2 = mk(st, { clock, dispatch }); // restart
  assert.equal((await post(fx2, "/claim", { identity: WORKER, id, run_id: "r2" })).status, 409, "a live lease survives restart");
  assert.equal((await post(fx2, "/result", { identity: WORKER, id, run_id: "r1", fence, answer: ANSWER })).status, 200);
  assert.equal((await post(fx2, "/result", { identity: WORKER, id, run_id: "r1", fence, answer: ANSWER })).status, 409, "replayed result is a duplicate");
  assert.equal((await post(fx2, "/verify", { identity: OBSERVER, id, observed: ANSWER })).body.state, "VERIFIED");
  assert.equal((await post(fx2, "/verify", { identity: OBSERVER, id, observed: ANSWER })).status, 409, "replayed settlement is refused");
  const rec = await st.s.get(`req:${id}`);
  assert.equal(rec.receipts.filter((r) => r.stage === "RESULT_RECORDED").length, 1);
  assert.equal(rec.receipts.filter((r) => r.stage === "INDEPENDENT_EFFECT_VERIFIED").length, 1);
  assert.equal(calls.filter(([ev]) => ev === "fleet-exchange-ask").length, 1);
});
