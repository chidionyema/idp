// Falsifiers for the Generaliser's closed loop (#8415), including the negative cases the review of
// the first head named (08:19): truncated or malformed DoF census, revocation, a dispatch accepted
// but never executed, an unrelated merge, and one principal spoofing another role.
import test from "node:test";
import assert from "node:assert/strict";
import {
  tick,
  discover,
  dofDecision,
  attribute,
  interventions,
  recordExecution,
  recordVerification,
  pendingVerification,
  judge,
  selfTest,
  dofAllows,
  CALLER,
  DISPATCH_TOOL,
  PRODUCER,
  EXECUTOR,
  VERIFIER,
  DOF_AUTHORITY,
  DOF_KEY,
  DOF_FRESH_MS,
  MIN_DWELL_MS,
  UNEXECUTED_AFTER_MS,
  CLASS_G1,
  prDigest,
} from "../src/generaliser.mjs";
import { solomonDecide, SOLOMON_RULES } from "../src/solomon.mjs";
import { OBL_PREFIX, revokeProvider } from "../src/delivery-artery.mjs";
import { prEvents, runEvents, issueRefs, greenAt, replayStep, nextCursor, olderStep, BACKFILL_DAYS } from "../src/trace-github.mjs";
import { traceEventProblem } from "../src/trace-spine.mjs";

const NOW = Date.UTC(2026, 11, 5, 8, 0);
const MIN = 60_000;
const iso = (t) => new Date(t).toISOString();
const HEAD = "b".repeat(40);
const FULL = { level: "L0", lease: "full", open_incidents: [] };

function memoryStorage() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))); },
    async transaction(fn) {
      const snap = new Map(m);
      try {
        return await fn(storage);
      } catch (e) {
        m.clear();
        for (const [k, v] of snap) m.set(k, v);
        throw e;
      }
    },
  };
  return storage;
}

async function withLease(storage, lease = FULL, at = NOW, identity = DOF_AUTHORITY) {
  await storage.put(DOF_KEY, { identity, received_at_ms: at, lease });
  return storage;
}

function pr(n, { head = HEAD, greenAgoMs = 60 * MIN, state = "SUCCESS", draft = false } = {}) {
  return {
    number: n,
    title: "feat: thing (#8415)",
    body: "Claim: #8925\n",
    isDraft: draft,
    createdAt: iso(NOW - 5 * 60 * MIN),
    headRefOid: head,
    commits: { nodes: [{ commit: { statusCheckRollup: { state, contexts: { nodes: [
      { __typename: "CheckRun", name: "fast-gate", conclusion: "SUCCESS", completedAt: iso(NOW - greenAgoMs - 5 * MIN) },
      { __typename: "CheckRun", name: "claim-gate", conclusion: "SUCCESS", completedAt: iso(NOW - greenAgoMs) },
    ] } } } }] },
  };
}

function fakeGithub({ runs = [], perms = { actions: "write" }, dispatch = 204, bot = "estate-agents[bot]" } = {}) {
  const calls = { dispatch: 0 };
  return {
    calls,
    workflowRuns: async () => (runs === null ? { ok: false, error: "HTTP 502" } : { ok: true, data: { workflow_runs: runs } }),
    tokenPermissions: async () => (perms === null ? { ok: false, error: "token mint HTTP 401" } : { ok: true, data: perms }),
    dispatchWorkflow: async () => {
      calls.dispatch += 1;
      return dispatch === 204 ? { ok: true, status: 204 } : { ok: false, error: `POST /dispatches HTTP ${dispatch}` };
    },
    botLogin: async () => ({ ok: true, data: bot }),
  };
}

const execClaims = (runId, { event = "workflow_dispatch", actor = "estate-agents[bot]" } = {}) => ({ run_id: String(runId), run_attempt: "1", event_name: event, actor });
const run = (id, { start = NOW + MIN, end = NOW + 4 * MIN, event = "workflow_dispatch", status = "completed" } = {}) => ({ id, path: ".github/workflows/merge-when-green.yml", event, status, conclusion: "success", created_at: iso(start), run_started_at: iso(start), updated_at: iso(end) });

// ------------------------------------------------------------------------------------ authority

test("Solomon: the Generaliser may wake only merge-when-green; the watchdog only the release workflow", () => {
  const mwg = "chidionyema/idp/.github/workflows/merge-when-green.yml";
  const rel = "chidionyema/idp/.github/workflows/estate-live-state-release.yml";
  assert.equal(solomonDecide(CALLER, DISPATCH_TOOL, mwg).allow, true);
  assert.equal(solomonDecide(CALLER, DISPATCH_TOOL, rel).allow, false);
  assert.equal(solomonDecide({ kind: "edge", principal: "edge:watchdog" }, DISPATCH_TOOL, rel).allow, true);
  assert.equal(solomonDecide({ kind: "edge", principal: "edge:watchdog" }, DISPATCH_TOOL, mwg).allow, false);
  assert.equal(solomonDecide(CALLER, { name: "github.actions.cancel", tier: 1 }, "chidionyema/idp/actions/runs").allow, false);
  assert.equal(solomonDecide(CALLER, { name: "github.workflow.dispatch", tier: 2 }, mwg).allow, false);
  assert.equal(solomonDecide(CALLER, DISPATCH_TOOL, mwg, SOLOMON_RULES.filter((r) => r.id !== "S5-generaliser")).allow, false, "default deny without the rule");
});

test("DoF fails closed on a missing, foreign, stale, malformed, truncated or inconsistent lease", () => {
  assert.equal(dofDecision({ identity: DOF_AUTHORITY, received_at_ms: NOW, lease: FULL }, NOW).mode, "full");
  const bad = [
    null,
    { identity: EXECUTOR, received_at_ms: NOW, lease: FULL },
    { identity: DOF_AUTHORITY, received_at_ms: NOW - DOF_FRESH_MS - 1, lease: FULL },
    { identity: DOF_AUTHORITY, received_at_ms: NOW, lease: {} },
    { identity: DOF_AUTHORITY, received_at_ms: NOW, lease: { ok: true, data: {} } },
    { identity: DOF_AUTHORITY, received_at_ms: NOW, lease: { level: "L0", lease: "full" } },
    { identity: DOF_AUTHORITY, received_at_ms: NOW, lease: { level: "L0", lease: "full", open_incidents: [{ id: "router" }] } },
    { identity: DOF_AUTHORITY, received_at_ms: NOW, lease: { level: "L2", lease: "repair-only: Genesis-Resolves: x", open_incidents: [] } },
    { identity: DOF_AUTHORITY, received_at_ms: NOW, lease: { mode: "suspended" } },
    { identity: DOF_AUTHORITY, received_at_ms: NOW + 1, lease: FULL },
  ];
  for (const rec of bad) assert.equal(dofDecision(rec, NOW).mode, "unknown", JSON.stringify(rec));
  assert.deepEqual(dofDecision({ identity: DOF_AUTHORITY, received_at_ms: NOW, lease: { level: "L2", lease: "repair-only: Genesis-Resolves: router", open_incidents: [{ id: "router" }] } }, NOW).incidents, ["router"]);
});

test("a revoked identity stays revoked: the loop stops and never readmits it", async () => {
  const storage = await withLease(memoryStorage());
  await tick({ storage, gh: fakeGithub(), prs: [], nowMs: NOW });
  await revokeProvider(storage, EXECUTOR, { reason: "compromised key" }, NOW);
  const gh = fakeGithub();
  const t = await tick({ storage, gh, prs: [pr(1)], nowMs: NOW + MIN });
  assert.equal(gh.calls.dispatch, 0);
  assert.equal(t.report.derived, 0);
  assert.match(t.report.refusals[0].reason, /REVOKED.*revocation stands/);
  assert.equal((await storage.get(`dlv:prov:${EXECUTOR}`)).status, "REVOKED");
});

// ------------------------------------------------------------------------------------ causality and leverage

test("attribution never asserts a cause: one survivor leads, several contribute, the space stays open", () => {
  const c = { pr: 1, head_sha: HEAD, green_at_ms: NOW - 60 * MIN, draft: false };
  const none = attribute(c, [], NOW);
  assert.deepEqual([none.leading, none.cause, none.status], ["H1", null, "leading"]);
  assert.equal(none.space.exhaustive, false);
  const queued = attribute(c, [{ id: 9, status: "queued", created_at: iso(NOW - 30 * MIN) }], NOW);
  assert.equal(queued.leading, "H3");
  const draftDone = attribute({ ...c, draft: true }, [{ id: 8, status: "completed", conclusion: "success", created_at: iso(NOW - 30 * MIN) }], NOW);
  assert.equal(draftDone.leading, null);
  assert.deepEqual(draftDone.contributing.sort(), ["H2", "H4"], "interacting causes are held together");
  assert.equal(draftDone.status, "contributing");
  const blind = attribute(c, null, NOW);
  assert.deepEqual([blind.status, blind.leading, blind.cause], ["untested", null, null]);
});

test("DoF unknown denies only protected operations: diagnosis and recovery continue", () => {
  const unknown = { mode: "unknown", reason: "no lease" };
  assert.equal(dofAllows("I1-wake-merge-when-green", unknown).allow, false);
  for (const op of ["second-home-wake", "self-test", "verification", "attribution", "I3-diagnose-merge-refusal"]) assert.equal(dofAllows(op, unknown).allow, true, op);
  assert.equal(dofAllows("an-unlisted-op", unknown).allow, false, "an unclassified operation is treated as protected");
  assert.equal(dofAllows("I1-wake-merge-when-green", { mode: "full" }).allow, true);
});

test("a cause is asserted only after the predicted intervention's outcome is verified by another identity", async () => {
  const storage = await withLease(memoryStorage());
  await tick({ storage, gh: fakeGithub(), prs: [pr(31)], nowMs: NOW });
  await recordExecution(storage, { identity: EXECUTOR, claims: execClaims(310), body: { landed: [31] } }, NOW + MIN);
  const [p] = await pendingVerification(storage);
  const j = await judge(p, { merged: true, merged_at: iso(NOW + 2 * MIN), merge_commit_sha: "e".repeat(40), head: { sha: HEAD } }, run(310), { ancestry: true });
  const v = await recordVerification(storage, { identity: VERIFIER, body: { obligation_id: p.obligation_id, ...j } }, NOW + 3 * MIN);
  const c = v.body.events.find((e) => e.kind === "cause.confirmed");
  assert.deepEqual(c.value.investigation.cause, ["H1"]);
  assert.match(c.value.investigation.confirmed_by, /intervention/);
});

test("git ancestry is a second mechanism: unchecked or absent from main is never verified", async () => {
  const p = { obligation_id: "o", class: CLASS_G1, pr: 5, head_sha: HEAD, run_id: "77" };
  const pull = { merged: true, merged_at: iso(NOW + 2 * MIN), merge_commit_sha: "a".repeat(40), head: { sha: HEAD } };
  assert.equal((await judge(p, pull, run(77))).verdict, "unverified");
  assert.equal((await judge(p, pull, run(77), { ancestry: false })).verdict, "unverified");
  assert.equal((await judge(p, pull, run(77), { ancestry: true })).verdict, "verified");
});

test("leverage: wake only when it resolves a survivor, never when runners are saturated, never against DoF", () => {
  const full = { mode: "full" };
  assert.equal(interventions({ survivors: ["H1"] }, full).chosen, "I1-wake-merge-when-green");
  const sat = interventions({ survivors: ["H3"] }, full);
  assert.equal(sat.chosen, "I0-hold");
  assert.equal(sat.options.find((o) => o.id === "I2-free-runner-capacity").admissible, false, "no rule admits runner capacity");
  assert.equal(interventions({ survivors: ["H1", "H3"] }, full).chosen, "I0-hold", "waking is harmful while H3 survives");
  assert.equal(interventions({ survivors: ["H2"] }, full).chosen, "I0-hold");
  const red = interventions({ survivors: ["H1"] }, { mode: "repair-only", incidents: ["router"] });
  assert.equal(red.chosen, "I0-hold");
  assert.match(red.options[1].why, /repair-only/);
  assert.match(interventions({ survivors: ["H1"] }, { mode: "unknown", reason: "x" }).options[1].why, /fail closed/);
});

test("discovery: green longer than max(20m, measured p95), never a red or freshly green head", () => {
  const prs = [pr(1, { greenAgoMs: 30 * MIN }), pr(2, { greenAgoMs: 10 * MIN }), pr(3, { state: "FAILURE" }), pr(4, { greenAgoMs: 90 * MIN })];
  assert.deepEqual(discover(prs, NOW).map((c) => c.pr), [4, 1]);
  assert.deepEqual(discover(prs, NOW, { p90Ms: 60 * MIN }).map((c) => c.pr), [4]);
  assert.equal(discover(prs, NOW, { p90Ms: 1 }).at(-1).threshold_ms, MIN_DWELL_MS);
});

// ------------------------------------------------------------------------------------ the loop

test("the closed loop: request is not execution; the executor's receipt binds; the second home verifies", async () => {
  const storage = await withLease(memoryStorage());
  const gh = fakeGithub();
  const t1 = await tick({ storage, gh, prs: [pr(9364)], nowMs: NOW });
  assert.equal(t1.report.routed, 1);
  assert.equal(t1.report.dispatched, "requested");
  for (const e of t1.events) assert.equal(traceEventProblem(e), null, e.id);
  assert.ok(t1.events.some((e) => e.kind === "obligation.dispatch_requested"));
  assert.equal((await pendingVerification(storage)).length, 0, "a 204 is never recorded as applied");
  const obl = [...(await storage.list({ prefix: OBL_PREFIX })).values()][0];
  assert.equal(obl.stage, "durably_received", "derived and requested, not applied");

  const t2 = await tick({ storage, gh, prs: [pr(9364)], nowMs: NOW + MIN });
  assert.equal(gh.calls.dispatch, 1, "no second wake while the request is open");
  assert.equal(t2.report.pending_receipts, 1);

  const x = await recordExecution(storage, { identity: EXECUTOR, claims: execClaims(555), body: { landed: [9364], outcome: "success" } }, NOW + 2 * MIN);
  assert.deepEqual(x.body.bound, [obl.obligation_id]);
  const applied = await storage.get(`${OBL_PREFIX}${obl.obligation_id}`);
  assert.equal(applied.stage, "applied");
  assert.equal(applied.consumer_id, EXECUTOR);
  assert.equal(applied.effect_receipt.run_id, "555");
  assert.equal(applied.effect_receipt.caused_by_wake, true);

  const [p] = await pendingVerification(storage);
  const j = await judge(p, { merged: true, merged_at: iso(NOW + 3 * MIN), merge_commit_sha: "9".repeat(40), head: { sha: HEAD } }, run(555), { ancestry: true });
  assert.equal(j.verdict, "verified");
  const v = await recordVerification(storage, { identity: VERIFIER, body: { obligation_id: p.obligation_id, ...j } }, NOW + 5 * MIN);
  assert.equal(v.status, 200);
  const done = await storage.get(`${OBL_PREFIX}${obl.obligation_id}`);
  assert.equal(done.stage, "independently_verified");
  assert.deepEqual([done.producer_id, done.consumer_id, done.verifier_id], [PRODUCER, EXECUTOR, VERIFIER]);
  assert.equal(v.body.events[0].stage, "yielded");
});

test("a dispatch accepted but never executed is never applied, and is raised after 15 minutes", async () => {
  const storage = await withLease(memoryStorage());
  const gh = fakeGithub();
  await tick({ storage, gh, prs: [pr(7)], nowMs: NOW });
  const t = await tick({ storage, gh, prs: [], nowMs: NOW + UNEXECUTED_AFTER_MS + MIN });
  const raised = t.events.find((e) => e.kind === "obligation.dispatch_unexecuted");
  assert.ok(raised);
  assert.equal(raised.consequential, true);
  assert.equal((await pendingVerification(storage)).length, 0);
  // a receipt that does not list the PR binds nothing
  const storage2 = await withLease(memoryStorage());
  await tick({ storage: storage2, gh: fakeGithub(), prs: [pr(8)], nowMs: NOW });
  const x = await recordExecution(storage2, { identity: EXECUTOR, claims: execClaims(9), body: { landed: [], outcome: "success" } }, NOW + MIN);
  assert.deepEqual(x.body.bound, []);
  assert.ok(x.body.events.some((e) => e.kind === "obligation.progressed"));
});

test("an unrelated merge is external convergence, never yield", async () => {
  const p = { obligation_id: "obl-x", class: CLASS_G1, pr: 5, head_sha: HEAD, run_id: "77" };
  const outside = await judge(p, { merged: true, merged_at: iso(NOW + 60 * MIN), head: { sha: HEAD } }, run(77), { ancestry: true });
  assert.equal(outside.verdict, "external");
  const otherHead = await judge(p, { merged: true, merged_at: iso(NOW + 2 * MIN), head: { sha: "f".repeat(40) } }, run(77));
  assert.equal(otherHead.verdict, "external");
  const wrongRun = await judge(p, { merged: true, merged_at: iso(NOW + 2 * MIN), head: { sha: HEAD } }, { ...run(78) });
  assert.equal(wrongRun.verdict, "unverified");
  const notMwg = await judge(p, { merged: true, merged_at: iso(NOW + 2 * MIN), head: { sha: HEAD } }, { ...run(77), path: ".github/workflows/ci.yml" });
  assert.equal(notMwg.verdict, "unverified");

  const storage = await withLease(memoryStorage());
  await tick({ storage, gh: fakeGithub(), prs: [pr(5)], nowMs: NOW });
  await recordExecution(storage, { identity: EXECUTOR, claims: execClaims(77), body: { landed: [5] } }, NOW + MIN);
  const [pend] = await pendingVerification(storage);
  const v = await recordVerification(storage, { identity: VERIFIER, body: { obligation_id: pend.obligation_id, ...outside } }, NOW + 61 * MIN);
  assert.equal(v.body.events[0].kind, "obligation.superseded");
  assert.notEqual((await storage.get(`${OBL_PREFIX}${pend.obligation_id}`)).stage, "independently_verified");
  // a forged digest is refused by the artery
  const storage2 = await withLease(memoryStorage());
  await tick({ storage: storage2, gh: fakeGithub(), prs: [pr(6)], nowMs: NOW });
  await recordExecution(storage2, { identity: EXECUTOR, claims: execClaims(80), body: { landed: [6] } }, NOW + MIN);
  const [p2] = await pendingVerification(storage2);
  const forged = await recordVerification(storage2, { identity: VERIFIER, body: { obligation_id: p2.obligation_id, verdict: "verified", verified_artifact_sha256: await prDigest(6, HEAD, "81") } }, NOW + 2 * MIN);
  assert.equal(forged.status, 422);
});

test("no principal can play another role", async () => {
  const storage = await withLease(memoryStorage());
  await tick({ storage, gh: fakeGithub(), prs: [pr(4)], nowMs: NOW });
  for (const identity of [VERIFIER, PRODUCER, "gha:chidionyema/idp/.github/workflows/ci.yml", "founder:passkey"]) {
    const x = await recordExecution(storage, { identity, claims: execClaims(1), body: { landed: [4] } }, NOW + MIN);
    assert.equal(x.status, 403, identity);
  }
  await recordExecution(storage, { identity: EXECUTOR, claims: execClaims(2), body: { landed: [4] } }, NOW + MIN);
  const [p] = await pendingVerification(storage);
  for (const identity of [EXECUTOR, PRODUCER, "gha:chidionyema/idp/.github/workflows/ci.yml"]) {
    const v = await recordVerification(storage, { identity, body: { obligation_id: p.obligation_id, verdict: "verified" } }, NOW + 2 * MIN);
    assert.equal(v.status, 403, identity);
  }
  const bad = await recordExecution(storage, { identity: EXECUTOR, claims: { run_id: "" }, body: {} }, NOW);
  assert.equal(bad.status, 422);
});

test("the dispatch is made only when the installation actually granted actions:write", async () => {
  for (const [perms, re] of [[{ actions: "read" }, /lacks actions:write/], [null, /401/]]) {
    const storage = await withLease(memoryStorage());
    const gh = fakeGithub({ perms });
    const t = await tick({ storage, gh, prs: [pr(2)], nowMs: NOW });
    assert.equal(gh.calls.dispatch, 0);
    assert.match(t.report.dispatched, re);
    const f = t.events.find((e) => e.kind === "obligation.dispatch_refused");
    assert.equal(f.consequential, true);
  }
});

test("held, not woken: saturated runners, an unread run record, or DoF red", async () => {
  const cases = [
    [fakeGithub({ runs: [{ id: 3, status: "queued", created_at: iso(NOW - 30 * MIN) }] }), FULL, /saturated/],
    [fakeGithub({ runs: null }), FULL, /untested/],
    [fakeGithub(), { level: "L2", lease: "repair-only: Genesis-Resolves: router", open_incidents: [{ id: "router" }] }, /repair-only/],
  ];
  for (const [gh, lease, re] of cases) {
    const storage = await withLease(memoryStorage(), lease);
    const t = await tick({ storage, gh, prs: [pr(3)], nowMs: NOW });
    assert.equal(gh.calls.dispatch, 0);
    assert.equal(t.report.held, 1);
    assert.match(t.report.refusals.map((r) => r.reason).join(" "), re);
    const analysis = t.events.find((e) => e.kind === "obligation.derived");
    assert.equal(analysis.claim, "evaluation");
    assert.ok(analysis.value.interventions.options.length === 4, "every way is recorded");
  }
});

test("the canary wakes merge-when-green when nothing real did, and only our own dispatched run binds it", async () => {
  const storage = await withLease(memoryStorage());
  const gh = fakeGithub();
  const t = await tick({ storage, gh, prs: [], nowMs: NOW });
  assert.equal(gh.calls.dispatch, 1);
  assert.ok(t.events.some((e) => e.value?.class === "loop-canary"));
  const foreign = await recordExecution(storage, { identity: EXECUTOR, claims: execClaims(10, { event: "workflow_run" }), body: {} }, NOW + MIN);
  assert.deepEqual(foreign.body.bound, []);
  const ours = await recordExecution(storage, { identity: EXECUTOR, claims: execClaims(11), body: {} }, NOW + MIN);
  assert.equal(ours.body.bound.length, 1);
  const [p] = await pendingVerification(storage);
  const j = await judge(p, null, run(11));
  assert.equal(j.verdict, "verified");
});

test("the self-test exercises every step of the real loop code", async () => {
  const steps = await selfTest(NOW);
  assert.deepEqual(steps.filter(([, ok]) => !ok), []);
  assert.equal(steps.length, 6);
});

// ------------------------------------------------------------------------------------ the GitHub writer

test("PR mapping: refs from title and Claim line, gated at the last check, merge commit linked", () => {
  const p = { ...pr(10), mergedAt: iso(NOW), mergeCommit: { oid: "f".repeat(40) } };
  assert.deepEqual(issueRefs(p).sort(), [8415, 8925]);
  assert.equal(greenAt(p), NOW - 60 * MIN);
  const evs = prEvents(p, NOW + MIN);
  for (const e of evs) assert.equal(traceEventProblem(e), null, e.id);
  assert.deepEqual(evs.map((e) => e.kind), ["pr.opened", "pr.gated", "pr.merged", "commit.landed"]);
  assert.deepEqual(evs[3].links, [{ rel: "part_of", to: "pr:10" }]);
  assert.equal(prEvents({ ...pr(11), commits: { nodes: [] } }, NOW).length, 1, "no rollup, no gated claim");
});

test("run mapping: release success on main is a deploy; a failure is an observation here (the lifecycle owns it); other branches ignored", () => {
  const base = { id: 5, head_branch: "main", status: "completed", updated_at: iso(NOW), head_sha: "a".repeat(40), html_url: "https://x/5" };
  const [d] = runEvents({ ...base, name: "estate-live-state-release", conclusion: "success" }, NOW);
  assert.equal(d.stage, "deployed");
  const [f] = runEvents({ ...base, name: "ci", conclusion: "failure" }, NOW);
  assert.equal(f.consequential, undefined, "counted once, by the lifecycle's workflow.failed");
  assert.deepEqual(runEvents({ ...base, name: "ci", conclusion: "success" }, NOW), []);
  assert.deepEqual(runEvents({ ...base, head_branch: "lane/x", name: "release", conclusion: "success" }, NOW), []);
});

const ghPages = {
  mergedOn: async () => ({ ok: true, data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ ...pr(1), mergedAt: iso(NOW - 86_400_000), mergeCommit: { oid: "1".repeat(40) } }] } } }),
  runsOn: async () => ({ ok: true, data: { workflow_runs: [] } }),
  repoInfo: async () => ({ ok: true, data: { created_at: "2026-10-01T00:00:00Z" } }),
};

test("replay walks the window, then follows the present; a refused page is retried, never skipped", async () => {
  let c = nextCursor(null, NOW);
  let steps = 0;
  while (!c.done && steps < 200) {
    c = (await replayStep(ghPages, c, NOW)).cursor;
    steps += 1;
  }
  assert.equal(steps, 2 * (BACKFILL_DAYS + 1));
  const live = await replayStep(ghPages, c, NOW + 86_400_000);
  assert.equal(live.events[0].source, "github-live");
  const refused = await replayStep({ ...ghPages, mergedOn: async () => ({ ok: false, error: "HTTP 403" }) }, c, NOW);
  assert.deepEqual(refused.cursor, c);
});

test("history mining goes past the 30-day window down to the repository's first day, then stops", async () => {
  let o = null;
  let steps = 0;
  const days = new Set();
  do {
    const r = await olderStep(ghPages, o, NOW);
    assert.equal(r.error, undefined);
    o = r.older;
    days.add(o.day);
    steps += 1;
  } while (!o.done && steps < 400);
  assert.equal(o.done, true);
  assert.equal(o.day, "2026-10-01");
  assert.ok([...days].some((d) => d < new Date(NOW - BACKFILL_DAYS * 86_400_000).toISOString().slice(0, 10)));
  assert.equal((await olderStep(ghPages, o, NOW)).events.length, 0);
});
