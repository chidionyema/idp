// Falsifiers for the trace spine (#8415): replay is deterministic, the view can be cut on either
// time axis, the ETA is a conditional residual and calibrated, an overrun raises an exception, the
// ultimate invariant counts every unevaluated consequential event, latency is measured per hop
// (never filled), and completeness traces deploys back through the graph.
import test from "node:test";
import assert from "node:assert/strict";
import {
  traceEventProblem,
  stampEvent,
  foldTrace,
  lineage,
  buildGraph,
  traceForward,
  traceBackward,
  stageModel,
  rootsOf,
  eta,
  calibration,
  summarise,
  quantile,
  EVAL_GRACE_MS,
} from "../src/trace-spine.mjs";

const T0 = Date.UTC(2026, 11, 1);
const MIN = 60_000;

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

/** A stored event, as the DO would keep it. */
function ev(id, entity, kind, occurred, extra = {}, committedLag = 2_000) {
  const raw = { id, source: extra.source ?? "test", kind, entity, t: { occurred, observed: occurred + 500 }, ...extra };
  delete raw.source;
  raw.source = extra.source ?? "test";
  return stampEvent(raw, occurred + 1_000, occurred + committedLag, 1);
}

/** n closed PRs: opened -> gated after g, merged after m; each part of issue:100. */
function history(n, seed = 7) {
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    const open = T0 + i * 10 * MIN;
    const g = (5 + r() * 40) * MIN;
    const m = (1 + r() * 60) * MIN;
    out.push(ev(`pr${i}:o`, `pr:${i}`, "pr.opened", open, { stage: "claimed", links: [{ rel: "part_of", to: "issue:100" }] }));
    out.push(ev(`pr${i}:g`, `pr:${i}`, "pr.gated", open + g, { stage: "gated" }));
    out.push(ev(`pr${i}:m`, `pr:${i}`, "pr.merged", open + g + m, { stage: "merged" }));
  }
  return out;
}

test("admission refuses malformed and unevidenced events, accepts a well-formed one", () => {
  const good = { id: "a:1", source: "src", kind: "pr.opened", entity: "pr:1", t: { occurred: T0, observed: T0 } };
  assert.equal(traceEventProblem(good), null);
  assert.match(traceEventProblem({ ...good, t: { occurred: T0, observed: T0 - 1 } }), /observed before/);
  assert.match(traceEventProblem({ ...good, stage: "shipped" }), /not on the ladder/);
  assert.match(traceEventProblem({ ...good, links: [{ rel: "causes", to: "x:1" }] }), /rel unknown/);
  assert.match(traceEventProblem({ ...good, consequential: true }), /evidence/);
  assert.match(traceEventProblem({ ...good, t: { observed: T0 } }), /occurred/);
  assert.equal(traceEventProblem({ ...good, consequential: true, evidence: "run 1 failed" }), null);
});

test("stamping keeps the client's times and the server's own, never a client 'committed' or 'projected'", () => {
  const s = stampEvent({ id: "a:1", source: "s", kind: "k.k", entity: "e:1", t: { occurred: 1, observed: 2, committed: 999, projected: 999 } }, 10, 11, 4);
  assert.deepEqual(s.t, { occurred: 1, observed: 2, ingested: 10, committed: 11 });
  assert.equal(s.batch, 4);
});

test("replay is deterministic: any order of the same log gives the identical view", () => {
  const log = history(40);
  const now = T0 + 40 * 10 * MIN + 3 * 60 * MIN;
  const a = JSON.stringify(foldTrace(log, now));
  const r = rng(99);
  for (let k = 0; k < 20; k++) {
    const shuffled = log.slice().sort(() => r() - 0.5);
    assert.equal(JSON.stringify(foldTrace(shuffled, now)), a);
  }
});

test("bitemporal: as-of transaction time equals the fold of what was known then", () => {
  const log = history(30);
  const cut = T0 + 15 * 10 * MIN;
  const known = log.filter((e) => e.t.committed <= cut);
  const now = T0 + 400 * MIN;
  assert.deepEqual(
    JSON.stringify({ ...foldTrace(log, now, { asOfTx: cut }), as_of: null }),
    JSON.stringify({ ...foldTrace(known, now), as_of: null }),
  );
  assert.ok(foldTrace(log, now, { asOfTx: cut }).events < foldTrace(log, now).events);
});

test("ETA is the conditional residual time, p50 <= p90, and BLIND past all history", () => {
  const model = { target: "merged", toTarget: { gated: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100] } };
  assert.deepEqual(eta(model, "gated", 0), { status: "ESTIMATED", n: 10, p50_ms: 50, p90_ms: 90 });
  // after 55 ms only 60..100 remain; residuals 5..45, nearest rank
  assert.deepEqual(eta(model, "gated", 55), { status: "ESTIMATED", n: 5, p50_ms: 25, p90_ms: 45 });
  assert.equal(eta(model, "gated", 100).status, "BLIND");
  assert.equal(eta(model, "claimed", 0).status, "BLIND");
});

test("calibration: on exchangeable history the forecast contains ~50% and ~90% of outcomes", () => {
  const g = buildGraph(history(300, 11));
  const k = calibration(stageModel(rootsOf(g), "merged"));
  assert.equal(k.status, "DIRECT");
  assert.ok(Math.abs(k.inside_p50 - 0.5) < 0.07, `inside_p50 ${k.inside_p50}`);
  assert.ok(Math.abs(k.inside_p90 - 0.9) < 0.05, `inside_p90 ${k.inside_p90}`);
});

test("an overrun past the stage's p90 raises an exception; inside p90 it does not", () => {
  const log = history(50);
  const open = T0 + 1000 * MIN;
  const p90 = quantile(stageModel(rootsOf(buildGraph(log)), "merged").toNext.claimed, 0.9);
  const withOpen = log.concat([ev("x:o", "pr:999", "pr.opened", open, { stage: "claimed" })]);
  const quiet = foldTrace(withOpen, open + p90 - MIN);
  assert.equal(quiet.exceptions.find((e) => e.entity === "pr:999"), undefined);
  const loud = foldTrace(withOpen, open + p90 + MIN);
  const exc = loud.exceptions.find((e) => e.entity === "pr:999");
  assert.ok(exc, "overrun not raised");
  assert.equal(exc.stage, "claimed");
  assert.equal(exc.p90_ms, p90);
});

test("the ultimate invariant: an unevaluated consequential event is counted, an evaluated one is not", () => {
  const fail = ev("run:1:failed", "run:1", "run.failed", T0, { consequential: true, evidence: "run 1 failed" });
  const before = foldTrace([fail], T0 + EVAL_GRACE_MS);
  assert.equal(before.invariant.count, 0, "inside the grace period");
  const after = foldTrace([fail], T0 + 10 * MIN);
  assert.equal(after.invariant.count, 1);
  assert.equal(after.invariant.oldest_age_ms, 10 * MIN - 2_000);
  const evaluated = foldTrace([fail, ev("e:1", "obl:1", "obligation.derived", T0 + MIN, { links: [{ rel: "evaluates", to: "run:1:failed" }] })], T0 + 10 * MIN);
  assert.equal(evaluated.invariant.count, 0);
});

test("latency is measured per hop from both ends; a missing end is excluded, never zero", () => {
  const a = stampEvent({ id: "a:1", source: "s", kind: "k.k", entity: "e:1", t: { occurred: 1000, observed: 1010 } }, 1030, 1070, 1);
  const b = stampEvent({ id: "a:2", source: "s", kind: "k.k", entity: "e:2", t: { occurred: 2000, observed: 2100 } }, 2110, 2120, 2);
  const g = buildGraph([a, b]);
  const v = foldTrace([a, b], 5000, { projections: { 1: 1100 } });
  const s = v.latency.s;
  assert.deepEqual(s["occurred->observed"], { n: 2, p50: 10, p95: 100, p99: 100, max: 100 });
  assert.deepEqual(s["committed->projected"], { n: 1, p50: 30, p95: 30, p99: 30, max: 30 });
  assert.deepEqual(summarise([NaN]), { n: 0, status: "BLIND" });
  assert.ok(g.events.length === 2);
});

test("completeness traces deploys back through commit and PR to the obligation; orphans are named", () => {
  const log = [
    ev("o", "pr:1", "pr.opened", T0, { stage: "claimed", links: [{ rel: "part_of", to: "issue:8415" }] }),
    ev("m", "pr:1", "pr.merged", T0 + MIN, { stage: "merged" }),
    ev("c", "commit:abc", "commit.landed", T0 + MIN, { links: [{ rel: "part_of", to: "pr:1" }] }),
    ev("d", "run:5", "run.deployed", T0 + 5 * MIN, { stage: "deployed", links: [{ rel: "derived_from", to: "commit:abc" }] }),
    ev("d2", "run:6", "run.deployed", T0 + 6 * MIN, { stage: "deployed", links: [{ rel: "derived_from", to: "commit:zzz" }] }),
  ];
  const v = foldTrace(log, T0 + 10 * MIN);
  assert.equal(v.completeness.deployed, 2);
  assert.equal(v.completeness.to_obligation, 0.5);
  assert.equal(v.completeness.to_instruction, 0);
  assert.deepEqual(v.completeness.orphans, ["run:6"]);
  const g = buildGraph(log);
  assert.ok(traceForward(g, "issue:8415").has("run:5"));
  assert.ok(traceBackward(g, "run:5").has("issue:8415"));
  const pr = v.work.find((w) => w.entity === "pr:1");
  assert.equal(pr.stage, "deployed");
  assert.equal(pr.done, true);
  const l = lineage(log, "pr:1", T0 + 10 * MIN);
  assert.deepEqual(l.steps.map((s) => s.id), ["o", "c", "m", "d"]);
});

test("a superseding event retires the one it supersedes", () => {
  const a = ev("a", "pr:1", "pr.opened", T0, { stage: "claimed" });
  const b = ev("b", "pr:1", "pr.opened", T0 + 1, { stage: "claimed", links: [{ rel: "supersedes", to: "a" }] });
  assert.deepEqual(buildGraph([a, b]).events.map((e) => e.id), ["b"]);
});

test("closed-short work is done but not delivered, and is not a duration sample", () => {
  const log = [
    ev("o", "pr:1", "pr.opened", T0, { stage: "claimed" }),
    ev("x", "pr:1", "pr.closed", T0 + MIN),
  ];
  const v = foldTrace(log, T0 + 5 * MIN);
  assert.equal(v.delivered, 0);
  assert.equal(v.closed_short, 1);
  assert.equal(v.in_flight, 0);
  assert.deepEqual(v.model, {});
});

test("Conscience typing: hypotheses never move work, evaluations name their target, retractions their claim", () => {
  const base = { id: "c:1", source: "src", kind: "k.k", entity: "e:1", t: { occurred: T0, observed: T0 } };
  assert.match(traceEventProblem({ ...base, claim: "hypothesis", stage: "merged" }), /cannot move work/);
  assert.match(traceEventProblem({ ...base, claim: "evaluation" }), /names what it evaluates/);
  assert.match(traceEventProblem({ ...base, claim: "retraction" }), /names what it supersedes/);
  assert.match(traceEventProblem({ ...base, claim: "belief" }), /not one of/);
  assert.equal(traceEventProblem({ ...base, claim: "hypothesis" }), null);
});

test("contradictions: two sources disagreeing on when the same thing happened are kept and shown", () => {
  const a = ev("a", "pr:1", "pr.merged", T0, { stage: "merged", source: "github-live" });
  const b = ev("b", "pr:1", "pr.merged", T0 + 10 * MIN, { stage: "merged", source: "aei" });
  const c = ev("c", "pr:2", "pr.merged", T0, { stage: "merged", source: "github-live" });
  const d = ev("d", "pr:2", "pr.merged", T0 + 1000, { stage: "merged", source: "aei" });
  const v = foldTrace([a, b, c, d], T0 + 20 * MIN);
  assert.deepEqual(v.contradictions.map((x) => x.entity), ["pr:1"]);
});

test("independent latency is summarised from the second home's own measurements", () => {
  const m = (i, visible) => stampEvent({ id: `w:${i}`, source: "estate-live-state-release", kind: "watchdog.latency", entity: "watchdog:gha", t: { occurred: T0 + i, observed: T0 + i }, value: { ack_ms: 40, push_ms: null, visible_ms: visible } }, T0 + i, T0 + i, 1);
  const v = foldTrace([m(1, 100), m(2, 300), m(3, 200)], T0 + MIN);
  assert.deepEqual(v.independent_latency.visible_ms, { n: 3, p50: 200, p95: 300, p99: 300, max: 300 });
  assert.deepEqual(v.independent_latency.push_ms, { n: 0, status: "BLIND" });
});
