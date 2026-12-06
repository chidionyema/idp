// The LightSpeed queue engine: greenlane/engine.py's serial gated trunk (bors 2013; Uber's
// SubmitQueue, EuroSys'19), ported so it runs inside LightspeedBranchDO, a single-threaded
// SQLite Durable Object, instead of racing GitHub Actions cron ticks over a git ref
// (2026-10-17 batch-formation race, idp#6520 judge starvation).
//
// Invariants, proven by test/queue-engine.test.ts under a seeded chaos simulation:
//   I1  main only ever moves to a sha whose required checks all passed at that exact sha.
//   I2  nothing but the engine moves main (the backend refuses everyone else).
//   I3  no hand-raised pull request survives a tick: it is closed and its branch kept as a lane.
//   I4  no work is lost: a lane that cannot land keeps its branch and carries a reason.
//   I5  a lane that is green on its own lands within a bounded number of batches, whatever the
//       other lanes do (bisection isolates a red lane instead of blocking the batch).
//
// Ported rules, each with its measured reason in engine.py: batches of DEFAULT_BATCH, a red
// batch bisected and its halves served first; a lone red lane retried DEFAULT_RETRIES times and
// sent to the BACK of the line (2026-11-06); a suspect runs alone (2026-11-06); CONFLICT only
// for a lane that does not apply to MAIN, a batch-order collision stays PENDING (2026-10-05);
// a CONFLICT lane re-judged on each new main up to REJUDGE_LIMIT; main moving or a member
// changing voids a candidate; no verdict after DEFAULT_TIMEOUT minutes is red; a refused land
// is red; a final lane held RETIRE_AFTER_MIN is retired and only a new head revives it.
// Not ported here (they stay in engine.py until their own falsifiers are ported): adaptive batch
// sizing, the cross-main breaker, learned holds, Ferrari preflight, post-landing verification.

import { deterministicBatch, observation, appendPressure } from "./queue-observation.mjs";

export const PENDING = "pending";
export const TESTING = "testing";
export const LANDED = "landed";
export const RED = "red";
export const CONFLICT = "conflict";
export const ISOLATION_HELD = "isolation_held";
export type Status = typeof PENDING | typeof TESTING | typeof LANDED | typeof RED | typeof CONFLICT | typeof ISOLATION_HELD;

export const DEFAULT_BATCH = 8;
export const DEFAULT_RETRIES = 2;
export const DEFAULT_TIMEOUT = 90; // minutes
export const REJUDGE_LIMIT = 8;
export const RETIRE_AFTER_MIN = 1440;
export const HISTORY_KEEP = 200;

export interface Lane {
  name: string;
  head: string;
  status: Status;
  reason: string;
  attempts: number;
  seq: number;
  judgedOn: string; // main sha a verdict is void against once main moves; "" = final
  rejudged: number;
  arrived: number;
  retryReceipt?: string; // last consumed recovery witness, durable across ticks
}

export type Member = [lane: string, head: string, rebased: string];

export interface Batch {
  id: string;
  base: string;
  tip: string;
  members: Member[];
  started: number;
}

export interface State {
  lanes: Record<string, Lane>;
  batch: Batch | null;
  queued: string[][];
  seq: number;
  landed: number;
  candidates: number;
  conflicts: number;
  retired: Record<string, string>;
  history: { batch: string; outcome: string; action: string; size: number; observation?: ReturnType<typeof observation>; checks?: CheckObservation[] }[];
  pressureHistory?: { at: number; counts: number[] }[];
  // Unresolved causal obligations are separate from the rolling training sample.
  isolation?: Record<string,{batch:Batch;reason:string;state:"DEPENDENCY_EVIDENCE_REQUIRED";observedAt:number}>;
}

export const emptyState = (): State => ({
  lanes: {},
  batch: null,
  queued: [],
  seq: 0,
  landed: 0,
  candidates: 0,
  conflicts: 0,
  retired: {},
  history: [],
});

export type Verdict = "green" | "red" | "pending";

type Maybe<T> = T | Promise<T>;

// Every call may be async: the Durable Object's backend is the GitHub API; the simulation is not.
// Recovery evidence comes only from the trusted backend, never from a model score or
// from the failed actor. A missing evidence reader deliberately means no blind retry.
// Retain the existing Greenlane learning contract (#7940); model predictions are advice.
export interface RetryEvidence {
  kind: "transient-recovered";
  batch: string;
  base: string;
  tip: string;
  head: string;
  failure: string;
  receipt: string;
  recoveredAt: number; // same trusted minutes clock as Batch.started
}

export function eligibleRetry(proof: RetryEvidence | null | undefined, batch: Batch, head: string, reason: string, now: number, previous?: string): boolean{
  return !!proof &&
    proof.kind === "transient-recovered" &&
    proof.batch === batch.id &&
    proof.base === batch.base &&
    proof.tip === batch.tip &&
    proof.head === head &&
    proof.failure === reason &&
    typeof proof.receipt === "string" &&
    proof.receipt.trim().length > 0 &&
    proof.receipt !== previous &&
    Number.isFinite(proof.recoveredAt) &&
    proof.recoveredAt >= batch.started &&
    proof.recoveredAt <= now;
}

export interface CheckObservation { name: string; outcome: "success" | "failure" | "unknown"; }

export interface Backend {
  now(): number; // minutes
  main(): Maybe<string>;
  lanes(): Maybe<Record<string, string>>; // lane name -> head sha
  rebase(head: string, onto: string, lane: string): Maybe<string | null>; // null: does not apply
  capacitySample?(): { at: number; counts: number[] } | null;
  checkObservations?(tip: string): CheckObservation[];
  candidateCapacity?(): Maybe<boolean>; // production admission; never blocks existing verdicts
  candidateFence?(base:string,tip:string): Maybe<{ok:boolean;reason:string;paths:string[]}>;
  pushCandidate(id: string, tip: string): Maybe<void>; // the candidate ref CI grades
  checks(tip: string): Maybe<[Verdict, string]>;
  recoveryEvidence?(batch: Batch, reason: string): Maybe<RetryEvidence | null>;
  land(members: Member[], tip: string, base: string): Maybe<void>; // CAS main base -> tip; throws if refused
  report(lane: string, head: string, status: Status, reason: string): Maybe<void>;
  mainRed(sha: string): Maybe<boolean>;
  foreignPrs(): Maybe<{ number: number; lane: string }[]>;
  relane(pr: { number: number; lane: string }): Maybe<void>; // close it, keep the branch as a lane
  unclaimed(head: string, base: string): Maybe<string>; // "" when the lane lands on a live claim
}

export interface EngineOptions {
  batchSize?: number;
  retries?: number;
  timeout?: number;
}

export class Engine {
  b: Backend;
  s: State;
  batchSize: number;
  retries: number;
  timeout: number;
  log: string[] = [];

  constructor(backend: Backend, state: State, opts: EngineOptions = {}) {
    this.b = backend;
    this.s = state;
    this.batchSize = opts.batchSize ?? DEFAULT_BATCH;
    this.retries = opts.retries ?? DEFAULT_RETRIES;
    this.timeout = opts.timeout ?? DEFAULT_TIMEOUT;
  }

  // One tick: observe, judge, act. Safe to run again at any moment; the Durable Object runs it
  // from its alarm and from a check-completion event, never two at once (single-threaded).
  async tick(): Promise<State> {
    for (const pr of await this.b.foreignPrs()) {
      await this.b.relane(pr);
      this.log.push(`refused hand-raised PR #${pr.number} -> lane ${pr.lane}`);
    }
    await this.observeLanes();
    await this.retireStaleLanes();
    if (this.s.batch) await this.judgeBatch();
    if (!this.s.batch) await this.startBatch();
    return this.s;
  }

  static final(lane: Lane): boolean {
    if (lane.status === RED) return !lane.judgedOn;
    if (lane.status === CONFLICT) return lane.rejudged >= REJUDGE_LIMIT;
    return false;
  }

  private newLane(name: string, head: string): Lane {
    this.s.seq += 1;
    return {
      name,
      head,
      status: PENDING,
      reason: "",
      attempts: 0,
      seq: this.s.seq,
      judgedOn: "",
      rejudged: 0,
      arrived: this.b.now(),
    };
  }

  async observeLanes(): Promise<void> {
    const heads = await this.b.lanes();
    for (const [name, head] of Object.entries(heads)) {
      if (this.s.retired[name] === head) continue;
      if (name in this.s.retired) delete this.s.retired[name]; // a different head is a new claim
      const lane = this.s.lanes[name];
      if (!lane || lane.head !== head) {
        await this.b.report(name, head, TESTING, "queued: the lane has not judged it yet");
        this.s.lanes[name] = this.newLane(name, head);
      }
    }
    for (const name of Object.keys(this.s.lanes)) {
      if (!(name in heads)) delete this.s.lanes[name]; // branch gone: nothing to prove
    }
    this.s.queued = this.s.queued.map((g) => g.filter((n) => n in this.s.lanes)).filter((g) => g.length);
    const main = await this.b.main();
    let mainGreen: boolean | null = null;
    for (const lane of Object.values(this.s.lanes)) {
      if (lane.judgedOn === main) continue;
      if (!lane.judgedOn && lane.status !== CONFLICT) continue;
      if (lane.status === RED) {
        if (mainGreen === null) mainGreen = !(await this.b.mainRed(main));
        if (!mainGreen) continue;
      } else if (lane.status === CONFLICT) {
        if (lane.rejudged >= REJUDGE_LIMIT) continue; // I4: parked with its reason
      } else {
        continue;
      }
      lane.status = PENDING;
      lane.reason = "main moved; retrying";
      lane.attempts = 0;
    }
  }

  async retireStaleLanes(): Promise<void> {
    const now = this.b.now();
    for (const name of Object.keys(this.s.lanes)) {
      const lane = this.s.lanes[name];
      if (now - lane.arrived < RETIRE_AFTER_MIN || !Engine.final(lane)) continue;
      const reason = `refused: retired after ${Math.round((now - lane.arrived) / 1440)} days, final: ${lane.reason || "no reason recorded"}`;
      this.s.retired[name] = lane.head;
      await this.b.report(name, lane.head, RED, reason);
      delete this.s.lanes[name];
      this.log.push(`retired ${name}: ${reason}`);
    }
  }

  // The verdict on a candidate. A method so a falsifier can replace it and prove I1 can fail.
  async verdict(tip: string): Promise<[Verdict, string]> {
    return await this.b.checks(tip);
  }

  // How a red batch is divided. A method so a falsifier can replace it and prove I5 can fail.
  split(members: Member[]): string[][] {
    const half = Math.floor(members.length / 2);
    return [members.slice(0, half).map((m) => m[0]), members.slice(half).map((m) => m[0])];
  }

  private record(b: Batch, outcome: string, action = "", reason = ""): void {
    const checks = outcome === "main-moved" || outcome === "member-changed" ? [] : this.b.checkObservations?.(b.tip) ?? [];
    this.s.history.push({ batch: b.id, outcome, action, size: b.members.length, observation: observation(b, this.b.now(), outcome, reason), checks });
    if (this.s.history.length > HISTORY_KEEP) this.s.history.splice(0, this.s.history.length - HISTORY_KEEP);
  }

  private requeue(names: string[]): void {
    for (const n of names) {
      const l = this.s.lanes[n];
      if (l && l.status === TESTING) {
        l.status = PENDING;
        l.rejudged = 0;
      }
    }
    if (names.length) this.s.queued.unshift(names);
  }

  async judgeBatch(): Promise<void> {
    const b = this.s.batch;
    if (!b) return;
    const live = b.members.filter((m) => this.s.lanes[m[0]]?.head === m[1]);
    if ((await this.b.main()) !== b.base) {
      this.log.push(`batch ${b.id}: main moved under it; requeued`);
      this.record(b, "main-moved");
      this.requeue(live.map((m) => m[0]));
      this.s.batch = null;
      return;
    }
    if (live.length !== b.members.length) {
      this.log.push(`batch ${b.id}: member changed under test; requeued`);
      this.record(b, "member-changed");
      this.requeue(live.map((m) => m[0]));
      this.s.batch = null;
      return;
    }
    let [verdict, reason] = await this.verdict(b.tip);
    let outcome = "red";
    if (verdict === "pending") {
      // Tail-latency forecasts are computed outside Ring 1.
      if (this.b.now() - b.started <= this.timeout) return;
      verdict = "red";
      reason = `no verdict after ${this.timeout} min`;
      outcome = "timeout";
    }
    if (verdict === "green") {
      // An older in-flight candidate must satisfy the current exact-tree fence too.
      if(this.b.candidateFence){
        const fence=await this.b.candidateFence(b.base,b.tip);
        if(fence.reason==="PATH_MANIFEST_UNVERIFIED"){
          // Do not discard a tested candidate or create redundant CI on a transient read failure.
          this.log.push("PATH_MANIFEST_UNVERIFIED: retain exact tested candidate "+b.id);
          return;
        }
        if(!fence.ok||b.members.length>1){
          this.record(b,"path-fence-hold","requeued",fence.reason||"DEPENDENCY_EVIDENCE_REQUIRED");
          this.requeue(live.map(m=>m[0]));
          this.s.batch=null;
          return;
        }
      }
      try {
        await this.b.land(b.members, b.tip, b.base);
      } catch (e) {
        verdict = "red";
        reason = `land refused: ${(e as Error).message}`;
        outcome = "land-refused";
      }
    }
    if (verdict === "green") {
      for (const [name, head] of b.members) {
        const lane = this.s.lanes[name];
        lane.status = LANDED;
        lane.reason = `landed in ${b.id}`;
        await this.b.report(name, head, LANDED, lane.reason);
        this.s.landed += 1;
      }
      this.log.push(`batch ${b.id}: landed ${b.members.length} lane(s) -> main ${b.tip}`);
      this.record(b, "landed");
      this.s.batch = null;
      return;
    }
    if(b.members.length>1&&this.b.candidateFence){
      // Legacy in-flight multi-patch candidate: do not infer causality from a
      // red composition. Preserve the immutable obligation and do not strike.
      this.s.isolation??={};
      this.s.isolation[b.id]={batch:b,reason,state:"DEPENDENCY_EVIDENCE_REQUIRED",observedAt:this.b.now()};
      for(const [name,head] of b.members){
        const lane=this.s.lanes[name];
        lane.status=ISOLATION_HELD;
        lane.reason="CAUSAL_ISOLATION_REQUIRED: "+b.id;
        await this.b.report(name,head,ISOLATION_HELD,lane.reason);
      }
      this.record(b,"isolation-required","held",reason);
      this.s.batch=null;
      return;
    }
    if (b.members.length === 1) {
      const [name, head] = b.members[0];
      const lane = this.s.lanes[name];
      lane.attempts += 1;
      // A retry consumes a new, exact, independently observed recovery receipt.
      // Timeout, failed promotion, bare red and an ML guess cannot supply it.
      let proof: RetryEvidence | null = null;
      if (outcome === "red" && lane.attempts <= this.retries && this.b.recoveryEvidence) {
        try {
          proof = await this.b.recoveryEvidence(b, reason);
        } catch {
          proof = null; // BLIND is a hold, not a retry or an authority grant
        }
      }
      if (proof && eligibleRetry(proof, b, head, reason, this.b.now(), lane.retryReceipt)) {
        lane.retryReceipt = proof.receipt;
        // A retry goes to the back of the line (engine.py, measured 2026-11-06).
        this.s.seq = Math.max(this.s.seq, ...Object.values(this.s.lanes).map((l) => l.seq)) + 1;
        lane.seq = this.s.seq;
        lane.status = PENDING;
        lane.reason = `retry after: ${reason}`;
        await this.b.report(name, head, TESTING, `retry ${lane.attempts}/${this.retries} queued after red in ${b.id}: ${reason}`);
        this.record(b, outcome, "retried", reason);
      } else {
        lane.status = RED;
        lane.reason = `recovery hold: ${reason}; new causal evidence or corrected source required`;
        if (await this.b.mainRed(b.base)) lane.judgedOn = b.base; // re-judged on a green main (#5618)
        await this.b.report(name, head, RED, lane.reason);
        this.record(b, outcome, "parked", reason);
      }
    } else {
      const halves = this.split(b.members);
      this.s.queued.unshift(...halves);
      for (const n of halves.flat()) this.s.lanes[n].status = PENDING;
      this.log.push(`batch ${b.id}: red, bisected into ${halves.map((h) => h.length).join("+")}`);
      this.record(b, outcome, "bisected", reason);
    }
    this.s.batch = null;
  }

  private async held(lane: Lane, base: string): Promise<boolean> {
    const why = await this.b.unclaimed(lane.head, base);
    if (!why) return false;
    if (lane.reason !== why) {
      lane.reason = why;
      await this.b.report(lane.name, lane.head, RED, why);
    }
    return true;
  }

  async startBatch(): Promise<void> {
    // A saturation hold must precede dequeuing bisection work or creating scratch refs.
    // Existing candidates are still judged by tick(), so completed work can drain.
    if (!Object.values(this.s.lanes).some(l => l.status === PENDING)) return;
    if (this.b.candidateCapacity) {
      let allowed = false;
      try { allowed = await this.b.candidateCapacity(); } catch { /* blind capacity is not permission */ }
      const sample = this.b.capacitySample?.();
      if (sample) {
        this.s.pressureHistory = appendPressure(this.s.pressureHistory, sample);
        // Preserve raw pressure observations for offline analysis.
      }
      if (!allowed) {
        this.log.push("candidate admission held: saturated or unobserved Actions capacity");
        return;
      }
    }
    const base = await this.b.main();
    let names: string[] = [];
    if (this.s.queued.length) {
      names = this.s.queued.shift() as string[]; // bisection halves were admitted with their batch
    } else {
      const pend = Object.values(this.s.lanes)
        .filter((l) => l.status === PENDING)
        .sort((x, y) => x.seq - y.seq);
      // Admission is algebraic; history never changes the authorised ceiling.
      const size = deterministicBatch(pend.length, this.batchSize);
      this.log.push("ring1 deterministic batch size " + size);
      for (const l of pend) {
        if (names.length >= size) break;
        if (l.attempts && names.length) continue; // a suspect runs alone
        if (!(await this.held(l, base))) {
          names.push(l.name);
          if (l.attempts) break;
        }
      }
    }
    names = names.filter((n) => this.s.lanes[n]?.status === PENDING);
    // Previously queued splits are preserved but cannot bypass the current ceiling.
    if(this.b.candidateFence&&names.length>this.batchSize){
      this.s.queued.unshift(names.slice(this.batchSize));
      names=names.slice(0,this.batchSize);
    }
    if (!names.length) return;
    let tip = base;
    const members: Member[] = [];
    for (const n of names) {
      const lane = this.s.lanes[n];
      const onBase = await this.b.rebase(lane.head, base, n);
      if (onBase === null) {
        // Does not apply to MAIN: the only thing CONFLICT may mean.
        lane.rejudged += 1;
        lane.status = CONFLICT;
        lane.reason = `does not rebase onto main ${base.slice(0, 12)}`;
        lane.judgedOn = base;
        await this.b.report(n, lane.head, CONFLICT, lane.reason);
        this.s.conflicts += 1;
        continue;
      }
      if(this.b.candidateFence){
        const fence=await this.b.candidateFence(base,onBase);
        if(!fence.ok){
          const why=fence.reason+(fence.paths.length?": "+fence.paths.join(", "):"");
          // A missing proof is a hold, not a model label or a failure strike.
          if(lane.reason!==why)await this.b.report(n,lane.head,TESTING,why);
          lane.reason=why;
          if(fence.reason==="D1_SEAL_REQUIRED"){
            // Preserve branch custody. Only the sovereign submission door may admit a D1 seal.
            lane.status=RED;lane.judgedOn="";
            await this.b.report(n,lane.head,RED,why);
          }else{
            // A readback failure is not a source verdict. Rejoin the end of the queue.
            lane.seq=++this.s.seq;
          }
          continue;
        }
      }
      const next = tip === base ? onBase : await this.b.rebase(lane.head, tip, n);
      if (next === null) {
        // Applies to main, not after a batch-mate: a batch-order collision, not a conflict.
        this.log.push(`batch: ${n} applies to main ${base.slice(0, 12)} but not after ${tip.slice(0, 12)}; own batch`);
        continue;
      }
      members.push([n, lane.head, next]);
      tip = next;
    }
    if (!members.length) return;
    if(this.b.candidateFence&&members.length>1){
      // Dependency-disjointness has not yet been independently established.
      this.s.queued.unshift(...members.map(m=>[m[0]]));
      this.log.push("SPECULATION_HELD_DEPENDENCY_EVIDENCE_REQUIRED");
      return;
    }
    this.s.candidates += 1;
    const id = `b${this.s.candidates}`;
    await this.b.pushCandidate(id, tip);
    for (const [n, head] of members) {
      this.s.lanes[n].status = TESTING;
      this.s.lanes[n].reason = `testing in ${id}`;
      await this.b.report(n, head, TESTING, `testing in ${id} at ${tip.slice(0, 12)}`);
    }
    this.s.batch = { id, base, tip, members, started: this.b.now() };
    this.log.push(`batch ${id}: ${members.length} lane(s) on ${base.slice(0, 12)} -> candidate ${tip.slice(0, 12)}`);
  }
}
