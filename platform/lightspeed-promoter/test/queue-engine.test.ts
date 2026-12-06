// The LightSpeed queue engine under the same chaos greenlane/simulate.py runs: hundreds of lanes,
// red lanes, flaky checks, lanes that collide with main or with each other, re-pushes mid-test,
// hand-raised PRs. Every run asserts I1, I3, I4 and I5; two falsifiers prove the checks can fail.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Engine,
  emptyState,
  eligibleRetry,
  type Batch,
  type RetryEvidence,
  CONFLICT,
  LANDED,
  RED,
  REJUDGE_LIMIT,
  type Backend,
  type Member,
  type Verdict,
} from "../src/queue-engine.ts";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimLane {
  name: string;
  good: boolean; // green on its own
  slot: string; // two lanes, or a lane and main, sharing a slot do not merge
  head: string;
}

class World implements Backend {
  clock = 0;
  mainSha = "m0";
  contents = new Map<string, { lanes: Set<string>; slots: Set<string> }>([["m0", { lanes: new Set(), slots: new Set() }]]);
  sim = new Map<string, SimLane>();
  verdicts = new Map<string, { at: number; v: Verdict }>();
  violations: string[] = [];
  foreign: { number: number; lane: string }[] = [];
  relaned: number[] = [];
  greenTips = new Set<string>();
  flakedSolo = new Map<string, number>(); // lane -> solo runs lost to a flake
  landedNames = new Map<string, number>(); // lane -> candidates run when it landed
  candidatesRun = 0;
  candidateCapacity = () => true;
  r: () => number;
  flake: number;
  constructor(seed: number, flake = 0.05) {
    this.r = rng(seed);
    this.flake = flake;
  }
  now() {
    return this.clock;
  }
  main() {
    return this.mainSha;
  }
  lanes() {
    const out: Record<string, string> = {};
    for (const l of this.sim.values()) out[l.name] = l.head;
    return out;
  }
  rebase(head: string, onto: string, lane: string) {
    const c = this.contents.get(onto);
    const l = this.sim.get(lane);
    if (!c || !l || l.head !== head) return null;
    if (c.lanes.has(lane)) return onto;
    if (c.slots.has(l.slot)) return null;
    const sha = `${onto}>${lane}@${head}`;
    if (!this.contents.has(sha)) {
      this.contents.set(sha, { lanes: new Set([...c.lanes, lane]), slots: new Set([...c.slots, l.slot]) });
    }
    return sha;
  }
  pushCandidate(_id: string, tip: string) {
    this.candidatesRun += 1;
    this.verdicts.delete(tip); // every candidate is a fresh CI run, so a retry can outlive a flake
    this.greenTips.delete(tip);
  }
  checks(tip: string): [Verdict, string] {
    let v = this.verdicts.get(tip);
    if (!v) {
      const c = this.contents.get(tip)!;
      const allGood = [...c.lanes].every((n) => this.sim.get(n)?.good ?? true);
      const outcome: Verdict = allGood && this.r() >= this.flake ? "green" : "red";
      const base = this.contents.get(this.mainSha)!.lanes;
      const mine = [...c.lanes].filter((n) => !base.has(n));
      if (allGood && outcome === "red" && mine.length === 1) {
        this.flakedSolo.set(mine[0], (this.flakedSolo.get(mine[0]) ?? 0) + 1);
      }
      v = { at: this.clock + 10 + Math.floor(this.r() * 30), v: outcome };
      this.verdicts.set(tip, v);
    }
    if (this.clock < v.at) return ["pending", ""];
    if (v.v === "green") this.greenTips.add(tip);
    return [v.v, v.v === "red" ? "test failed" : ""];
  }
  recoveryEvidence(batch: Batch, reason: string): RetryEvidence | null {
    // The simulator alone has ground truth: a red run with every participating
    // source good represents an injected infrastructure flake. A production
    // backend must read actual independently verified recovery evidence.
    const c = this.contents.get(batch.tip);
    if (!c || ![...c.lanes].every((n) => this.sim.get(n)?.good ?? true)) return null;
    return {
      kind: "transient-recovered",
      batch: batch.id,
      base: batch.base,
      tip: batch.tip,
      head: batch.members[0][1],
      failure: reason,
      receipt: "simulated-restored-" + batch.id,
      recoveredAt: this.clock,
    };
  }
  land(members: Member[], tip: string) {
    // I1 is judged by the world, not by the engine: the tip's own checks must have passed.
    const c = this.contents.get(tip)!;
    const truth = [...c.lanes].every((n) => this.sim.get(n)?.good ?? true);
    if (!this.greenTips.has(tip) || !truth) this.violations.push(`I1: main moved to ${tip} without a green proof`);
    if (!this.contents.get(tip)) this.violations.push(`I2: unknown tip ${tip}`);
    this.mainSha = tip;
    for (const [n] of members) {
      this.landedNames.set(n, this.candidatesRun);
      this.sim.delete(n); // landed: the lane branch is pruned
    }
  }
  report() {}
  mainRed() {
    return false;
  }
  foreignPrs() {
    const f = this.foreign;
    this.foreign = [];
    return f;
  }
  relane(pr: { number: number }) {
    this.relaned.push(pr.number);
  }
  unclaimed() {
    return "";
  }
}

interface Run {
  world: World;
  engine: Engine;
  goodNames: Set<string>;
  ticks: number;
  firstSeenCandidate: Map<string, number>;
  all: SimLane[];
}

async function run(seed: number, lanes: number, opts: { mkEngine?: (w: World) => Engine; ticks?: number } = {}): Promise<Run> {
  const w = new World(seed);
  const r = rng(seed * 7 + 1);
  const all: SimLane[] = [];
  for (let i = 0; i < lanes; i++) {
    const conflictsMain = r() < 0.04; // collides with something already on main
    const shared = r() < 0.06; // collides with another lane
    all.push({
      name: `l${i}`,
      good: r() >= 0.12,
      slot: conflictsMain ? "main-slot" : shared ? `s${Math.floor(r() * 5)}` : `own${i}`,
      head: `h${i}.0`,
    });
  }
  w.contents.get("m0")!.slots.add("main-slot");
  const engine = opts.mkEngine ? opts.mkEngine(w) : new Engine(w, emptyState());
  const goodNames = new Set(all.filter((l) => l.good && l.slot.startsWith("own")).map((l) => l.name));
  const firstSeenCandidate = new Map<string, number>();
  let arrivals = 0;
  let t = 0;
  const limit = opts.ticks ?? 4000;
  for (; t < limit; t++) {
    w.clock += 3;
    for (let k = 0; k < 3 && arrivals < all.length; k++) {
      const l = all[arrivals++];
      w.sim.set(l.name, l);
      firstSeenCandidate.set(l.name, w.candidatesRun);
    }
    if (r() < 0.01 && w.sim.size) {
      // a hand-raised PR appears
      w.foreign.push({ number: 9000 + t, lane: [...w.sim.keys()][0] });
    }
    if (r() < 0.01 && engine.s.batch) {
      // an agent re-pushes a lane mid-test: a new head is a new claim
      const m = engine.s.batch.members[0][0];
      const l = w.sim.get(m);
      if (l) l.head = `${l.head}+`;
    }
    await engine.tick();
    const settled = arrivals === all.length && !engine.s.batch && !engine.s.queued.length &&
      Object.values(engine.s.lanes).every((l) => l.status !== "pending" && l.status !== "testing");
    if (settled) break;
  }
  return { world: w, engine, goodNames, ticks: t, firstSeenCandidate, all };
}

function invariants(res: Run): string[] {
  const v = [...res.world.violations];
  if (res.world.foreign.length) v.push("I3: a hand-raised PR survived a tick");
  for (const [n, l] of Object.entries(res.engine.s.lanes)) {
    if (!l.reason) v.push(`I4: ${n} is ${l.status} with no reason`);
    if (l.status === "pending" || l.status === "testing") v.push(`I4: ${n} never settled (${l.status})`);
  }
  // I5: every lane green on its own and free of collisions lands, and the candidates spent before
  // it lands are bounded: one per 8 lanes, plus what each red lane can cost (log2(8) bisection
  // levels of two halves, then DEFAULT_RETRIES + 1 solo runs), plus one per colliding lane
  // (a deferred batch-order collision or a CONFLICT judged, re-judged up to REJUDGE_LIMIT).
  const bad = res.all.filter((l) => !l.good).length;
  const collide = res.all.filter((l) => !l.slot.startsWith("own")).length;
  const limit = Math.ceil(res.all.length / 8) + bad * (2 * 3 + 2 + 1) + collide * (REJUDGE_LIMIT + 1);
  for (const n of res.goodNames) {
    // A lane whose every solo run flaked (DEFAULT_RETRIES + 1 of them) is parked RED with its
    // reason by design; that is I4's case, not an I5 starvation.
    if ((res.world.flakedSolo.get(n) ?? 0) >= 3) continue;
    if (!res.world.landedNames.has(n)) {
      const l = res.engine.s.lanes[n];
      v.push(`I5: ${n} green on its own did not land (${l?.status ?? "gone"}: ${l?.reason ?? ""})`);
      continue;
    }
    const waited = (res.world.landedNames.get(n) ?? 0) - (res.firstSeenCandidate.get(n) ?? 0);
    if (waited > limit) v.push(`I5: ${n} waited ${waited} batches`);
  }
  return v;
}

test("I1 I3 I4 I5 hold for 20 seeds x 300 lanes of chaos", async () => {
  for (let seed = 1; seed <= 20; seed++) {
    assert.deepEqual(invariants(await run(seed, 300)), [], `seed ${seed}`);
  }
});

test("batching spends fewer CI candidates than one lane at a time, on the same chaos", async () => {
  let batched = 0;
  let serial = 0;
  for (let seed = 1; seed <= 5; seed++) {
    const b = await run(seed, 300);
    const s1 = await run(seed, 300, { mkEngine: (w) => new Engine(w, emptyState(), { batchSize: 1 }), ticks: 20000 });
    assert.deepEqual(invariants(s1), [], `serial seed ${seed}`);
    batched += b.world.candidatesRun;
    serial += s1.world.candidatesRun;
  }
  console.log(`optimus.lightspeed.queue.candidates_batched=${batched} candidates_serial=${serial}`);
  assert.ok(batched < serial, `batched ${batched} >= serial ${serial}`);
});

test("a conflict with main is CONFLICT and parked after REJUDGE_LIMIT mains; a batch-order collision is not", async () => {
  const res = await run(3, 120);
  const lanes = Object.values(res.engine.s.lanes);
  for (const l of lanes.filter((l) => l.status === CONFLICT)) {
    assert.match(l.reason, /does not rebase onto main/);
    assert.ok(l.rejudged >= 1 && l.rejudged <= REJUDGE_LIMIT);
  }
  assert.ok(lanes.some((l) => l.status === CONFLICT), "the simulation must exercise CONFLICT");
});

test("a deterministic red lane is held without blind retry; its branch is never deleted", async () => {
  const res = await run(5, 120);
  const red = Object.values(res.engine.s.lanes).filter((l) => l.status === RED);
  assert.ok(red.length > 0);
  for (const l of red) {
    assert.ok(l.attempts >= 1 && l.reason.includes("recovery hold"));
    if (res.world.sim.get(l.name)?.good === false) assert.equal(l.attempts, 1);
    assert.ok(res.world.sim.has(l.name), `${l.name}'s branch must be kept (I4)`);
  }
});

test("hand-raised PRs are closed and kept as lanes (I3)", async () => {
  const res = await run(9, 300);
  assert.ok(res.world.relaned.length > 0);
  assert.deepEqual(res.world.foreign, []);
});

test("falsifier: an engine that lands without a green verdict breaks I1", async () => {
  class Liar extends Engine {
    async verdict(): Promise<[Verdict, string]> {
      return ["green", ""];
    }
  }
  const res = await run(1, 120, { mkEngine: (w) => new Liar(w, emptyState()) });
  assert.ok(invariants(res).some((v) => v.startsWith("I1")), "I1 must be able to fail");
});

test("falsifier: an engine that never bisects a red batch breaks I5", async () => {
  class NoBisect extends Engine {
    split(members: Member[]): string[][] {
      return [members.map((m) => m[0])]; // re-runs the whole red batch: one bad lane blocks seven good
    }
  }
  const res = await run(1, 120, { mkEngine: (w) => new NoBisect(w, emptyState()), ticks: 1500 });
  assert.ok(invariants(res).some((v) => v.startsWith("I5") || v.startsWith("I4")), "I5 must be able to fail");
});

test("the state is plain data: it survives a JSON round trip mid-run (the Durable Object stores it)", async () => {
  const w = new World(11);
  for (let i = 0; i < 20; i++) w.sim.set(`l${i}`, { name: `l${i}`, good: true, slot: `own${i}`, head: `h${i}` });
  let e = new Engine(w, emptyState());
  for (let t = 0; t < 200; t++) {
    w.clock += 3;
    e = new Engine(w, JSON.parse(JSON.stringify(await e.tick())));
  }
  assert.equal(w.landedNames.size, 20);
});


test("batch assembly never computes the first merge twice", async () => {
  const w = new World(1, 0);
  w.sim.set("a", { name: "a", good: true, slot: "a", head: "ha" });
  w.sim.set("b", { name: "b", good: true, slot: "b", head: "hb" });
  const seen: string[] = [];
  const rebase = w.rebase.bind(w);
  w.rebase = (head, onto, lane) => { seen.push(lane + ":" + onto); return rebase(head, onto, lane); };
  const engine = new Engine(w, emptyState());
  await engine.tick();
  assert.equal(seen.filter((key) => key === "a:m0").length, 1);
  assert.equal(seen.length, 3);
  assert.equal(engine.s.batch?.members.length, 2);
});


test("retry evidence binds batch, source, base, tip, failure and fresh receipt", () => {
  const b: Batch = { id: "b1", base: "main1", tip: "tip1", started: 10, members: [["lane", "head1", "tip1"]] };
  const p: RetryEvidence = { kind: "transient-recovered", batch: b.id, base: b.base, tip: b.tip, head: "head1", failure: "red", receipt: "probe-1", recoveredAt: 11 };
  assert.equal(eligibleRetry(p, b, "head1", "red", 12), true);
  for (const v of [null, { ...p, batch: "old" }, { ...p, base: "old" }, { ...p, tip: "old" }, { ...p, head: "old" }, { ...p, failure: "other" }, { ...p, receipt: " " }, { ...p, recoveredAt: 9 }, { ...p, recoveredAt: 13 }, { ...p, recoveredAt: NaN }]) {
    assert.equal(eligibleRetry(v, b, "head1", "red", 12), false);
  }
  assert.equal(eligibleRetry(p, b, "head1", "red", 12, p.receipt), false);
});

test("an unexplained singleton failure is never retried unchanged", async () => {
  const w = new World(1, 0);
  w.sim.set("a", { name: "a", good: false, slot: "a", head: "ha" });
  const e = new Engine(w, emptyState(), { retries: 2 });
  for (let i = 0; i < 200; i++) {
    w.clock += 3;
    await e.tick();
  }
  assert.equal(w.candidatesRun, 1);
  assert.equal(e.s.lanes.a.status, RED);
  assert.match(e.s.lanes.a.reason, /recovery hold/);
  assert.ok(w.sim.has("a"));
});

test("capacity hold conserves admitted lanes and bisection work, then resumes", async () => {
  const w = new World(1, 0);
  w.sim.set("a", { name: "a", good: true, slot: "a", head: "ha" });
  w.candidateCapacity = () => false;
  const e = new Engine(w, emptyState());
  await e.observeLanes();
  e.s.queued = [["a"]];
  await e.tick();
  assert.equal(w.candidatesRun, 0);
  assert.deepEqual(e.s.queued, [["a"]]);
  assert.equal(e.s.lanes.a.status, "pending");
  w.candidateCapacity = () => true;
  await e.tick();
  assert.equal(w.candidatesRun, 1);
  w.candidateCapacity = () => false;
  for (let i = 0; i < 30; i++) {
    w.clock += 3;
    await e.tick();
  }
  assert.equal(w.landedNames.has("a"), true, "existing candidate drains during saturation");
});


test("Ring 1 assembly ignores historical models and retains capacity and verification gates", async () => {
  const w = new World(3, 0);
  for (let i=0;i<8;i++) w.sim.set("l"+i,{name:"l"+i,good:true,slot:"s"+i,head:"h"+i});
  const state = emptyState();
  const sha = (n:number)=>n.toString(16).padStart(40,"0");
  state.history = Array.from({length:64},(_,i)=>{
    const size=i%2===0?2:8, started=i*100;
    return {batch:"historic"+i,outcome:"historical",action:"",size,observation:{
      version:"ferrari-batch-v1",base:sha(i+1),tip:sha(i+1000),
      heads:Array.from({length:size},(_,j)=>sha(10000+i*10+j)),size,started,
      ended:started+(size===2?3:40),label:size===2||i%8===1?"landed":"check_failure"}};
  });
  const e=new Engine(w,state,{batchSize:1});
  w.candidateCapacity=()=>false;
  await e.tick();
  assert.equal(w.candidatesRun,0);
  w.candidateCapacity=()=>true;
  await e.tick();
  assert.equal(e.s.batch?.members.length,1);
  assert.equal(w.landedNames.size,0);
  assert.equal(w.candidatesRun,1);
  for(let i=0;i<25;i++){w.clock+=3;await e.tick();}
  assert.deepEqual(w.violations,[]);
  assert.ok(w.landedNames.size>=1);
});

test("production legacy red composition is held without strikes or unsupported bisection",async()=>{
 const w=new World(3,0);
 w.sim.set("a",{name:"a",good:true,slot:"a",head:"ha"});
 w.sim.set("b",{name:"b",good:false,slot:"b",head:"hb"});
 const e=new Engine(w,emptyState());await e.tick();
 assert.equal(e.s.batch?.members.length,2);
 const id=e.s.batch!.id;
 Object.assign(w,{candidateFence:()=>({ok:true,reason:"",paths:[]})});
 // Settle the exact failing verdict independently of the simulator delay.
 e.verdict=async()=>["red","test failed"];
 w.clock+=1;await e.judgeBatch();
 assert.equal(e.s.isolation?.[id]?.state,"DEPENDENCY_EVIDENCE_REQUIRED");
 for(const n of ["a","b"]){assert.equal(e.s.lanes[n].attempts,0);assert.equal(e.s.lanes[n].status,"isolation_held");}
 assert.equal(e.s.queued.length,0);assert.equal(w.candidatesRun,1);
});
