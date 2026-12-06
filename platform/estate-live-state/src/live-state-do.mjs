import { fold, snapshotHash, eventProblem, keyOf } from "./fold.mjs";
import {
  GENESIS_HASH,
  MAX_ATOMS_PER_ENTITY,
  chainHeartbeatAtom,
  buildSettledReceiptIndex,
  computeIllumination,
  computeLiveness,
  evaluateHeartbeats,
  foldEffectiveAuthority,
  normalizeHeartbeatInput,
  verifyAtomChain,
} from "./heartbeat-engine.mjs";
import { CHALLENGE_TTL_MS, INVITE_TTL_MS, MAX_PASSKEYS, mintChallenge } from "./passkey-auth.mjs";
import {
  admitProvider,
  revokeProvider,
  createObligation,
  claimObligation,
  applyObligation,
  verifyObligation,
  recordCertification,
  listProviders,
  listObligations,
  getObligation,
  getDeliverySummary,
  CERT_PREFIX,
} from "./delivery-artery.mjs";
import {
  intakeInstruction,
  clarifyInstruction,
  verifyScenario,
  bindWorkPacket,
  listActionWatch,
  backfillAdversarial,
  recordActions,
  reportSurfaceCoverage,
  getInstructionCustodySummary,
  INST_PREFIX,
} from "./instruction-custody.mjs";
import { conservationSummary } from "./conservation-trace.mjs";

import { traceEventProblem, conscienceProblem, stampEvent, meaningOf, foldTrace, lineage, canonicalView } from "./trace-spine.mjs";
import { githubReader, prEvents, replayStep, olderStep } from "./trace-github.mjs";
import { recoverCancelledRelease } from "./release-recovery.mjs";
import {
  tick as generaliserTick,
  recordExecution,
  recordVerification,
  pendingVerification,
  selfTest,
  dofDecision,
  DOF_KEY,
  DOF_AUTHORITY,
  VERIFIER,
} from "./generaliser.mjs";
import { solomonDecide } from "./solomon.mjs";
import { tickFailures, tickSilence, historicalFailureBacklog } from "./failure-lifecycle.mjs";
import { certify } from "./certify.mjs";
import { tickIssueAudit, issueAuditReport, intelligenceEvent } from "./issue-audit.mjs";
import { readCmsState, readPublicCms, publishCmsRevision, rollbackCmsRevision } from "./cms-content.mjs";
import SURFACES from "../../../catalog/failure-surfaces.json" with { type: "json" };

const TRACE_EV = "trace:ev:";
const TRACE_HEAD = "trace:head";
const TRACE_BATCH = "trace:batch:";
const TRACE_CURSOR = "trace:cursor";
const TRACE_REPORT = "trace:report";
const TRACE_OLDER = "trace:older";
const TRACE_FITNESS = "trace:fitness";
const TRACE_ATTESTED_COVERAGE = "trace:attested:coverage";
const TRACE_ATTESTED_HEARTBEAT = "trace:attested:heartbeat";
const TRACE_WAKE = "trace:wake-second-home";
const FITNESS_EVERY_MS = 10 * 60 * 1000;
const SECOND_HOME_SILENT_MS = 45 * 60 * 1000;
// Workflows on main whose OIDC identity may write observations (IO publishes its index coverage).
const OBSERVERS = new Set(["gha:chidionyema/idp/.github/workflows/context-index.yml", VERIFIER]);
const TRACE_MAX_BATCH = 500;
const HEAD = "head";
const PREFIX = "k:";
const HB_PREFIX = "hb:";
const PASSKEYS_KEY = "passkeys:v1";
const CHALLENGE_PREFIX = "pk_ch:";
const INVITE_PREFIX = "pk_inv:";
const MAX_BATCH = 100;
const TICK_MS = 30_000; // a hibernating object still tells its readers when a producer has gone silent

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * One object holds the estate's live state. Storage keeps the latest event per key plus a head
 * counter: folding that is equal to folding the whole log, a fact test/fold.test.mjs asserts, so
 * the append-only log never has to grow without bound.
 */
export class EstateLiveStateDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if(pathname==="/release-recovery/tick"&&request.method==="POST"){
      if(this.env.DEPLOYMENT_RING==="staging")return json({state:"REFUSED",reason:"staging cannot dispatch"},403);
      const gh=githubReader({repo:this.env.FLEET_REPO??"chidionyema/idp",appId:this.env.FLEET_GH_APP_ID,privateKeyPem:this.env.FLEET_GH_APP_PEM});
      return json(await recoverCancelledRelease({gh,storage:this.state.storage,deployed:this.env.COMMIT_SHA,now:Date.now()}));
    }
    if (pathname === "/append" && request.method === "POST") return this.append(request);
    if (pathname === "/session-projection" && request.method === "POST") return this.append(request,true);
    if (pathname === "/snapshot" && request.method === "GET") return json(await this.snapshot());
    if (pathname === "/heartbeats" && request.method === "POST") return this.appendHeartbeats(request);
    if (pathname === "/heartbeats" && request.method === "GET") return json(await this.listHeartbeats());
    const hbAtomsMatch = pathname.match(/^\/heartbeats\/([^/]+)\/atoms$/);
    if (hbAtomsMatch && request.method === "GET") {
      return json(await this.getHeartbeatAtoms(decodeURIComponent(hbAtomsMatch[1])));
    }
    if (pathname === "/ws") return this.upgrade(request);
    if (pathname === "/passkey/challenge" && request.method === "POST") return this.passkeyChallenge(request);
    if (pathname === "/passkey/consume" && request.method === "POST") return this.passkeyConsume(request);
    if (pathname === "/passkey/credentials" && request.method === "GET") return this.passkeyList();
    if (pathname === "/passkey/credentials" && request.method === "POST") return this.passkeyEnroll(request);
    if (pathname === "/passkey/register-atomic" && request.method === "POST") return this.passkeyRegisterAtomic(request);
    if (pathname === "/passkey/sign-count" && request.method === "POST") return this.passkeySignCount(request);
    if (pathname === "/passkey/invite" && request.method === "POST") return this.passkeyInviteCreate(request);
    if (pathname === "/passkey/invite/check" && request.method === "POST") return this.passkeyInviteCheck(request);
    if (pathname === "/passkey/invite/consume" && request.method === "POST") return this.passkeyInviteConsume(request);
    if (pathname.startsWith("/delivery/")) return this.handleDelivery(request);
    if (pathname.startsWith("/instructions/")) {
      const res = await this.handleInstructions(request);
      // Founder surface realtime: every accepted change to instruction custody is pushed, so /instructions never shows a stale count.
      if (request.method === "POST" && res.status < 300) this.pushLight("instructions");
      return res;
    }
    if(pathname==="/issue-audit/report"&&request.method==="GET")return json(await issueAuditReport(this.state.storage));
    if(pathname==="/issue-audit/tick"&&request.method==="POST"){
      if(this.issueAuditRunning)return json({status:"running"});
      this.issueAuditRunning=true;
      try{this.issueAuditReaders??=new Map();await tickIssueAudit(this.state.storage,this.env,this.issueAuditReaders);const report=await issueAuditReport(this.state.storage);const event=intelligenceEvent(report,Date.now());const receipt=await this.append(new Request("https://live-state/append",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(event)}));if(!receipt.ok)return receipt;this.pushLight("issue-audit");return json({status:"scanned-step",intelligence_feed:"issue-intelligence:estate"});}
      finally{this.issueAuditRunning=false;}
    }
    if (pathname.startsWith("/trace/")) return this.handleTrace(request);
    if (pathname.startsWith("/cms/")) {
      const res = await this.handleCms(request);
      if (request.method === "POST" && res.status < 300) this.pushLight("cms");
      return res;
    }
    return json({ error: "not found" }, 404);
  }

  async handleCms(request) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/cms/public" && request.method === "GET") {
      const out = await readPublicCms(this.state.storage, url.searchParams.get("site"));
      return out ? json(out) : json({ error: "unknown site" }, 404);
    }
    if (pathname === "/cms/state" && request.method === "GET") {
      const out = await readCmsState(this.state.storage, url.searchParams.get("site"));
      return out ? json(out) : json({ error: "unknown site" }, 404);
    }
    if (pathname === "/cms/publish" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "body is not JSON" }, 400); }
      const out = await publishCmsRevision(this.state.storage, body, Date.now());
      return json(out.ok ? { ok: true, revision: out.revision } : { ok: false, errors: out.errors }, out.status);
    }
    if (pathname === "/cms/rollback" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "body is not JSON" }, 400); }
      const out = await rollbackCmsRevision(this.state.storage, body, Date.now());
      return json(out.ok ? { ok: true, revision: out.revision } : { ok: false, errors: out.errors }, out.status);
    }
    return json({ error: "not found" }, 404);
  }

  // ---------------------------------------------------------------------------- trace spine (#8415)

  async handleTrace(request) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/trace/append" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      const events = Array.isArray(body) ? body : [body];
      if (events.length === 0 || events.length > TRACE_MAX_BATCH) return json({ error: `send 1 to ${TRACE_MAX_BATCH} events` }, 400);
      const out = await this.appendTrace(events);
      return json(out, out.refused.length > 0 ? 422 : 200);
    }
    if (pathname === "/trace/view" && request.method === "GET") {
      const num = (k) => {
        const v = url.searchParams.get(k);
        return v !== null && Number.isFinite(Number(v)) ? Number(v) : undefined;
      };
      return json(await this.traceView({ asOfTx: num("as_of_tx"), asOfValid: num("as_of_valid"), at: num("at") }));
    }
    if (pathname === "/trace/entity" && request.method === "GET") {
      const id = url.searchParams.get("id") ?? "";
      // Exact attempt lookup is independent of the last-200 lineage display and its graph size.
      if(url.searchParams.has("failure_attempt")){
        const attempt=url.searchParams.get("failure_attempt");
        if(!/^run:[1-9][0-9]*$/.test(id)||!/^([1-9][0-9]*)$/.test(attempt))return json({error:"invalid failure identity"},400);
        const e=await this.state.storage.get(TRACE_EV+"gh:"+id+":"+attempt+":failed");
        if(!e)return json({error:"failure observation not found"},404);
        if(e.kind!=="workflow.failed"||e.entity!==id||e.id!=="gh:"+id+":"+attempt+":failed")return json({error:"failure observation identity mismatch"},409);
        return json({entity:id,steps:[e]});
      }
      const { events } = await this.traceEvents();
      const l = lineage(events, id, Date.now());
      return l ? json(l) : json({ error: `no entity '${id.slice(0, 80)}' in the spine` }, 404);
    }
    if (pathname === "/trace/tick" && request.method === "POST") return json(await this.traceTick());
    if (pathname === "/trace/attest" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      const out = await this.traceAttest(body);
      return json(out.body, out.status);
    }
    if (pathname === "/trace/certificate" && request.method === "GET") {
      const { events } = await this.traceEvents();
      const c = await this.certificate(events, foldTrace(events, Date.now()));
      // Public: counts and verdicts only, no evidence text, no entity names.
      return json({ computed_at: c.computed_at, certified: c.certified, failing: c.failing, denominator: c.denominator, predicates: c.predicates.map(({ id, value, target, status }) => ({ id, value, target, status })) });
    }
    if (pathname === "/trace/pending" && request.method === "GET") return json({ pending: await pendingVerification(this.state.storage) });
    if (pathname === "/trace/fitness" && request.method === "GET") return json(await this.traceFitness(true));
    if (pathname === "/trace/export" && request.method === "GET") {
      const after = url.searchParams.get("after") ?? "";
      const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get("limit") ?? 1000) || 1000));
      const all = [...(await this.state.storage.list({ prefix: TRACE_EV })).entries()].filter(([k]) => k > `${TRACE_EV}${after}`);
      const page = all.slice(0, limit).map(([, v]) => v);
      const batches = after === "" ? Object.fromEntries([...(await this.state.storage.list({ prefix: TRACE_BATCH }))].map(([k, v]) => [k.slice(TRACE_BATCH.length), v])) : undefined;
      return json({ records: page, next: all.length > limit ? page[page.length - 1].id : null, batches, head: (await this.state.storage.get(TRACE_HEAD)) ?? 0 });
    }
    if (pathname === "/trace/restore" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      return json(await this.traceRestore(body));
    }
    return json({ error: "not found" }, 404);
  }

  /** Admit a batch: all-or-nothing on malformed events; same id + same meaning is a no-op, a different meaning is a conflict. */
  async appendTrace(events) {
    const refused = events.map((e, i) => ({ i, problem: traceEventProblem(e) })).filter((r) => r.problem !== null);
    if (refused.length > 0) return { accepted: 0, duplicates: 0, conflicts: [], refused };
    // Conscience: a retraction must name a claim in the record, made by the same source.
    for (let i = 0; i < events.length; i++) {
      const targets = {};
      for (const l of events[i].links ?? []) if (l.rel === "supersedes") targets[l.to] = await this.state.storage.get(`${TRACE_EV}${l.to}`);
      const problem = conscienceProblem(events[i], targets);
      if (problem) refused.push({ i, problem });
    }
    if (refused.length > 0) return { accepted: 0, duplicates: 0, conflicts: [], refused };
    const ingested = Date.now();
    let accepted = 0;
    let duplicates = 0;
    const conflicts = [];
    let batch = 0;
    await this.state.storage.transaction(async (txn) => {
      batch = ((await txn.get(TRACE_HEAD)) ?? 0) + 1;
      const committed = Date.now();
      for (const e of events) {
        const prev = await txn.get(`${TRACE_EV}${e.id}`);
        if (prev) {
          if (meaningOf(prev) === meaningOf(e)) duplicates += 1;
          else conflicts.push(e.id);
          continue;
        }
        await txn.put(`${TRACE_EV}${e.id}`, stampEvent(e, ingested, committed, batch));
        accepted += 1;
      }
      if (accepted > 0) {
        await txn.put(TRACE_HEAD, batch);
        await txn.put(`${TRACE_BATCH}${batch}`, { committed, projected: null, sockets: 0 });
      }
    });
    if (accepted > 0) {
      this._trace = null;
      await this.projectTrace(batch);
    }
    return { accepted, duplicates, conflicts, refused: [], batch: accepted > 0 ? batch : null };
  }

  /** Push the batch to every open view; the projection time is stamped only when a view received it. */
  async projectTrace(batch) {
    const sockets = this.state.getWebSockets();
    if (sockets.length === 0) return;
    const payload = JSON.stringify({ type: "trace", batch });
    let sent = 0;
    for (const ws of sockets) {
      try {
        ws.send(payload);
        sent += 1;
      } catch {
        /* a dead socket costs that socket */
      }
    }
    if (sent > 0) {
      const key = `${TRACE_BATCH}${batch}`;
      const b = (await this.state.storage.get(key)) ?? {};
      await this.state.storage.put(key, { ...b, projected: Date.now(), sockets: sent });
    }
  }

  async traceEvents() {
    const head = (await this.state.storage.get(TRACE_HEAD)) ?? 0;
    if (this._trace && this._trace.head === head) return this._trace;
    const evs = await this.state.storage.list({ prefix: TRACE_EV });
    const batches = await this.state.storage.list({ prefix: TRACE_BATCH });
    const projections = {};
    for (const [k, v] of batches) if (typeof v?.projected === "number") projections[Number(k.slice(TRACE_BATCH.length))] = v.projected;
    this._trace = { head, events: [...evs.values()], projections };
    return this._trace;
  }

  async traceView({ asOfTx, asOfValid, at } = {}) {
    const { head, events, projections } = await this.traceEvents();
    const view = foldTrace(events, at ?? Date.now(), { asOfTx, asOfValid, projections });
    const report = (await this.state.storage.get(TRACE_REPORT)) ?? null;
    const fitness = (await this.state.storage.get(TRACE_FITNESS)) ?? null;
    const dof = dofDecision(await this.state.storage.get(DOF_KEY), Date.now());
    return { ...view, head, generaliser: report, fitness, dof, certificate: await this.certificate(events, view), view_sha256: await sha256(canonicalView(view)) };
  }

  async certificate(events, view) {
    // A source string in shared ingestion or a restored export is not an OIDC attestation.
    // Only the verified observer path can set these separate custody pointers.
    const cov = await this.state.storage.get(TRACE_ATTESTED_COVERAGE);
    const home = await this.state.storage.get(TRACE_ATTESTED_HEARTBEAT);
    return certify({ events, surfaces: SURFACES.surfaces,
      coverage: cov ? { ...cov.value, at_ms: cov.t.committed } : null,
      invariant: view.invariant, secondHomeLastMs: home?.t.committed ?? null, nowMs: Date.now() });
  }

  /** Records exported by /trace/export, restored verbatim: the second home's copy comes back. */
  async traceRestore(body) {
    const records = Array.isArray(body?.records) ? body.records : [];
    let restored = 0;
    let present = 0;
    const conflicts = [];
    const refused = [];
    for (const r of records) {
      const problem = traceEventProblem(r) ?? (Number.isFinite(r?.t?.ingested) && Number.isFinite(r?.t?.committed) && Number.isInteger(r?.batch) ? null : "not an exported record");
      if (problem) {
        refused.push({ id: r?.id ?? null, problem });
        continue;
      }
      const prev = await this.state.storage.get(`${TRACE_EV}${r.id}`);
      if (prev) {
        if (meaningOf(prev) === meaningOf(r)) present += 1;
        else conflicts.push(r.id);
        continue;
      }
      await this.state.storage.put(`${TRACE_EV}${r.id}`, r);
      restored += 1;
    }
    for (const [b, v] of Object.entries(body?.batches ?? {})) {
      if (!(await this.state.storage.get(`${TRACE_BATCH}${b}`))) await this.state.storage.put(`${TRACE_BATCH}${b}`, v);
    }
    const maxBatch = records.reduce((m, r) => (Number.isInteger(r?.batch) ? Math.max(m, r.batch) : m), 0);
    const head = (await this.state.storage.get(TRACE_HEAD)) ?? 0;
    if (maxBatch > head) await this.state.storage.put(TRACE_HEAD, maxBatch);
    this._trace = null;
    return { restored, present, conflicts, refused };
  }

  /** Attestations from GitHub OIDC identities (index.mjs verified the token; this checks roles). */
  async traceAttest({ identity, claims, body }) {
    const now = Date.now();
    const type = String(body?.type ?? "");
    let out;
    if (type === "dof.lease") {
      if (identity !== DOF_AUTHORITY) return { status: 403, body: { error: `only ${DOF_AUTHORITY} attests the DoF lease` } };
      const rec = { identity, run_id: String(claims?.run_id ?? ""), received_at_ms: now, lease: body?.lease ?? null };
      await this.state.storage.put(DOF_KEY, rec);
      const d = dofDecision(rec, now);
      out = { status: 200, body: { dof: d, events: [{ id: `dof:lease:${rec.run_id}:${now}`, source: "dof-gate", kind: "dof.lease", entity: "dof:lease", t: { occurred: now, observed: now }, value: { mode: d.mode, reason: d.reason ?? null, run_id: rec.run_id } }] } };
    } else if (type === "execution") {
      out = await recordExecution(this.state.storage, { identity, claims, body }, now);
    } else if (type === "verification") {
      out = await recordVerification(this.state.storage, { identity, body }, now);
    } else if (type === "observation") {
      if (!OBSERVERS.has(identity)) return { status: 403, body: { error: `${identity} is not an admitted observer` } };
      const evs = (Array.isArray(body?.events) ? body.events : []).map((e) => ({ ...e, source: identity.split("/").pop().replace(/\.ya?ml$/, "") }));
      if (evs.some(e => ["coverage.check", "watchdog.gha"].includes(e.kind)) &&
          identity !== VERIFIER) return { status: 403, body: { error: "only the second home attests certification coverage and heartbeat" } };
      out = { status: 200, body: { events: evs } };
    } else {
      return { status: 422, body: { error: `unknown attestation type '${type.slice(0, 40)}'` } };
    }
    const evs = out.body?.events ?? [];
    if (evs.length > 0) {
      const a = await this.appendTrace(evs);
      out.body.appended = a.accepted;
      if (a.refused.length > 0) return { status: 422, body: { ...out.body, refused: a.refused } };
      if (a.conflicts.length > 0 || a.accepted + a.duplicates !== evs.length) {
        return { status: 409, body: { error: "attestation custody conflict", conflicts: a.conflicts } };
      }
      if (type === "observation" && identity === VERIFIER) {
        await this.state.storage.transaction(async txn => {
          for (const e of evs) {
            const key = e.kind === "coverage.check" ? TRACE_ATTESTED_COVERAGE :
              e.kind === "watchdog.gha" ? TRACE_ATTESTED_HEARTBEAT : null;
            if (!key) continue;
            const record = await txn.get(`${TRACE_EV}${e.id}`);
            if (!record || meaningOf(record) !== meaningOf(e)) continue;
            const previous = await txn.get(key);
            // Replaying an old attestation cannot extend its freshness or displace a newer one.
            if (!previous || record.t.committed > previous.t.committed) await txn.put(key, record);
          }
        });
      }
    }
    return out;
  }

  /** The edge watchdog: the real loop code against a canary world, and the second home's pulse. */
  async traceFitness(force = false) {
    const now = Date.now();
    const prev = await this.state.storage.get(TRACE_FITNESS);
    if (!force && prev && now - prev.at_ms < FITNESS_EVERY_MS) return prev;
    const steps = await (this.selfTestImpl ?? selfTest)(now);
    const heartbeat = await this.state.storage.get(TRACE_ATTESTED_HEARTBEAT);
    const lastGha = heartbeat?.t.committed ?? 0;
    const rec = {
      at_ms: now,
      ok: steps.every(([, ok]) => ok),
      steps: steps.map(([name, ok]) => ({ name, ok })),
      second_home_last_ms: lastGha || null,
      second_home_silent: !lastGha || now - lastGha > SECOND_HOME_SILENT_MS,
    };
    await this.state.storage.put(TRACE_FITNESS, rec);
    return rec;
  }

  /** The edge clock's minute: GitHub's live state, one replay page, one Generaliser tick. */
  async persistFailureObservations(events) {
    let accepted=0,existing=0;
    // Multi-get is bounded below the Durable Object storage key limit. Previously
    // captured rich legacy records are immutable and remain valid observations.
    for(let i=0;i<events.length;i+=64){
      const batch=events.slice(i,i+64);
      const prior=new Map(await Promise.all(batch.map(async e=>[TRACE_EV+e.id,await this.state.storage.get(TRACE_EV+e.id)])));
      const fresh=[];
      for(const e of batch){
        const p=prior.get(TRACE_EV+e.id);
        if(!p)fresh.push(e);
        else if(p.id===e.id&&p.entity===e.entity&&p.kind===e.kind&&p.source===e.source)existing++;
        else throw Error("observation identity collision: "+e.id);
      }
      if(fresh.length){
        const out=await this.appendTrace(fresh);
        if(out.refused.length||out.conflicts.length||out.accepted+out.duplicates!==fresh.length)throw Error("observation append incomplete");
        accepted+=out.accepted;existing+=out.duplicates;
      }
    }
    return {accepted,existing,total:events.length};
  }

  async traceTick() {
    const started = Date.now();
    const gh = githubReader({
      repo: this.env?.FLEET_REPO ?? "chidionyema/idp",
      appId: this.env?.FLEET_GH_APP_ID,
      privateKeyPem: this.env?.FLEET_GH_APP_PEM,
    });
    const report = { at_ms: started, errors: [] };
    const events = [];
    let prs = [];
    if (!gh) {
      report.errors.push("GitHub App not provisioned (FLEET_GH_APP_ID, FLEET_GH_APP_PEM)");
    } else {
      const open = await gh.openPrs();
      if (open.ok) {
        prs = open.data ?? [];
        for (const pr of prs) events.push(...prEvents(pr, Date.now(), "github-live"));
      } else report.errors.push(`open pull requests: ${open.error}`);
      const cursor = (await this.state.storage.get(TRACE_CURSOR)) ?? null;
      const step = await replayStep(gh, cursor, Date.now());
      if (step.error) report.errors.push(`replay ${cursor?.day ?? "start"}: ${step.error}`);
      events.push(...step.events);
      await this.state.storage.put(TRACE_CURSOR, step.cursor);
      report.replay = step.cursor;
      if (step.cursor?.done) {
        const older = await olderStep(gh, (await this.state.storage.get(TRACE_OLDER)) ?? null, Date.now());
        if (older.error) report.errors.push(`history: ${older.error}`);
        events.push(...older.events);
        if (older.older) await this.state.storage.put(TRACE_OLDER, older.older);
        report.history = older.older;
      }
    }
    let gated = null;
    try {
      gated = (await this.traceView()).model?.gated?.p95 ?? null;
    } catch {
      gated = null;
    }
    const g = await generaliserTick({ storage: this.state.storage, gh, prs, nowMs: Date.now(), p90Ms: gated });
    events.push(...g.events);
    report.loop = g.report;
    // G2, the mandatory failure lifecycle: every failed gate run gets D, C, R and O.
    const since = (await this.state.storage.get("g2:since")) ?? Date.now() - 2 * 86_400_000;
    const f = await tickFailures({ storage: this.state.storage, gh, nowMs: Date.now(), sinceMs: since, surfaces: SURFACES.surfaces,
      capture: (rows)=>this.persistFailureObservations(rows),
      backlog: historicalFailureBacklog((await this.traceEvents()).events),
      readInvestigation: (id)=>this.state.storage.get(`${TRACE_EV}${id}`),
      commitLifecycle: async(rows)=>{
        // A replay after a crash must not mark a conflicting record as a success.
        const out=await this.appendTrace(rows);
        if(out.refused.length||out.conflicts.length||out.accepted+out.duplicates!==rows.length)throw Error("lifecycle append incomplete");
      }
    });
    events.push(...f.events);
    report.failures = f.report;
    // G3: producers silent past their own interval (or already BLIND) are failures too.
    const snap = await this.snapshot();
    const nowS = Date.now();
    const stale = Object.entries(snap.subjects ?? {})
      .filter(([, x]) => x.status === "BLIND" || (Number.isFinite(x.ts) && Number.isFinite(x.interval_s) && nowS - x.ts > 2 * x.interval_s * 1000))
      .map(([key, x]) => ({ key, ts: x.ts, interval_s: x.interval_s }));
    const silence = await tickSilence({ storage: this.state.storage, stale, nowMs: nowS });
    events.push(...silence.events);
    report.silence = silence.report;
    // The edge watchdog runs every FITNESS_EVERY_MS; when the second home is silent, or the DoF
    // lease or a verification it owes is overdue, the edge wakes it (Solomon S6, its own rule).
    const fit = await this.traceFitness(false);
    if (!fit.ok) {
      events.push({ id: `wd:edge:${fit.at_ms}`, source: "watchdog-edge", kind: "watchdog.failed", entity: "watchdog:edge", t: { occurred: fit.at_ms, observed: fit.at_ms }, consequential: true, evidence: `edge self-test failed: ${fit.steps.filter((x) => !x.ok).map((x) => x.name).join(", ")}` });
    }
    const dof = dofDecision(await this.state.storage.get(DOF_KEY), Date.now());
    const owed = (await pendingVerification(this.state.storage)).length;
    const lastWake = (await this.state.storage.get(TRACE_WAKE)) ?? 0;
    if ((fit.second_home_silent || dof.mode === "unknown" || owed > 0) && Date.now() - lastWake > 30 * 60 * 1000 && gh) {
      const d = solomonDecide({ kind: "edge", principal: "edge:watchdog" }, { name: "github.workflow.dispatch", tier: 1 }, "chidionyema/idp/.github/workflows/estate-live-state-release.yml");
      const r = d.allow ? await gh.dispatchWorkflow("estate-live-state-release.yml") : { ok: false, error: d.reason };
      await this.state.storage.put(TRACE_WAKE, Date.now());
      report.second_home_wake = r.ok ? "requested" : r.error;
      if (!r.ok) {
        const now = Date.now();
        events.push({ id: `wd:edge:wake-refused:${Math.floor(now / 3_600_000)}`, source: "watchdog-edge", kind: "watchdog.wake_refused", entity: "watchdog:gha", t: { occurred: now, observed: now }, consequential: true, evidence: `waking the second home: ${r.error}` });
      }
    }
    report.fitness = { ok: fit.ok, second_home_silent: fit.second_home_silent };
    let appended = { accepted: 0 };
    for (let i = 0; i < events.length; i += TRACE_MAX_BATCH) {
      const out = await this.appendTrace(events.slice(i, i + TRACE_MAX_BATCH));
      appended = { accepted: (appended.accepted ?? 0) + out.accepted };
      if (out.refused.length) report.errors.push(`refused ${out.refused.length}: ${out.refused[0].problem}`);
    }
    report.appended = appended.accepted;
    report.took_ms = Date.now() - started;
    await this.state.storage.put(TRACE_REPORT, report);
    return report;
  }

  async _mirrorInstructionSummary() {
    const summary = await getInstructionCustodySummary(this.state.storage, Date.now());
    const ev = {
      source: "instruction-custody",
      kind: "instruction-custody",
      subject: "summary",
      ts: Date.now(),
      interval_s: 3600,
      status: "DIRECT",
      value: {
        verdict: summary.verdict,
        estate_wide_certified: summary.estate_wide_certified,
        instructions_total: summary.instructions_total,
        instructions_verified: summary.instructions_verified,
        instructions_needing_clarification: summary.instructions_needing_clarification,
        scenarios_total: summary.scenarios_total,
        scenarios_verified: summary.scenarios_verified,
        missing_production_checks: summary.missing_production_checks,
        surfaces_enforced: summary.surfaces_enforced,
        surfaces_total: summary.surfaces_total,
        unresolved_source_coverage: summary.unresolved_source_coverage,
      },
      evidence: `instructions:${summary.instructions_total}:verified:${summary.scenarios_verified}/${summary.scenarios_total}`,
    };
    await this.state.storage.transaction(async (txn) => {
      const head = ((await txn.get(HEAD)) ?? 0) + 1;
      await txn.put(`${PREFIX}${keyOf(ev)}`, { ...ev, seq: head });
      await txn.put(HEAD, head);
    });
    await this.broadcast("event");
  }

  /** Custody is a writer into the spine: captured and compiled, linked to its obligation when named. */
  async traceInstruction(rec, body) {
    const now = Date.now();
    const created = typeof rec.created_at_ms === "number" ? rec.created_at_ms : now;
    const spoken = typeof body?.occurred_at_ms === "number" && body.occurred_at_ms <= created ? body.occurred_at_ms : created;
    const ent = `inst:${rec.instruction_id}`;
    const issue = Number(body?.obligation ?? body?.issue);
    const links = Number.isInteger(issue) && issue > 0 ? [{ rel: "part_of", to: `issue:${issue}` }] : undefined;
    const surface = String(rec.surface ?? "unknown").slice(0, 40);
    await this.appendTrace([
      { id: `inst:${rec.instruction_id}:captured`, source: "instruction-custody", kind: "instruction.captured", entity: ent, stage: "captured", t: { occurred: spoken, observed: created }, ...(links ? { links } : {}), value: { surface, occurred_known: spoken !== created } },
      { id: `inst:${rec.instruction_id}:compiled`, source: "instruction-custody", kind: "instruction.compiled", entity: ent, stage: "compiled", t: { occurred: created, observed: created }, value: { scenarios: Array.isArray(rec.scenarios) ? rec.scenarios.length : 0 } },
    ]);
  }

  async handleInstructions(request) {
    const { pathname } = new URL(request.url);
    const method = request.method;
    const readJson = async () => {
      try {
        return { ok: true, body: await request.json() };
      } catch {
        return { ok: false, res: json({ error: "body is not JSON" }, 400) };
      }
    };

    if (pathname === "/instructions/summary" && method === "GET") {
      const summary = await getInstructionCustodySummary(this.state.storage, Date.now());
      // Conservation of intent (#9172): every requirement traced to a scenario and a criterion that can fail, read back from the same records.
      const all = [...(await this.state.storage.list({ prefix: INST_PREFIX })).values()];
      return json({ ...summary, conservation: conservationSummary(all) }, 200);
    }
    if (pathname === "/instructions/intake" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await intakeInstruction(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorInstructionSummary();
      if (out.status === 201 && out.body?.instruction?.instruction_id) await this.traceInstruction(out.body.instruction, parsed.body);
      return json(out.body, out.status);
    }
    if (pathname === "/instructions/coverage" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await reportSurfaceCoverage(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    if (pathname === "/instructions/adversarial-backfill" && method === "POST") {
      const out = await backfillAdversarial(this.state.storage, Date.now());
      if (out.body.instructions_changed > 0) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    if (pathname === "/instructions/action-watch" && method === "GET") {
      return json({ watch: await listActionWatch(this.state.storage, 5) }, 200);
    }
    if (pathname === "/instructions/actions" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await recordActions(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    if (pathname === "/instructions/work-packet" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await bindWorkPacket(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    const clarifyMatch = pathname.match(/^\/instructions\/([^/]+)\/clarify$/);
    if (clarifyMatch && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await clarifyInstruction(
        this.state.storage,
        decodeURIComponent(clarifyMatch[1]),
        parsed.body,
        Date.now(),
      );
      if (out.status < 300) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    const verifyMatch = pathname.match(/^\/instructions\/([^/]+)\/scenarios\/([^/]+)\/verify$/);
    if (verifyMatch && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await verifyScenario(
        this.state.storage,
        decodeURIComponent(verifyMatch[1]),
        decodeURIComponent(verifyMatch[2]),
        parsed.body,
        Date.now(),
      );
      if (out.status < 300) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    return json({ error: "not found" }, 404);
  }

  async _mirrorDeliverySummary() {
    const summary = await getDeliverySummary(this.state.storage, Date.now());
    const ev = {
      source: "delivery-artery",
      kind: "delivery",
      subject: "artery",
      ts: Date.now(),
      interval_s: 3600,
      status: "DIRECT",
      value: {
        verdict: summary.verdict,
        certified: summary.certified,
        obligations_total: summary.obligations_total,
        transport_ack_only_count: summary.transport_ack_only_count,
        operational_yield_verified_count: summary.operational_yield_verified_count,
        total_failovers: summary.total_failovers,
        total_replays: summary.total_replays,
        total_duplicate_suppressions: summary.total_duplicate_suppressions,
        providers_active: summary.providers.active,
        providers_revoked: summary.providers.revoked,
        stage_counts: summary.stage_counts,
        latest_run_id: summary.latest_certification?.run_id ?? null,
        latest_receipt_sha256: summary.latest_certification?.receipt_sha256 ?? null,
      },
      evidence: summary.latest_certification?.receipt_sha256 ?? "delivery-artery-live",
    };
    await this.state.storage.transaction(async (txn) => {
      const head = ((await txn.get(HEAD)) ?? 0) + 1;
      await txn.put(`${PREFIX}${keyOf(ev)}`, { ...ev, seq: head });
      await txn.put(HEAD, head);
    });
    await this.broadcast("event");
  }

  async handleDelivery(request) {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;
    const method = request.method;
    const readJson = async () => {
      try {
        return { ok: true, body: await request.json() };
      } catch {
        return { ok: false, res: json({ error: "body is not JSON" }, 400) };
      }
    };

    if (pathname === "/delivery/summary" && method === "GET") {
      return json(await getDeliverySummary(this.state.storage, Date.now()), 200);
    }
    if (pathname === "/delivery/providers" && method === "GET") {
      return json(await listProviders(this.state.storage), 200);
    }
    if (pathname === "/delivery/providers/admit" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await admitProvider(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorDeliverySummary();
      return json(out.body, out.status);
    }
    const revokeMatch = pathname.match(/^\/delivery\/providers\/([^/]+)\/revoke$/);
    if (revokeMatch && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await revokeProvider(
        this.state.storage,
        decodeURIComponent(revokeMatch[1]),
        parsed.body,
        Date.now(),
      );
      if (out.status < 300) await this._mirrorDeliverySummary();
      return json(out.body, out.status);
    }
    if (pathname === "/delivery/obligations" && method === "GET") {
      return json(
        await listObligations(this.state.storage, Object.fromEntries(searchParams.entries()), Date.now()),
        200,
      );
    }
    if (pathname === "/delivery/obligations" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await createObligation(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorDeliverySummary();
      return json(out.body, out.status);
    }
    const oblMatch = pathname.match(/^\/delivery\/obligations\/([^/]+)(?:\/(claim|apply|verify))?$/);
    if (oblMatch) {
      const oblId = decodeURIComponent(oblMatch[1]);
      const action = oblMatch[2] || "";
      if (!action && method === "GET") {
        const out = await getObligation(this.state.storage, oblId, Date.now());
        return json(out.body, out.status);
      }
      if (action && method === "POST") {
        const parsed = await readJson();
        if (!parsed.ok) return parsed.res;
        let out;
        if (action === "claim") out = await claimObligation(this.state.storage, oblId, parsed.body, Date.now());
        else if (action === "apply") out = await applyObligation(this.state.storage, oblId, parsed.body, Date.now());
        else if (action === "verify") out = await verifyObligation(this.state.storage, oblId, parsed.body, Date.now());
        if (out && out.status < 300) await this._mirrorDeliverySummary();
        return json(out.body, out.status);
      }
      return json({ error: "method not allowed" }, 405);
    }
    if (pathname === "/delivery/certifications" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await recordCertification(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorDeliverySummary();
      return json(out.body, out.status);
    }
    return json({ error: "not found" }, 404);
  }

  async passkeyChallenge(request) {
    let body = {};
    try {
      body = await request.json();
    } catch {
      /* default kind */
    }
    const kind = body?.kind === "register" ? "register" : "login";
    const challenge = mintChallenge();
    const now = Date.now();
    const expiresAt = now + CHALLENGE_TTL_MS;
    await this.state.storage.put(`${CHALLENGE_PREFIX}${challenge}`, {
      challenge,
      kind,
      created_at: now,
      expires_at: expiresAt,
      consumed: false,
    });
    return json({ challenge, kind, expires_at: expiresAt }, 200);
  }

  async passkeyConsume(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "body is not JSON" }, 400);
    }
    const challenge = typeof body?.challenge === "string" ? body.challenge : "";
    const kind = body?.kind === "register" ? "register" : "login";
    if (!challenge) return json({ ok: false, error: "challenge required" }, 400);
    const key = `${CHALLENGE_PREFIX}${challenge}`;
    const now = Date.now();
    let result = { ok: false, error: "challenge invalid or expired" };
    await this.state.storage.transaction(async (txn) => {
      const rec = await txn.get(key);
      if (!rec || rec.consumed || rec.kind !== kind || typeof rec.expires_at !== "number" || rec.expires_at < now) {
        return;
      }
      if (typeof txn.delete === "function") {
        await txn.delete(key);
      } else {
        await txn.put(key, { ...rec, consumed: true });
      }
      result = { ok: true };
    });
    return json(result, result.ok ? 200 : 401);
  }

  async passkeyList() {
    const list = (await this.state.storage.get(PASSKEYS_KEY)) ?? [];
    return json({ credentials: Array.isArray(list) ? list : [] }, 200);
  }

  async passkeyEnroll(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const { credentialId, publicKeySpki, rpId, label } = body ?? {};
    if (typeof credentialId !== "string" || typeof publicKeySpki !== "string" || typeof rpId !== "string") {
      return json({ error: "credentialId, publicKeySpki, and rpId required" }, 400);
    }
    let outcome = null;
    await this.state.storage.transaction(async (txn) => {
      const list = (await txn.get(PASSKEYS_KEY)) ?? [];
      if (list.some((c) => c.credentialId === credentialId)) {
        outcome = { status: 409, body: { error: "credential already enrolled" } };
        return;
      }
      if (list.length >= MAX_PASSKEYS) {
        outcome = { status: 429, body: { error: `max ${MAX_PASSKEYS} founder passkeys enrolled` } };
        return;
      }
      const next = {
        credentialId,
        publicKeySpki,
        rpId,
        label: String(label ?? "Founder Passkey").slice(0, 80),
        signCount: 0,
        created_at: new Date().toISOString(),
        last_used_at: null,
      };
      list.push(next);
      await txn.put(PASSKEYS_KEY, list);
      outcome = { status: 201, body: { ok: true, credentialId, count: list.length } };
    });
    return json(outcome.body, outcome.status);
  }

  // Registration is one transaction: a rejected registration spends neither nonce.
  async passkeyRegisterAtomic(request) {
    let body;
    try { body = await request.json(); } catch { return json({ error: "body is not JSON" }, 400); }
    const { credentialId, publicKeySpki, rpId, label, challenge, invite, requireInvite } = body ?? {};
    if (typeof credentialId !== "string" || !credentialId || typeof publicKeySpki !== "string" || !publicKeySpki || typeof rpId !== "string" || !rpId || typeof challenge !== "string" || !challenge || typeof requireInvite !== "boolean") {
      return json({ error: "invalid registration fields" }, 400);
    }
    if (requireInvite && (typeof invite !== "string" || !invite)) return json({ error: "invite required" }, 401);
    const ck = CHALLENGE_PREFIX + challenge;
    const ik = requireInvite ? INVITE_PREFIX + invite : null;
    const outcome = await this.state.storage.transaction(async (txn) => {
      const now = Date.now();
      const ch = await txn.get(ck);
      if (!ch || ch.consumed || ch.kind !== "register" || !Number.isFinite(ch.expires_at) || ch.expires_at <= now) {
        return { status: 401, body: { error: "registration challenge invalid or expired" } };
      }
      const inv = ik ? await txn.get(ik) : null;
      if (ik && (!inv || inv.consumed || !Number.isFinite(inv.expires_at) || inv.expires_at <= now)) {
        return { status: 401, body: { error: "invite invalid or expired" } };
      }
      const list = (await txn.get(PASSKEYS_KEY)) ?? [];
      if (list.some((c) => c.credentialId === credentialId)) return { status: 409, body: { error: "credential already enrolled" } };
      if (list.length >= MAX_PASSKEYS) return { status: 429, body: { error: "max " + MAX_PASSKEYS + " founder passkeys enrolled" } };
      const next = { credentialId, publicKeySpki, rpId, label: String(label ?? "Founder Passkey").slice(0, 80), signCount: 0, created_at: new Date(now).toISOString(), last_used_at: null };
      await txn.put(PASSKEYS_KEY, [...list, next]);
      if (typeof txn.delete === "function") {
        await txn.delete(ck);
        if (ik) await txn.delete(ik);
      } else {
        await txn.put(ck, { ...ch, consumed: true });
        if (ik) await txn.put(ik, { ...inv, consumed: true });
      }
      return { status: 201, body: { ok: true, credentialId, count: list.length + 1 } };
    });
    return json(outcome.body, outcome.status);
  }

  async passkeyInviteCreate(request) {
    let body = {};
    try { body = await request.json(); } catch { /* optional */ }
    const invite = mintChallenge();
    const now = Date.now();
    const expiresAt = now + INVITE_TTL_MS;
    await this.state.storage.put(`${INVITE_PREFIX}${invite}`, {
      invite,
      label: String(body?.label ?? "Founder Apple Passkey").slice(0, 80),
      created_at: now,
      expires_at: expiresAt,
      consumed: false,
    });
    return json({ invite, expires_at: expiresAt }, 201);
  }

  async passkeyInviteCheck(request) {
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "body is not JSON" }, 400); }
    const invite = typeof body?.invite === "string" ? body.invite.trim() : "";
    if (!invite) return json({ ok: false, error: "invite required" }, 400);
    const rec = await this.state.storage.get(`${INVITE_PREFIX}${invite}`);
    const now = Date.now();
    if (!rec || rec.consumed || typeof rec.expires_at !== "number" || rec.expires_at < now) {
      return json({ ok: false, error: "invite invalid or expired" }, 401);
    }
    return json({ ok: true, label: rec.label, expires_at: rec.expires_at }, 200);
  }

  async passkeyInviteConsume(request) {
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "body is not JSON" }, 400); }
    const invite = typeof body?.invite === "string" ? body.invite.trim() : "";
    if (!invite) return json({ ok: false, error: "invite required" }, 400);
    const key = `${INVITE_PREFIX}${invite}`;
    const now = Date.now();
    let result = { ok: false, error: "invite invalid or expired" };
    await this.state.storage.transaction(async (txn) => {
      const rec = await txn.get(key);
      if (!rec || rec.consumed || typeof rec.expires_at !== "number" || rec.expires_at < now) return;
      if (typeof txn.delete === "function") await txn.delete(key);
      else await txn.put(key, { ...rec, consumed: true });
      result = { ok: true, label: rec.label };
    });
    return json(result, result.ok ? 200 : 401);
  }

  async passkeySignCount(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const { credentialId, signCount } = body ?? {};
    if (typeof credentialId !== "string" || typeof signCount !== "number") {
      return json({ error: "credentialId and signCount required" }, 400);
    }
    await this.state.storage.transaction(async (txn) => {
      const list = (await txn.get(PASSKEYS_KEY)) ?? [];
      const idx = list.findIndex((c) => c.credentialId === credentialId);
      if (idx < 0) return;
      list[idx] = { ...list[idx], signCount, last_used_at: new Date().toISOString() };
      await txn.put(PASSKEYS_KEY, list);
    });
    return json({ ok: true }, 200);
  }

  async snapshot(now = Date.now()) {
    const stored = await this.state.storage.list({ prefix: PREFIX });
    const snap = fold([...stored.values()], now);
    return { ...snap, hash: await snapshotHash(snap) };
  }

  async append(request, sessionProjection = false) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const events = Array.isArray(body) ? body : [body];
    if (events.length === 0 || events.length > MAX_BATCH) return json({ error: `send 1 to ${MAX_BATCH} events` }, 400);
    const now = Date.now();
    const staged = events.map((e) => (e && typeof e === "object" && e.ts === undefined ? { ...e, ts: now } : e));
    const refused = staged.map((e, i) => ({ i, problem: eventProblem(e) })).filter((r) => r.problem !== null);
    // All or nothing: a producer that sends one bad event learns it, and none of the batch half-lands.
    if (refused.length > 0) return json({ error: "events refused", refused }, 422);

    const schema="meridian.agent-session.lifecycle.v1";
    const canonical=e=>e?.kind==="agent-session"&&e?.value?.schema===schema;
    if(sessionProjection){
      if(staged.length!==1||!canonical(staged[0]))return json({error:"invalid session projection"},422);
      const e=staged[0],v=e.value;
      if(e.source!=="agent-session-do"||e.status!=="DIRECT"||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/.test(e.subject)||v.session_id!==e.subject||
        !Number.isSafeInteger(v.event_seq)||v.event_seq<1||Date.parse(v.event_at)!==e.ts||
        !["RUNNING","INTERRUPTED","COMPLETED","FAILED"].includes(v.status)||
        typeof v.identity_verified!=="boolean"||v.operational_certified!==false)
        return json({error:"invalid session lifecycle"},422);
    }else if(staged.some(canonical))return json({error:"session projection requires internal session authority"},403);
    let head=0,accepted=0,conflict=false;
    await this.state.storage.transaction(async txn=>{
      head=(await txn.get(HEAD))??0;
      // No generic producer can overwrite the authoritative session lifecycle.
      if(!sessionProjection){
        for(const e of staged){
          if(e.kind==="agent-session"&&canonical(await txn.get(`${PREFIX}${keyOf(e)}`))){conflict=true;return;}
        }
      }
      for(const e of staged){
        if(sessionProjection){
          const old=await txn.get(`${PREFIX}${keyOf(e)}`);
          if(canonical(old)&&old.value.event_seq>=e.value.event_seq)continue;
        }
        head+=1;accepted+=1;
        await txn.put(`${PREFIX}${keyOf(e)}`,{...e,seq:head});
      }
      if(accepted)await txn.put(HEAD,head);
    });
    if(conflict)return json({error:"canonical session lifecycle cannot be overwritten"},409);
    if(accepted)await this.broadcast("event");
    return json({accepted,seq:head});
  }

  async appendHeartbeats(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const items = Array.isArray(body) ? body : [body];
    if (items.length === 0 || items.length > MAX_BATCH) {
      return json({ error: `send 1 to ${MAX_BATCH} heartbeats` }, 400);
    }
    const now = Date.now();
    const normalized = [];
    const refused = [];
    for (let i = 0; i < items.length; i += 1) {
      const res = normalizeHeartbeatInput(items[i], now);
      if (!res.ok) refused.push({ i, problem: res.error });
      else normalized.push(res.atomCore);
    }
    if (refused.length > 0) return json({ error: "heartbeats refused", refused }, 422);

    let head = 0;
    const receipts = [];
    const settled = await this.settledReceipts();
    await this.state.storage.transaction(async (txn) => {
      head = (await txn.get(HEAD)) ?? 0;
      for (const atomCore of normalized) {
        head += 1;
        const entityId = atomCore.identity.entity_id;
        const hbKey = `${HB_PREFIX}${entityId}`;
        const existing = (await txn.get(hbKey)) || [];
        const prevHash = existing.length > 0 ? existing[existing.length - 1].atom_hash : GENESIS_HASH;
        const chained = await chainHeartbeatAtom(atomCore, prevHash, head);
        const nextRing = [...existing, chained].slice(-MAX_ATOMS_PER_ENTITY);
        await txn.put(hbKey, nextRing);

        // Mirror latest heartbeat into the ONE main live-state fold buffer (AEI-2300 One Buffer).
        const liveness = computeLiveness(chained, now);
        const illumination = computeIllumination(liveness, chained, settled);
        const authority_effective = foldEffectiveAuthority(liveness, chained.authority.granted, true);
        const foldEvent = {
          seq: head,
          source: chained.identity.source,
          kind: "heartbeat",
          subject: entityId,
          ts: chained.time.ts,
          interval_s: chained.time.interval_s,
          status: "DIRECT",
          value: {
            liveness,
            illumination,
            authority_effective,
            http_status: chained.capability.http_status,
            latency_ms: chained.cost.latency_ms,
            receipt_sha256: chained.authority.receipt_sha256,
            atom_hash: chained.atom_hash,
            session_ref: {session_id:chained.identity.session_id},
          },
        };
        await txn.put(`${PREFIX}${keyOf(foldEvent)}`, foldEvent);
        receipts.push({
          entity_id: entityId,
          seq: head,
          atom_hash: chained.atom_hash,
          liveness,
          illumination,
          authority_effective,
        });
      }
      await txn.put(HEAD, head);
    });

    await this.broadcast("event");
    return json({ accepted: receipts.length, seq: head, receipts });
  }

  async listHeartbeats(now = Date.now()) {
    const stored = await this.state.storage.list({ prefix: HB_PREFIX });
    const historyByEntity = {};
    for (const [k, atoms] of stored.entries()) {
      historyByEntity[k.slice(HB_PREFIX.length)] = atoms;
    }
    return evaluateHeartbeats(historyByEntity, now, await this.settledReceipts());
  }

  /** The certification ledger, indexed by receipt: what the Lightbulb resolves receipts against. */
  async settledReceipts() {
    const certs = await this.state.storage.list({ prefix: CERT_PREFIX });
    // The delivery ledger accepts single-principal diagnostic submissions. Its
    // historical green flags are not independent receipts either. Until the
    // authenticated certification adapter exists, none may illuminate work.
    return buildSettledReceiptIndex([...certs.values()].map(record=>({...record,certified:false,verdict:"UNCERTIFIED"})));
  }

  async getHeartbeatAtoms(entityId, now = Date.now()) {
    const atoms = (await this.state.storage.get(`${HB_PREFIX}${entityId}`)) || [];
    const chain = await verifyAtomChain(atoms);
    const evaluated = await evaluateHeartbeats({ [entityId]: atoms }, now, await this.settledReceipts());
    const summary = evaluated.entities.find((e) => e.entity_id === entityId) || null;
    return {
      entity_id: entityId,
      as_of: new Date(now).toISOString(),
      atom_count: atoms.length,
      chain_valid: chain.valid,
      broken_at: chain.broken_at,
      summary,
      atoms,
    };
  }

  async upgrade(request) {
    if (request.headers.get("Upgrade") !== "websocket") return json({ error: "expected a websocket upgrade" }, 426);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "snapshot", snapshot: await this.snapshot() }));
    await this.arm();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A small push for pages that only need to know something changed (they reload their own data). */
  pushLight(type) {
    const payload = JSON.stringify({ type, at_ms: Date.now() });
    for (const ws of this.state.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        /* a dead socket costs that socket */
      }
    }
  }

  async broadcast(type) {
    const sockets = this.state.getWebSockets();
    if (sockets.length === 0) return;
    const payload = JSON.stringify({ type, snapshot: await this.snapshot() });
    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch {
        /* a dead socket costs that socket, not the broadcast */
      }
    }
    await this.arm();
  }

  async arm() {
    if (this.state.getWebSockets().length > 0 && (await this.state.storage.getAlarm()) === null) {
      await this.state.storage.setAlarm(Date.now() + TICK_MS);
    }
  }

  async alarm() {
    await this.broadcast("tick");
  }

  async webSocketMessage(ws, message) {
    if (message === "ping") ws.send("pong");
  }

  async webSocketClose(ws) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
}
