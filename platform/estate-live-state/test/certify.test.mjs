// Falsifiers for certification against the full denominator, the second home's failover, and the
// adversarial cases (#8415, review 08:49): break the Generaliser, Solomon, Conscience and the
// verifier, and the estate must see it; surfaces nobody captures must fail certification by name.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { certify, CAPTURE_IMPLEMENTED } from "../src/certify.mjs";
import { selfTest, judge, recordVerification, tick, VERIFIER, DOF_KEY, DOF_AUTHORITY } from "../src/generaliser.mjs";
import { SOLOMON_RULES, solomonDecide } from "../src/solomon.mjs";
import { foldTrace, stampEvent } from "../src/trace-spine.mjs";
import { censusFailures, reconcileMissingFailures, pendingFailovers, parseFailover, failoverEvents, FAILOVER_MARK, RECONCILED_MARK } from "../scripts/trace-proof.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";

const REGISTER = JSON.parse(readFileSync(new URL("../../../catalog/failure-surfaces.json", import.meta.url), "utf8"));
const NOW = Date.UTC(2026, 11, 5, 9, 30);

test("the denominator is complete: every workflow in the repository has a register entry", () => {
  const files = readdirSync(new URL("../../../.github/workflows/", import.meta.url)).filter((f) => /\.ya?ml$/.test(f));
  const ids = new Set(REGISTER.surfaces.map((s) => s.id));
  const missing = files.filter((f) => !ids.has(`workflow:${f}`));
  assert.deepEqual(missing, [], "a new workflow must be registered with how its failures are captured");
  for (const s of REGISTER.surfaces) assert.ok(typeof s.critical === "boolean" && typeof s.capture === "string", s.id);
});

const base = (over = {}) => ({ events: [], surfaces: [{ id: "workflow:ci.yml", critical: true, capture: "gha-workflow" }], coverage: { at_ms: NOW, complete: true, window_start_ms: NOW - 2 * 3600_000, window_end_ms: NOW, github_failed: [], missing: [] }, invariant: { count: 0 }, secondHomeLastMs: NOW, nowMs: NOW, ...over });

test("unknown is failure: no coverage check, an unmeasurable predicate, or an unmapped surface never certifies", () => {
  const c = certify(base({ coverage: null }));
  assert.equal(c.certified, false);
  assert.equal(c.predicates.find((p) => p.id === "uncaptured_failures").status, "BLIND");
  assert.equal(c.predicates.find((p) => p.id === "recurrences_of_eliminated_classes").status, "BLIND", "no class signatures yet: unmeasurable, so it fails");
  const real = certify(base({ surfaces: REGISTER.surfaces }));
  const unmapped = real.predicates.find((p) => p.id === "unmapped_critical_surfaces");
  assert.ok(unmapped.value > 0);
  for (const name of ["surface:chronos", "surface:karma", "surface:beast", "surface:solomon", "surface:conscience"]) assert.match(unmapped.text, new RegExp(name), name);
});

test("every failure needs D, C, R and O; a missing link is counted, not excused", () => {
  const ts = (e, i) => stampEvent(e, e.t.observed, e.t.observed, i + 1);
  const f1 = { id: "f1", source: "github-live", kind: "workflow.failed", entity: "run:1", t: { occurred: NOW, observed: NOW }, consequential: true, evidence: "x", links: [{ rel: "derived_from", to: "commit:a" }], value: { failed: { job: "j", step: "s" } } };
  const f2 = { ...f1, id: "f2", entity: "run:2", links: [], value: {} };
  const inv = { id: "i1", source: "generaliser", kind: "failure.investigation", entity: "obl:abc", claim: "evaluation", t: { occurred: NOW, observed: NOW }, links: [{ rel: "evaluates", to: "f1" }], value: { investigation: { cause: null } } };
  const events = [f1, f2, inv].map(ts);
  const c = certify(base({ events, invariant: foldTrace(events, NOW + 3600_000).invariant }));
  const v = Object.fromEntries(c.predicates.map((p) => [p.id, p.value]));
  assert.deepEqual([v.failures_without_dependency_trace, v.failures_without_causal_trace, v.failures_without_owned_investigation, v.failures_without_corrective_obligation], [1, 1, 1, 1]);
  assert.equal(v.unclassified_consequential_observations, 1);
  const asserted = certify(base({ events: [ts({ ...inv, id: "i2", value: { investigation: { cause: "H1" } } }, 9)] }));
  assert.equal(asserted.predicates.find((p) => p.id === "unsupported_root_cause_assertions").value, 1, "a cause with no confirming intervention");
});

// ------------------------------------------------------------------------------------ adversarial

test("break the Generaliser's authority (Solomon without S5): the self-test fails, so the edge watchdog raises it", async () => {
  const noS5 = (c, t, target) => solomonDecide(c, t, target, SOLOMON_RULES.filter((r) => r.id !== "S5-generaliser"));
  const steps = await selfTest(NOW, noS5);
  assert.ok(steps.some(([, ok]) => !ok), "a broken authority path is not fit");
});

test("break Solomon entirely (no rules): nothing is dispatched, the hold names Solomon", async () => {
  const m = new Map();
  const storage = { get: async (k) => m.get(k), put: async (k, v) => void m.set(k, structuredClone(v)), delete: async (k) => void m.delete(k), list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix))), transaction: async (fn) => fn(storage) };
  await storage.put(DOF_KEY, { identity: DOF_AUTHORITY, received_at_ms: NOW, lease: { level: "L0", lease: "full", open_incidents: [] } });
  let dispatched = 0;
  const iso = (t) => new Date(t).toISOString();
  const pr = { number: 1, isDraft: false, headRefOid: "a".repeat(40), commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [{ completedAt: iso(NOW - 3600_000) }] } } } }] } };
  const gh = { workflowRuns: async () => ({ ok: true, data: { workflow_runs: [] } }), tokenPermissions: async () => ({ ok: true, data: { actions: "write" } }), dispatchWorkflow: async () => (dispatched++, { ok: true }), botLogin: async () => ({ ok: true, data: "b[bot]" }) };
  const t = await tick({ storage, gh, prs: [pr], nowMs: NOW, solomon: (c, x, target) => solomonDecide(c, x, target, []) });
  assert.equal(dispatched, 0);
  assert.match(t.report.refusals.map((r) => r.reason).join(" "), /default deny/);
});

test("break the verifier (verdict with a forged digest, or a foreign identity): the artery refuses yield", async () => {
  const m = new Map();
  const storage = { get: async (k) => m.get(k), put: async (k, v) => void m.set(k, structuredClone(v)), delete: async (k) => void m.delete(k), list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix))), transaction: async (fn) => fn(storage) };
  const forged = await recordVerification(storage, { identity: "gha:chidionyema/idp/.github/workflows/ci.yml", body: { obligation_id: "x", verdict: "verified" } }, NOW);
  assert.equal(forged.status, 403);
  const p = { obligation_id: "o", class: "green-pr-not-landed", pr: 1, head_sha: "a".repeat(40), run_id: "5" };
  assert.equal((await judge(p, { merged: true, merged_at: new Date(NOW).toISOString(), head: { sha: "a".repeat(40) } }, { id: 5, path: ".github/workflows/merge-when-green.yml", created_at: new Date(NOW - 60_000).toISOString(), updated_at: new Date(NOW + 60_000).toISOString() })).verdict, "unverified", "no git ancestry, no yield");
});

test("break the Generaliser in the Durable Object: fitness fails and a consequential watchdog failure is recorded", async () => {
  const m = new Map();
  const storage = { get: async (k) => m.get(k), put: async (k, v) => void m.set(k, structuredClone(v)), delete: async (k) => void m.delete(k), list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))), transaction: async (fn) => fn(storage), getAlarm: async () => 1, setAlarm: async () => {} };
  const obj = new EstateLiveStateDO({ storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
  obj.selfTestImpl = async () => [["discover", false]];
  const rep = await (await obj.fetch(new Request("https://live-state/trace/tick", { method: "POST" }))).json();
  assert.equal(rep.fitness.ok, false);
  const view = await (await obj.fetch(new Request("https://live-state/trace/view"))).json();
  assert.equal(view.certificate.certified, false);
  const l = await (await obj.fetch(new Request("https://live-state/trace/entity?id=watchdog:edge"))).json();
  assert.ok(l.steps.some((s) => s.kind === "watchdog.failed" && s.consequential), "the estate saw its own Generaliser fail");
});

// ------------------------------------------------------------------------------------ failover

test("the second home captures failures itself while the edge is gone, and reconciles them once", async () => {
  const run = { id: 9, run_attempt: 1, path: ".github/workflows/ci.yml", head_branch: "main", head_sha: "b".repeat(40), updated_at: new Date(NOW).toISOString(), html_url: "u" };
  const evs = await failoverEvents([run], async () => [{ name: "test", conclusion: "failure", steps: [{ name: "pytest", conclusion: "failure" }] }], async () => ({ commit: { message: "x\n\nClaim: #8415\nAgent: voice-engine\n" } }), NOW, REGISTER.surfaces);
  assert.equal(evs[0].kind, "workflow.failed");
  assert.equal(evs[0].value.surface, "workflow:ci.yml");
  const comments = [
    { id: 1, body: `${FAILOVER_MARK}\nedge down\n\n\`\`\`json\n${JSON.stringify({ events: evs })}\n\`\`\`` },
    { id: 2, body: `${FAILOVER_MARK}\nolder\n\n\`\`\`json\n{"events":[]}\n\`\`\`` },
    { id: 3, body: `${RECONCILED_MARK} 2\n0 new` },
  ];
  const pend = pendingFailovers(comments);
  assert.deepEqual(pend.map((c) => c.id), [1]);
  assert.equal(parseFailover(pend[0])[0].id, evs[0].id);
  // reconcile into a fresh primary: the record and the edge's own later capture share the id
  const m = new Map();
  const storage = { get: async (k) => m.get(k), put: async (k, v) => void m.set(k, structuredClone(v)), delete: async (k) => void m.delete(k), list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))), transaction: async (fn) => fn(storage), getAlarm: async () => 1, setAlarm: async () => {} };
  const obj = new EstateLiveStateDO({ storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
  const a = await (await obj.fetch(new Request("https://live-state/trace/append", { method: "POST", body: JSON.stringify(parseFailover(pend[0])) }))).json();
  assert.equal(a.accepted, 1);
  const again = await (await obj.fetch(new Request("https://live-state/trace/append", { method: "POST", body: JSON.stringify(parseFailover(pend[0])) }))).json();
  assert.equal(again.duplicates, 1, "reconciliation is idempotent");
});

test("the capture mechanisms the certificate trusts all exist in code", () => {
  assert.deepEqual([...CAPTURE_IMPLEMENTED].sort(), ["edge-self-test", "gha-workflow", "live-state-producer", "watchdog-heartbeat"]);
});

test("coverage census measures every page and exact run attempt, refuses truncation", async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, run_attempt: 2, updated_at: new Date(NOW - 20 * 60_000).toISOString() }));
  const read = async (path) => ({ ok: true, data: path.includes("status=failure&") ? { total_count: 101, workflow_runs: path.endsWith("page=1") ? rows.slice(0, 100) : rows.slice(100) } : { total_count: 0, workflow_runs: [] } });
  const entity = async (id) => ({ ok: true, data: { steps: [{ kind: "workflow.failed", entity: `run:${id}`, id: `gh:run:${id}:${id === 101 ? 1 : 2}:failed` }] } });
  const result = await censusFailures(read, entity, "fixture/repo", NOW);
  assert.equal(result.complete, true);
  assert.equal(result.github_failed.length, 101);
  assert.deepEqual(result.missing, [101]);
  assert.equal((await censusFailures(read, entity, "fixture/repo", NOW, 1)).complete, false);
  assert.equal((await censusFailures(read, async () => ({ ok: false }), "fixture/repo", NOW)).complete, false);
});

test("sampled or malformed coverage cannot produce a green coverage predicate", () => {
  const pred = (c) => certify(base({ coverage: c })).predicates.find((p) => p.id === "uncaptured_failures").status;
  assert.equal(pred({ at_ms: NOW, missing: [] }), "BLIND");
  const valid = base().coverage;
  assert.equal(pred(valid), "PASS");
  assert.equal(pred({ ...valid, complete: false }), "BLIND");
  assert.equal(pred({ ...valid, github_failed: [1], missing: [1] }), "FAIL");
  assert.equal(pred({ ...valid, at_ms: NOW + 1 }), "BLIND");
  assert.equal(pred({ ...valid, missing: [1] }), "BLIND");
});

test("exact missing observation is measured without confusing it with a transport refusal",async()=>{const run={id:101,run_attempt:2,updated_at:new Date(NOW-660000).toISOString()};const read=async p=>({ok:true,data:{total_count:p.includes("status=failure")?1:0,workflow_runs:p.includes("status=failure")?[run]:[]}});const v=await censusFailures(read,async(id,attempt)=>{assert.equal(id,101);assert.equal(attempt,2);return {ok:false,status:404,data:{error:"failure observation not found"}}},"fixture/repo",NOW);assert.equal(v.complete,true);assert.deepEqual(v.missing,[101]);const blind=await censusFailures(read,async()=>({ok:false,status:503}),"fixture/repo",NOW);assert.equal(blind.complete,false);});


test("coverage repair captures exact failure attempts and refuses blind or mismatched evidence", async () => {
  const head = "a".repeat(40);
  const run = {id:101, run_attempt:2, status:"completed", conclusion:"failure", head_sha:head,
    updated_at:new Date(NOW-660000).toISOString(), path:".github/workflows/ci.yml", head_branch:"main"};
  const census = {complete:true, missing:[101], missing_attempts:[[101,2]]};
  const jobs = [{name:"test", id:4, conclusion:"failure", steps:[{name:"pytest",conclusion:"failure"}]}];
  const read = async path => ({ok:true,data:path.includes("/jobs?") ? {total_count:1,jobs} :
    path.includes("/commits/") ? {sha:head,commit:{message:"Claim: #8415\\nAgent: verifier"}} : run});
  const rows = [];
  const append = async events => { rows.push(...events); return {ok:true,data:{accepted:1}}; };
  assert.deepEqual(await reconcileMissingFailures(census,read,append,"fixture/repo",NOW,REGISTER.surfaces),[101]);
  assert.equal(rows[0].id,"gh:run:101:2:failed");
  assert.equal(rows[0].value.failed.step,"pytest");
  for (const changed of [{...census,complete:false},{...census,missing_attempts:[[101,3]]}]) {
    assert.deepEqual(await reconcileMissingFailures(changed,read,append,"fixture/repo",NOW,REGISTER.surfaces),[]);
  }
  assert.deepEqual(await reconcileMissingFailures(census,async()=>({ok:false}),append,"fixture/repo",NOW,REGISTER.surfaces),[]);
  assert.equal(rows.length,1);
});


test("immutable capture accepts exact causal enrichment but rejects foreign or mismatched evidence", () => {
  const head = "a".repeat(40);
  const f = {id:"gh:run:123:2:failed", source:"github-live", kind:"workflow.failed", entity:"run:123",
    t:{committed:NOW-1000}, value:{head_sha:head,branch:"main",attempt:2,failed:null}};
  const e = {id:"g2:123:2:investigation", source:"generaliser", kind:"failure.investigation",
    entity:"obl:x",t:{committed:NOW},links:[{rel:"evaluates",to:f.id}],
    value:{class:"workflow-run-failed",investigation:{located_at:{job:"test",job_id:456,step:"pytest"},
      dependency:{commit:head,branch:"main"},cause:null}}};
  const count = events => certify(base({events})).predicates.find(p=>p.id==="failures_without_causal_trace").value;
  assert.equal(count([f,e]),0);
  assert.equal(count([f]),1);
  assert.equal(count([f,{...e,source:"foreign"}]),1);
  assert.equal(count([f,{...e,id:"g2:123:1:investigation"}]),1);
  assert.equal(count([f,{...e,t:{committed:NOW-2000}}]),1);
  const wrong = structuredClone(e); wrong.value.investigation.dependency.commit="b".repeat(40);
  assert.equal(count([f,wrong]),1);
});


test("historical causal enrichment remains exact-attempt and authority bound",()=>{
  const head="a".repeat(40);
  const f={id:"gh:run:123:2:failed",source:"github-live",kind:"workflow.failed",entity:"run:123",t:{committed:NOW-1000},value:{head_sha:head,branch:"main",attempt:2,failed:null}};
  const e={id:"g2:123:2:investigation:causal-repair",source:"generaliser",kind:"failure.investigation",entity:"obl:x",t:{committed:NOW},links:[{rel:"evaluates",to:f.id}],value:{class:"workflow-run-failed",investigation:{located_at:{job:"test",job_id:456},dependency:{commit:head,branch:"main"},cause:null}}};
  const count=events=>certify(base({events})).predicates.find(p=>p.id==="failures_without_causal_trace").value;
  assert.equal(count([f,e]),0);
  assert.equal(count([f,{...e,id:"g2:123:1:investigation:causal-repair"}]),1);
  assert.equal(count([f,{...e,source:"foreign"}]),1);
});


test("shared ingestion cannot manufacture independent coverage or second-home freshness", async () => {
  const m=new Map();
  const storage={get:async k=>m.get(k),put:async(k,v)=>void m.set(k,structuredClone(v)),delete:async k=>void m.delete(k),list:async({prefix})=>new Map([...m].filter(([k])=>k.startsWith(prefix))),transaction:async fn=>fn(storage),getAlarm:async()=>1,setAlarm:async()=>{}};
  const obj=new EstateLiveStateDO({storage,getWebSockets:()=>[],acceptWebSocket(){}},{});
  const t=Date.now()-100;
  const coverage={id:"wd:gha:coverage:fixture",source:"estate-live-state-release",kind:"coverage.check",entity:"watchdog:gha",t:{occurred:t,observed:t},value:{complete:true,window_start_ms:t-2*3600_000,window_end_ms:t,github_failed:[],missing:[]}};
  const hb={id:"wd:gha:heartbeat:fixture",source:"estate-live-state-release",kind:"watchdog.gha",entity:"watchdog:gha",t:{occurred:t,observed:t},value:{fitness_ok:true}};
  await obj.appendTrace([coverage,hb]);
  const predicate=async()=> (await obj.certificate([], {invariant:{count:0}})).predicates.find(p=>p.id==="uncaptured_failures");
  assert.equal((await predicate()).status,"BLIND");
  const foreign=await obj.traceAttest({identity:"gha:chidionyema/idp/.github/workflows/context-index.yml",claims:{run_id:"1"},body:{type:"observation",events:[coverage]}});
  assert.equal(foreign.status,403);
  const authentic=await obj.traceAttest({identity:VERIFIER,claims:{run_id:"2"},body:{type:"observation",events:[coverage,hb]}});
  assert.equal(authentic.status,200);
  assert.equal((await predicate()).status,"PASS");
  const committed=m.get("trace:attested:coverage").t.committed;
  const replay=await obj.traceAttest({identity:VERIFIER,claims:{run_id:"2"},body:{type:"observation",events:[coverage]}});
  assert.equal(replay.status,200);
  assert.equal(m.get("trace:attested:coverage").t.committed,committed);
  const conflict=structuredClone(coverage);conflict.value.missing=[123];
  const refused=await obj.traceAttest({identity:VERIFIER,claims:{run_id:"2"},body:{type:"observation",events:[conflict]}});
  assert.equal(refused.status,409);
  assert.equal((await predicate()).status,"PASS");
});

test("future-dated second-home evidence does not satisfy coverage",()=>{
  const cert=certify(base({surfaces:[{id:"surface:watchdog",critical:true,capture:"watchdog-heartbeat"}],secondHomeLastMs:NOW+1}));
  assert.equal(cert.predicates.find(p=>p.id==="independently_verified_coverage").value,0);
});


test("both homes can read exact-attempt job evidence beyond page one and reject partial or mismatched pages",async()=>{
  const {readRunJobs}=await import("../src/trace-github.mjs");
  const rows=Array.from({length:101},(_,i)=>({id:i+1,run_id:123,run_attempt:2,name:"job-"+i,conclusion:i===100?"failure":"success",steps:[]}));
  const paths=[];
  const read=async p=>{paths.push(p);return {ok:true,data:{total_count:101,jobs:p.endsWith("page=1")?rows.slice(0,100):rows.slice(100)}}};
  const result=await readRunJobs(read,"fixture/repo",123,2);
  assert.equal(result.ok,true);
  assert.equal(result.data.jobs[100].conclusion,"failure");
  assert.equal(paths.length,2);
  assert.ok(paths.every(p=>p.includes("/runs/123/attempts/2/jobs")));
  assert.equal((await readRunJobs(read,"fixture/repo",123,2,1)).ok,false);
  assert.equal((await readRunJobs(async p=>({ok:true,data:{total_count:101,jobs:p.endsWith("page=1")?rows.slice(0,100):[rows[0]]}}),"fixture/repo",123,2)).ok,false);
  assert.equal((await readRunJobs(async p=>({ok:true,data:{total_count:101,jobs:p.endsWith("page=1")?rows.slice(0,100):[{...rows[100],run_attempt:3}]}}),"fixture/repo",123,2)).ok,false);
  assert.equal((await readRunJobs(async()=>({ok:true,data:{total_count:2,jobs:[rows[0]]}}),"fixture/repo",123,2)).ok,false);
});


test("a workflow census cannot certify an unrelated runtime surface", () => {
  const surfaces = [
    { id: "workflow:ci.yml", critical: true, capture: "gha-workflow" },
    { id: "surface:io-oracle", critical: true, capture: "gha-workflow" },
    { id: "surface:kokoro-voice", critical: true, capture: "gha-workflow" },
  ];
  const result = certify(base({ surfaces }));
  assert.equal(result.denominator.critical, 3);
  assert.equal(result.predicates.find(p => p.id === "independently_verified_coverage").value, 1 / 3);
  assert.equal(result.certified, false);
});

function fixture(mode) {
  const rows = [];
  const rev = {commit_sha:"a".repeat(40),artifact_sha256:"b".repeat(64)};
  let reads=0;
  return async (path,e) => {
    if(path==="/health") return {ok:true,data: mode==="unbound"?{}:mode==="drift"&&reads++?{...rev,commit_sha:"c".repeat(40)}:rev};
    if(path.startsWith("/api/trace/entity")) return {status:200,data:{steps:mode==="ghost"?[]:rows}};
    const reject=(problem)=>({status:422,data:{accepted:0,refused:[{problem}]}});
    if(e.consequential) return mode==="fail-open"?{status:200,data:{accepted:1}}:reject("a consequential event carries its evidence");
    if(e.claim==="retraction") return reject("cannot retract");
    if(e.claim==="hypothesis") return reject("hypothesis cannot move work");
    if(rows.length) return {status:200,data:JSON.stringify(rows[0].value)===JSON.stringify(e.value)?{accepted:0,duplicates:1}:{accepted:0,conflicts:[e.id]}};
    rows.push({...e,t:{...e.t,committed:1001}});return {status:200,data:{accepted:1,conflicts:[]}};
  };
}

test("Conscience runtime witness fails closed under changed revision, false acceptance and missing readback", async () => {
  const { probeConscience } = await import("../scripts/trace-proof.mjs");
  for (const [mode, status] of [["healthy","PASS"],["fail-open","FAIL"],["ghost","FAIL"],["drift","BLIND"],["unbound","BLIND"]]) {
    const result = await probeConscience(fixture(mode), "canary-test", () => 1000);
    assert.equal(result.status, status, mode);
    if (status === "PASS") assert.equal(result.checks.length, 7);
  }
});
