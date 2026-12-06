// Falsifiers for the mandatory failure lifecycle, class G2 gate-run-failed (#8415, 08:22): every
// failed gate run gets a dependency trace, a causal trace, an owned investigation that never
// asserts a cause, and a durable corrective obligation; an unchanged retry is named.
import test from "node:test";
import assert from "node:assert/strict";
import { tickFailures, tickSilence, lifecycle, failedStep, trailers, CLASS_G2, historicalFailureBacklog } from "../src/failure-lifecycle.mjs";
import { OBL_PREFIX } from "../src/delivery-artery.mjs";
import { traceEventProblem, stampEvent, foldTrace } from "../src/trace-spine.mjs";

const NOW = Date.UTC(2026, 11, 5, 8, 30);
const iso = (t) => new Date(t).toISOString();

function memoryStorage() {
  const m = new Map();
  const s = {
    get: async (k) => m.get(k),
    put: async (k, v) => void m.set(k, structuredClone(v)),
    delete: async (k) => void m.delete(k),
    list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))),
    transaction: async (fn) => fn(s),
  };
  return s;
}

// Run 47498119256 as GitHub recorded it: promote failed after parity, fast-gate and rehearsal passed.
const RUN = { id: 47498119256, run_attempt: 1, path: ".github/workflows/submit-gate.yml", head_branch: "submit/8415-trace-spine", head_sha: "4d2a857".padEnd(40, "0"), status: "completed", conclusion: "failure", updated_at: iso(NOW - 15 * 60_000), html_url: "https://github.com/chidionyema/idp/actions/runs/47498119256" };
const JOBS = { jobs: [
  { id: 1, name: "parity", conclusion: "success", steps: [] },
  { id: 2, name: "fast-gate", conclusion: "success", steps: [] },
  { id: 3, name: "rehearse", conclusion: "success", steps: [] },
  { id: 145606202820, name: "promote", conclusion: "failure", steps: [{ name: "run the head's Proof-Command", conclusion: "failure", started_at: iso(NOW - 16 * 60_000), completed_at: iso(NOW - 15 * 60_000) }] },
] };
const COMMIT = { commit: { message: "docs(debug): DBG-100\n\nClaim: #8415\nAgent: voice-engine\nProof-Command: node scripts/trace-proof.mjs\n" } };

function gh({ runs = [RUN], jobs = JOBS, commit = COMMIT } = {}) {
  return {
    failedRuns: async () => ({ ok: true, data: { workflow_runs: runs } }),
    runJobs: async () => (jobs ? { ok: true, data: jobs } : { ok: false, error: "HTTP 404" }),
    commit: async () => (commit ? { ok: true, data: commit } : { ok: false, error: "HTTP 404" }),
  };
}

test("the causal trace locates the failed job and step from GitHub's job record", () => {
  assert.deepEqual(failedStep(JOBS.jobs).job, "promote");
  assert.equal(failedStep(JOBS.jobs).step, "run the head's Proof-Command");
  assert.equal(failedStep([{ conclusion: "success" }]), null);
  assert.deepEqual(trailers(COMMIT.commit.message), { claim: "#8415", agent: "voice-engine", "proof-command": "node scripts/trace-proof.mjs" });
});

test("run 47498119256 goes through D, C, R and O; nothing is orphaned and no cause is invented", async () => {
  const storage = memoryStorage();
  const t = await tickFailures({ storage, gh: gh(), nowMs: NOW, sinceMs: NOW - 86_400_000 });
  assert.deepEqual([t.report.failures, t.report.obligations, t.report.orphans], [1, 1, 0]);
  for (const e of t.events) assert.equal(traceEventProblem(e), null, e.id);
  const [failure, inv] = t.events;
  assert.equal(failure.kind, "workflow.failed");
  assert.deepEqual(failure.links, [{ rel: "derived_from", to: `commit:${RUN.head_sha}` }, { rel: "part_of", to: "issue:8415" }], "D: dependency trace");
  assert.equal(failure.value.failed.job, "promote", "C: causal trace");
  assert.equal(inv.claim, "evaluation");
  assert.equal(inv.value.investigation.cause, null, "R: never an unsupported root-cause certification");
  assert.equal(inv.value.investigation.status, "located");
  assert.equal(inv.value.owner, "voice-engine");
  const obls = [...(await storage.list({ prefix: OBL_PREFIX })).values()];
  assert.equal(obls.length, 1, "O: a durable corrective obligation");
  assert.equal(obls[0].payload.class, CLASS_G2);
  const v = foldTrace(t.events.map((e, i) => stampEvent(e, e.t.observed, e.t.observed, i + 1)), NOW + 5 * 60_000);
  assert.equal(v.invariant.count, 0, "the failure is evaluated, not orphaned");
  const again = await tickFailures({ storage, gh: gh(), nowMs: NOW + 60_000, sinceMs: NOW - 86_400_000 });
  assert.equal(again.events.length, 0, "seen once, carried once");
});

test("an unchanged retry of a known deterministic failure is named and raised", async () => {
  const storage = memoryStorage();
  await tickFailures({ storage, gh: gh(), nowMs: NOW, sinceMs: 0 });
  const t = await tickFailures({ storage, gh: gh({ runs: [{ ...RUN, run_attempt: 2 }] }), nowMs: NOW + 60_000, sinceMs: 0 });
  assert.equal(t.report.unchanged_retries, 1);
  const raised = t.events.find((e) => e.kind === "failure.unchanged_retry");
  assert.equal(raised.consequential, true);
  assert.equal([...(await storage.list({ prefix: OBL_PREFIX })).values()].length, 1, "same signature, same obligation");
});

test("missing evidence stays visible: no job record means unlocated, no commit means unowned", () => {
  const lc = lifecycle(RUN, null, null, null, NOW);
  assert.equal(lc.investigation.status, "unlocated");
  assert.equal(lc.owner, null);
  assert.equal(lc.investigation.cause, null);
});

test("a failed run of a workflow missing from the register is itself a failure", async () => {
  const surfaces = [{ id: "workflow:submit-gate.yml", critical: true, capture: "gha-workflow" }];
  const t = await tickFailures({ storage: memoryStorage(), gh: gh({ runs: [{ ...RUN, path: ".github/workflows/brand-new.yml" }] }), nowMs: NOW, sinceMs: 0, surfaces });
  assert.equal(t.report.unmapped, 1);
  assert.ok(t.events.some((e) => e.kind === "surface.unmapped" && e.consequential));
  const ok = await tickFailures({ storage: memoryStorage(), gh: gh(), nowMs: NOW, sinceMs: 0, surfaces });
  assert.equal(ok.events[0].value.surface, "workflow:submit-gate.yml");
  assert.ok(ok.events[0].links.some((l) => l.to === "workflow:submit-gate.yml"));
});

test("G3: a silent producer gets D, C, R and O once per silence", async () => {
  const storage = memoryStorage();
  const stale = [{ key: "optimus:estate.x", ts: NOW - 3 * 3600_000, interval_s: 900 }];
  const t = await tickSilence({ storage, stale, nowMs: NOW });
  const [f, inv] = t.events;
  assert.equal(f.kind, "producer.silent");
  assert.equal(f.value.last_heard_ms, NOW - 3 * 3600_000, "C: when it was last heard");
  assert.ok(f.links.length > 0, "D");
  assert.equal(inv.kind, "failure.investigation");
  assert.ok(inv.entity.startsWith("obl:"), "O");
  assert.equal(inv.value.investigation.cause, null, "R without an invented cause");
  assert.equal((await tickSilence({ storage, stale, nowMs: NOW + 60_000 })).events.length, 0);
});

test("complete observation capture is independent of the four-run causal budget; no acknowledgement on failed custody",async()=>{const storage=memoryStorage(),runs=Array.from({length:12},(_,i)=>({...RUN,id:RUN.id+i}));let captured=[],committed=[];const t=await tickFailures({storage,gh:gh({runs}),nowMs:NOW,sinceMs:0,capture:async rows=>{captured=rows;return {total:rows.length}},commitLifecycle:async rows=>{committed.push(...rows)}});assert.equal(captured.length,12);assert.equal(t.report.failures,4);assert.equal(committed.filter(x=>x.kind==="failure.investigation").length,4);assert.equal(t.events.length,0);assert.ok(captured.every(x=>x.kind==="workflow.failed"&&traceEventProblem(x)===null));const f=await tickFailures({storage:memoryStorage(),gh:gh(),nowMs:NOW,sinceMs:0,capture:async()=>{throw Error("write refused")},commitLifecycle:async()=>{throw Error("must not run")}});assert.equal(f.report.failures,0);assert.equal(f.report.refusals[0].by,"observation-custody");});


test("unreadable evidence never acknowledges an attempt, and cooldown permits later work", async () => {
  const storage = memoryStorage();
  const second = {...RUN, id: RUN.id + 1};
  const reader = gh({ runs: [RUN, second] });
  reader.runJobs = async id => id === RUN.id ? {ok:false,error:"HTTP 503"} : {ok:true,data:JOBS};
  const commits = [];
  const options = {storage, gh:reader, nowMs:NOW, sinceMs:0, capture:async()=>({}), commitLifecycle:async rows=>commits.push(...rows)};
  const first = await tickFailures(options);
  assert.equal(await storage.get(`g2:seen:${RUN.id}:1`), undefined);
  assert.equal(commits.filter(x=>x.kind==="failure.investigation").length,1);
  assert.equal(first.report.refusals[0].by,"causal-evidence");
  reader.runJobs = async()=>({ok:true,data:JOBS});
  await tickFailures({...options,nowMs:NOW+60_000});
  assert.equal(await storage.get(`g2:seen:${RUN.id}:1`), undefined);
  await tickFailures({...options,nowMs:NOW+16*60_000});
  assert.ok(await storage.get(`g2:seen:${RUN.id}:1`));
});

test("historical unlocated investigation is enriched without replacing it", async () => {
  const storage=memoryStorage(), id=`g2:${RUN.id}:1:investigation`;
  await storage.put(`g2:seen:${RUN.id}:1`, NOW-1000);
  const old = {id, source:"generaliser", kind:"failure.investigation", entity:"obl:historical",
    links:[{rel:"evaluates",to:`gh:run:${RUN.id}:1:failed`}],
    value:{class:CLASS_G2,investigation:{status:"unlocated",located_at:null,cause:null,dependency:{commit:RUN.head_sha,branch:RUN.head_branch}}}};
  const written=[];
  const opts={storage,gh:gh(),nowMs:NOW,sinceMs:0,capture:async()=>({}),readInvestigation:async()=>old,commitLifecycle:async rows=>written.push(...rows)};
  const result=await tickFailures(opts);
  assert.equal(result.report.causal_repairs,1);
  assert.equal(written[0].id,id+":causal-repair");
  assert.equal(written[0].entity,old.entity);
  assert.equal(written[0].value.investigation.located_at.job,"promote");
  assert.equal(old.value.investigation.located_at,null);
  await tickFailures({...opts,nowMs:NOW+60_000});
  assert.equal(written.length,1);
});

test("timeout and startup job conclusions can locate a causal trace without inventing a cause",()=>{
  for(const conclusion of ["timed_out","startup_failure"]){
    const job={id:42,name:"runner",conclusion,steps:[]};
    assert.equal(failedStep([job]).job_id,42);
    assert.equal(lifecycle(RUN,[job],COMMIT,null,NOW).investigation.cause,null);
  }
});


test("a captured old attempt survives a newer successful run and search-window expiry",async()=>{
  const storage=memoryStorage();
  const failure=lifecycle(RUN,null,null,null,NOW).failure;
  const backlog=historicalFailureBacklog([failure]);
  assert.equal(backlog.length,1);
  const reader=gh({runs:[]});
  const queried=[];
  reader.runAttempt=async(id,attempt)=>{queried.push([id,attempt]);return {ok:true,data:RUN}};
  const written=[];
  const result=await tickFailures({storage,gh:reader,nowMs:NOW,sinceMs:NOW-60_000,
    backlog,capture:async()=>({}),commitLifecycle:async rows=>written.push(...rows)});
  assert.deepEqual(queried,[[RUN.id,RUN.run_attempt]]);
  assert.equal(result.report.historical_selected,1);
  assert.equal(result.report.failures,1);
  assert.ok(written.some(e=>e.kind==="failure.investigation"&&e.links.some(l=>l.to===failure.id)));
  assert.equal(historicalFailureBacklog([failure,...written]).length,0);
});

test("historical recovery rejects mismatched GitHub attempts and bounds lookup work",async()=>{
  const storage=memoryStorage();
  const backlog=historicalFailureBacklog(Array.from({length:10},(_,i)=>lifecycle({...RUN,id:RUN.id+i},null,null,null,NOW).failure));
  const reader=gh({runs:[]});
  let queries=0;
  reader.runAttempt=async(id,attempt)=>{queries++;return {ok:true,data:{...RUN,id,run_attempt:attempt+1}}};
  const result=await tickFailures({storage,gh:reader,nowMs:NOW,sinceMs:NOW-60_000,
    backlog,capture:async()=>({}),commitLifecycle:async()=>{throw Error("unexpected write")}});
  assert.equal(queries,2);
  assert.equal(result.report.historical_selected,0);
  assert.equal(result.report.refusals.filter(r=>r.by==="historical-evidence").length,2);
  assert.equal((await storage.list({prefix:"g2:seen:"})).size,0);
});
