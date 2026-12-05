// FleetExchangeDO -- one verified fleet exchange, end to end (idp#7481 E1-E4).
//
// The question this answers is the founder's: did a separately authenticated agent on another host
// receive my instruction, do the work, and return an answer that a third party checked?
//
//   ask      the sender (founder passkey session, or a main-branch workflow's OIDC identity) asks;
//            the request and its digest are written durably BEFORE anything is acknowledged
//   deliver  the edge dispatches the request to the worker workflow (GitHub App, repository_dispatch)
//   claim    the worker, under its own OIDC identity, takes a lease on the request
//   result   the worker returns {commit, path, sha256, name} against the request id
//   verify   an observer workflow, a third identity, reads the file at that commit itself
//   recover  a delivery or lease that lapses is redelivered by the edge's own clock; the first
//            result wins and every later duplicate is counted, never applied
//
// Every transition appends a receipt {stage, at, by} and mirrors the request into the live state,
// so the founder screen and the WebSocket feed show the same record. Identities must differ:
// sender != worker != observer, or the exchange proves nothing and is refused.

import { githubDispatcher } from "./github-dispatch.mjs";

export const WORKER_WORKFLOW = ".github/workflows/fleet-exchange-worker.yml";
export const OBSERVER_WORKFLOW = ".github/workflows/fleet-exchange-observer.yml";
// A delivery is a repository_dispatch, so its latency is the hosted-runner queue, not the edge.
// Release run 47273746497 (2026-12-04): the worker run sat queued behind ~150 runs for 10+ minutes;
// a 5-minute redeliver only stacked a second queued worker run behind the first. 8 minutes x 3
// attempts keeps the exchange alive 24 minutes, longer than the release proof waits (19 minutes).
export const DELIVER_TIMEOUT_MS = 8 * 60 * 1000;
export const LEASE_MS = 10 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
const REQ_PREFIX = "req:";
const PATH_RE = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^fx-[0-9]{13}-[0-9a-f]{8}$/;
export const TERMINAL = new Set(["VERIFIED", "VERIFY_FAILED", "EXPIRED"]);

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The question in its one canonical form; its digest is what every later receipt points at. */
export function canonicalQuestion(q) {
  if (!q || q.kind !== "workflow-at-main") return { error: "question.kind must be workflow-at-main" };
  if (typeof q.path !== "string" || !PATH_RE.test(q.path)) return { error: "question.path must be a .github/workflows/*.yml path" };
  return { question: { kind: q.kind, path: q.path } };
}

export const FLEET_REPO_DEFAULT = "chidionyema/idp";

/**
 * An OIDC identity is `gha:<owner>/<repo>/<workflow path>`; its role is the workflow it ran, in the
 * fleet's own repository and nowhere else (idp#7481 N4). The edge verifies the token, but the role
 * is the authority the exchange acts on, so it is bound here too: a workflow of the same name in a
 * fork or another repository is "other", never the worker or the observer.
 */
export function roleOf(identity, repo = FLEET_REPO_DEFAULT) {
  const id = String(identity ?? "");
  if (id === `gha:${repo}/${WORKER_WORKFLOW}`) return "worker";
  if (id === `gha:${repo}/${OBSERVER_WORKFLOW}`) return "observer";
  return "other";
}

/** What the founder screen needs from one request, with no internal vocabulary. */
export function summarise(rec, now) {
  const at = (stage) => rec.receipts.find((r) => r.stage === stage)?.at ?? null;
  const asked = at("BROKER_PERSISTED");
  const ms = (t) => (t && asked ? t - asked : null);
  const redeliveries = rec.receipts.filter((r) => r.stage === "REDELIVERED").length;
  const headline = {
    PERSISTED: "Request received",
    DELIVERED: "Sent to the agent",
    WAITING: "Waiting for the agent",
    CLAIMED: "Agent working",
    RESULT_RECORDED: "Agent answered, being checked",
    VERIFIED: redeliveries ? "Answer verified after recovery" : "Answer verified",
    VERIFY_FAILED: "Answer did not check out",
    EXPIRED: "No agent answered",
  }[rec.state];
  return {
    id: rec.id,
    state: rec.state,
    headline,
    question: `What does ${rec.question.path} say on main?`,
    asked_by: rec.sender,
    answered_by: rec.worker ?? null,
    checked_by: rec.observer ?? null,
    answer: rec.result ? { commit: rec.result.commit, sha256: rec.result.sha256, name: rec.result.name } : null,
    elapsed_ms: { delivered: ms(at("DELIVERED")), answered: ms(at("RESULT_RECORDED")), verified: ms(at("INDEPENDENT_EFFECT_VERIFIED")) },
    redeliveries,
    attempts: rec.attempts,
    duplicates: rec.duplicates,
    outage_ms: rec.outage_ms ?? null,
    age_ms: asked ? now - asked : null,
    receipts: rec.receipts,
  };
}

export class FleetExchangeDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.now = env?.__now ?? Date.now;
    this.repo = env?.FLEET_REPO ?? FLEET_REPO_DEFAULT;
  }

  roleOf(identity) {
    return roleOf(identity, this.repo);
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/ask" && request.method === "POST") return await this.ask(await request.json());
      if (pathname === "/claim" && request.method === "POST") return await this.claim(await request.json());
      if (pathname === "/result" && request.method === "POST") return await this.result(await request.json());
      if (pathname === "/verify" && request.method === "POST") return await this.verify(await request.json());
      if (pathname === "/tick" && request.method === "POST") return await this.tick();
      if (pathname === "/list" && request.method === "GET") return await this.list();
    } catch (e) {
      return json({ error: `bad request: ${e.message}` }, 400);
    }
    return json({ error: "not found" }, 404);
  }

  async load(id) {
    return ID_RE.test(String(id)) ? ((await this.state.storage.get(REQ_PREFIX + id)) ?? null) : null;
  }

  receipt(rec, stage, by, detail = {}) {
    rec.receipts.push({ stage, at: this.now(), by, ...detail });
  }

  async save(rec) {
    await this.state.storage.put(REQ_PREFIX + rec.id, rec);
    await this.mirror(rec);
  }

  /** The live-state mirror is best effort: a failed mirror never loses or blocks the exchange. */
  async mirror(rec) {
    if (!this.env?.LIVE_STATE) return;
    const s = summarise(rec, this.now());
    try {
      await this.env.LIVE_STATE.get(this.env.LIVE_STATE.idFromName("estate")).fetch(
        new Request("https://live-state/append", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: "fleet-exchange-do",
            kind: "fleet-exchange",
            subject: rec.id,
            ts: this.now(),
            status: "DIRECT",
            value: { state: s.state, headline: s.headline, question: s.question, asked_by: s.asked_by, answered_by: s.answered_by, checked_by: s.checked_by, elapsed_ms: s.elapsed_ms, redeliveries: s.redeliveries, duplicates: s.duplicates },
            evidence: `exchange/${rec.id}`,
          }),
        }),
      );
    } catch {
      /* the request record is the source of truth; the mirror catches up on the next transition */
    }
  }

  async dispatch(rec, eventType, extra = {}) {
    if (this._dispatch === undefined) {
      this._dispatch =
        this.env?.__dispatch ??
        githubDispatcher({ repo: this.env?.FLEET_REPO ?? "chidionyema/idp", appId: this.env?.FLEET_GH_APP_ID, privateKeyPem: this.env?.FLEET_GH_APP_PEM });
    }
    const d = this._dispatch;
    if (typeof d !== "function") return { ok: false, error: "GitHub App not provisioned (FLEET_GH_APP_ID, FLEET_GH_APP_PEM)" };
    try {
      return await d(eventType, { request_id: rec.id, digest: rec.digest, question: rec.question, ...extra });
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  }

  async deliver(rec, stage) {
    rec.attempts += 1;
    // Write-ahead (idp#7481 N2): the attempt and its deadline are durable BEFORE the provider call,
    // so an instance evicted inside the call leaves a record the edge clock redelivers.
    rec.deliver_deadline = this.now() + DELIVER_TIMEOUT_MS;
    await this.state.storage.put(REQ_PREFIX + rec.id, rec);
    const out = await this.dispatch(rec, "fleet-exchange-ask");
    if (out.ok) {
      rec.state = "DELIVERED";
      rec.deliver_deadline = this.now() + DELIVER_TIMEOUT_MS;
      this.receipt(rec, stage, "edge", { attempt: rec.attempts });
    } else {
      rec.state = "WAITING";
      rec.deliver_deadline = this.now();
      if (!rec.outage_started) rec.outage_started = this.now();
      this.receipt(rec, "DELIVERY_FAILED", "edge", { attempt: rec.attempts, error: out.error });
    }
  }

  async ask(body) {
    const sender = String(body?.sender ?? "");
    if (!sender) return json({ error: "sender identity missing" }, 401);
    if (sender.startsWith("gha:") && this.roleOf(sender) !== "other") return json({ error: "the worker and observer cannot ask" }, 403);
    const c = canonicalQuestion(body?.question);
    if (c.error) return json({ error: c.error }, 422);
    const digest = await sha256Hex(JSON.stringify(c.question));
    const id = `fx-${this.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const rec = { id, digest, question: c.question, sender, state: "PERSISTED", attempts: 0, duplicates: 0, fence: 0, receipts: [], deliver_deadline: this.now() + DELIVER_TIMEOUT_MS };
    this.receipt(rec, "AUTHENTICATED", sender);
    this.receipt(rec, "BROKER_PERSISTED", "edge", { digest });
    await this.state.storage.put(REQ_PREFIX + id, rec); // durable before acknowledgement or delivery
    await this.deliver(rec, "DELIVERED");
    await this.save(rec);
    return json({ ok: true, id, digest, state: rec.state }, 201);
  }

  async claim(body) {
    const identity = String(body?.identity ?? "");
    if (this.roleOf(identity) !== "worker") return json({ error: "only the worker workflow may claim" }, 403);
    const rec = await this.load(body?.id);
    if (!rec) return json({ error: "unknown request" }, 404);
    if (identity === rec.sender) return json({ error: "sender and worker must differ" }, 403);
    if (TERMINAL.has(rec.state) || rec.state === "RESULT_RECORDED") return json({ ok: false, state: rec.state, duplicate: true }, 409);
    if (rec.state === "CLAIMED" && rec.lease_until > this.now()) return json({ ok: false, state: rec.state, leased: true }, 409);
    if (rec.outage_started) {
      rec.outage_ms = this.now() - rec.outage_started;
      delete rec.outage_started;
    }
    rec.state = "CLAIMED";
    rec.lease_until = this.now() + LEASE_MS;
    rec.worker_run = String(body?.run_id ?? "");
    // Fencing token (idp#7481 N3): every lease gets a strictly higher fence; only the holder of the
    // current fence, on the signed run that took it, can record the one logical result.
    rec.fence = (Number(rec.fence) || 0) + 1;
    this.receipt(rec, "CLAIMED", identity, { run_id: rec.worker_run, fence: rec.fence });
    await this.save(rec);
    return json({ ok: true, id: rec.id, digest: rec.digest, question: rec.question, lease_until: rec.lease_until, fence: rec.fence });
  }

  async result(body) {
    const identity = String(body?.identity ?? "");
    if (this.roleOf(identity) !== "worker") return json({ error: "only the worker workflow may answer" }, 403);
    const rec = await this.load(body?.id);
    if (!rec) return json({ error: "unknown request" }, 404);
    if (rec.state !== "CLAIMED") {
      rec.duplicates += 1;
      this.receipt(rec, "DUPLICATE_IGNORED", identity, { state: rec.state });
      await this.save(rec);
      return json({ ok: false, duplicate: true, state: rec.state }, 409);
    }
    if (Number(body?.fence) !== rec.fence || String(body?.run_id ?? "") !== rec.worker_run) {
      this.receipt(rec, "FENCED_RESULT_REFUSED", identity, { run_id: String(body?.run_id ?? ""), fence: body?.fence ?? null, current: rec.fence });
      await this.save(rec);
      return json({ ok: false, fenced: true, state: rec.state }, 409);
    }
    const r = body?.answer ?? {};
    if (r.path !== rec.question.path || !SHA_RE.test(String(r.commit)) || !HEX64_RE.test(String(r.sha256))) {
      return json({ error: "answer must carry the asked path, a 40-hex commit and a 64-hex sha256" }, 422);
    }
    rec.result = { commit: r.commit, path: r.path, sha256: r.sha256, name: String(r.name ?? "").slice(0, 120) };
    rec.worker = identity;
    rec.state = "RESULT_RECORDED";
    this.receipt(rec, "RESULT_RECORDED", identity, { commit: r.commit, sha256: r.sha256, run_id: String(body?.run_id ?? ""), fence: rec.fence });
    rec.verify_deadline = this.now() + DELIVER_TIMEOUT_MS;
    await this.state.storage.put(REQ_PREFIX + rec.id, rec); // write-ahead: the result survives an eviction in the observer call
    const out = await this.dispatch(rec, "fleet-exchange-verify", { commit: rec.result.commit });
    this.receipt(rec, out.ok ? "OBSERVER_DELIVERED" : "OBSERVER_DELIVERY_FAILED", "edge", out.ok ? {} : { error: out.error });
    await this.save(rec);
    return json({ ok: true, state: rec.state });
  }

  async verify(body) {
    const identity = String(body?.identity ?? "");
    if (this.roleOf(identity) !== "observer") return json({ error: "only the observer workflow may verify" }, 403);
    const rec = await this.load(body?.id);
    if (!rec) return json({ error: "unknown request" }, 404);
    if (identity === rec.sender || identity === rec.worker) return json({ error: "the observer must be a third identity" }, 403);
    if (rec.state !== "RESULT_RECORDED") return json({ ok: false, duplicate: TERMINAL.has(rec.state), state: rec.state }, 409);
    const o = body?.observed ?? {};
    const same = o.commit === rec.result.commit && o.path === rec.result.path && o.sha256 === rec.result.sha256;
    rec.observer = identity;
    rec.observed = { commit: String(o.commit ?? ""), path: String(o.path ?? ""), sha256: String(o.sha256 ?? "") };
    rec.state = same ? "VERIFIED" : "VERIFY_FAILED";
    this.receipt(rec, same ? "INDEPENDENT_EFFECT_VERIFIED" : "VERIFY_FAILED", identity, { run_id: String(body?.run_id ?? "") });
    await this.save(rec);
    return json({ ok: same, state: rec.state });
  }

  /** The edge's own clock: redeliver what lapsed, give up loudly after MAX_ATTEMPTS. */
  async tick() {
    const now = this.now();
    const all = await this.state.storage.list({ prefix: REQ_PREFIX });
    const touched = [];
    for (const [, rec] of all) {
      if (TERMINAL.has(rec.state)) continue;
      const lapsedDelivery = (rec.state === "PERSISTED" || rec.state === "DELIVERED" || rec.state === "WAITING") && rec.deliver_deadline <= now;
      const lapsedLease = rec.state === "CLAIMED" && rec.lease_until <= now;
      const lapsedVerify = rec.state === "RESULT_RECORDED" && rec.verify_deadline <= now;
      if (!lapsedDelivery && !lapsedLease && !lapsedVerify) continue;
      if (lapsedVerify) {
        const out = await this.dispatch(rec, "fleet-exchange-verify", { commit: rec.result.commit });
        this.receipt(rec, out.ok ? "OBSERVER_REDELIVERED" : "OBSERVER_DELIVERY_FAILED", "edge", out.ok ? {} : { error: out.error });
        rec.verify_deadline = now + DELIVER_TIMEOUT_MS;
      } else if (rec.attempts >= MAX_ATTEMPTS) {
        rec.state = "EXPIRED";
        this.receipt(rec, "EXPIRED", "edge", { attempts: rec.attempts });
      } else {
        if (!rec.outage_started) rec.outage_started = now;
        await this.deliver(rec, "REDELIVERED");
      }
      await this.save(rec);
      touched.push({ id: rec.id, state: rec.state });
    }
    return json({ ok: true, touched });
  }

  async list() {
    const all = await this.state.storage.list({ prefix: REQ_PREFIX });
    const now = this.now();
    const items = [...all.values()].sort((a, b) => (a.id < b.id ? 1 : -1)).slice(0, 50).map((r) => summarise(r, now));
    return json({ ok: true, now, items });
  }
}
