// The Generaliser's first closed loop (#8415, founder 2026-12-05 07:54: "Even if the initial
// Generaliser discovers only one class of work, it must derive an obligation, route it through DoF
// and Solomon, obtain fleet execution and independently verify yield").
//
// Class G1 `green-pr-not-landed`: an open pull request whose head has been green longer than the
// estate's measured gated->merged p95 (never less than MIN_DWELL_MS) and has not landed.
//
// Who does what, and how each is authenticated (review of the first head, #8415 08:19):
//   producer   edge:generaliser, this file, on the edge cron. It discovers, attributes, derives and
//              requests. It never records execution or yield for anyone else.
//   DoF        the authoritative lease from bin/dof-gate --lease, attested by the release workflow
//              with its own GitHub OIDC identity. Missing, stale, malformed or truncated: fails closed.
//   Solomon    S5-generaliser: github.workflow.dispatch on merge-when-green.yml only.
//   executor   merge-when-green, which attests its own run with its own OIDC identity and lists
//              the pull requests it landed. A 204 for the dispatch is a request, never execution.
//   verifier   the release workflow (a different home, a different OIDC identity, its own GitHub
//              token), which reads GitHub itself and recomputes the artifact digest. A merge no
//              receipt accounts for is labelled external convergence, never yield.
//   revocation an identity revoked in the delivery artery stays revoked; the loop stops and says so.
//
// Causality: the hypotheses for a stranded PR are tested against merge-when-green's run record.
// A cause is named only when exactly one survives; otherwise it stays undetermined, with the
// survivors. Leverage: every intervention is enumerated with its admissibility, cost and effect on
// the surviving hypotheses; the best admissible one is chosen and the rest recorded with reasons.

import {
  admitProvider,
  createObligation,
  claimObligation,
  applyObligation,
  verifyObligation,
  sha256Hex,
  PROV_PREFIX,
  OBL_PREFIX,
  IDEM_PREFIX,
} from "./delivery-artery.mjs";
import { solomonDecide } from "./solomon.mjs";
import { greenAt } from "./trace-github.mjs";

export const CLASS_G1 = "green-pr-not-landed";
export const CLASS_CANARY = "loop-canary";
export const CAPABILITY = "lane.land";
export const PRODUCER = "edge:generaliser";
export const EXECUTOR = "gha:chidionyema/idp/.github/workflows/merge-when-green.yml";
export const VERIFIER = "gha:chidionyema/idp/.github/workflows/estate-live-state-release.yml";
export const DOF_AUTHORITY = VERIFIER;
export const WORKFLOW = "merge-when-green.yml";
export const CALLER = Object.freeze({ kind: "edge", principal: PRODUCER });
export const DISPATCH_TOOL = Object.freeze({ name: "github.workflow.dispatch", tier: 1 });
export const MIN_DWELL_MS = 20 * 60 * 1000;
export const DOF_FRESH_MS = 30 * 60 * 1000;
export const UNEXECUTED_AFTER_MS = 15 * 60 * 1000;
export const CANARY_EVERY_MS = 6 * 60 * 60 * 1000;
export const MAX_NEW_PER_TICK = 3;
export const QUEUED_STATUSES = Object.freeze(["queued", "waiting", "pending", "requested", "in_progress"]);

export const DISP = "gen:disp:";
export const CLOSED = "gen:closed:";
const RCPT = "gen:rcpt:";
export const DOF_KEY = "gen:dof:lease";
const LAST_DISPATCH = "gen:last-dispatch";

export const HYPOTHESES = Object.freeze({
  H1: "no merge pass has run since the head went green",
  H2: "a merge pass completed and did not land it",
  H3: "the runner pool is saturated and the merge pass is queued",
  H4: "it is a draft, which a pass marks ready and lands on the next tick",
});

export const PROVIDERS = Object.freeze([
  { provider_id: PRODUCER, display_name: "Generaliser (edge cron)", auth: "edge-cron", capabilities: [CAPABILITY, "failure.correct"] },
  { provider_id: EXECUTOR, display_name: "merge-when-green (GitHub Actions, OIDC)", auth: `github-oidc:${EXECUTOR}` },
  { provider_id: VERIFIER, display_name: "estate-live-state-release observer (GitHub Actions, OIDC)", auth: `github-oidc:${VERIFIER}` },
]);

const hourOf = (t) => Math.floor(t / 3_600_000);
const ms = (iso) => {
  const v = Date.parse(iso ?? "");
  return Number.isFinite(v) ? v : null;
};

export const prDigest = (pr, head, runId) => sha256Hex(`pr:${pr}@${head}|run:${runId}`);
export const canaryDigest = (oblId, runId) => sha256Hex(`canary:${oblId}|run:${runId}`);

const ev = (id, kind, entity, nowMs, extra = {}) => ({ id, source: "generaliser", kind, entity, t: { occurred: nowMs, observed: nowMs }, ...extra });

// ------------------------------------------------------------------------------------ providers

/** Admit a role only when it has never been admitted. A REVOKED record is never revived. */
export async function ensureProviders(storage, nowMs) {
  const revoked = [];
  for (const p of PROVIDERS) {
    const existing = await storage.get(`${PROV_PREFIX}${p.provider_id}`);
    if (existing) {
      if (existing.status !== "ACTIVE") revoked.push({ provider_id: p.provider_id, status: existing.status, reason: existing.revoked_reason ?? null });
      continue;
    }
    await admitProvider(
      storage,
      {
        provider_id: p.provider_id,
        display_name: p.display_name,
        transport_class: "api",
        capabilities: p.capabilities ?? [CAPABILITY],
        authority_level: "U1",
        public_key_fingerprint: (await sha256Hex(p.auth)).slice(0, 32),
        metadata: { authenticated_by: p.auth },
      },
      nowMs,
    );
  }
  return revoked;
}

// ------------------------------------------------------------------------------------ DoF

/**
 * The DoF decision from the authoritative lease the release workflow attested. Full only when the
 * lease is from the authority, fresh, complete, says full and lists no incident. Anything else
 * (missing, stale, foreign, malformed, truncated, suspended, inconsistent) fails closed.
 */
export function dofDecision(rec, nowMs) {
  if (!rec) return { mode: "unknown", reason: "no DoF lease has been attested yet" };
  if (rec.identity !== DOF_AUTHORITY) return { mode: "unknown", reason: `lease attested by '${rec.identity}', not the DoF authority` };
  const age = nowMs - Number(rec.received_at_ms);
  if (!Number.isFinite(age) || age < 0 || age > DOF_FRESH_MS) return { mode: "unknown", reason: `lease is ${Math.round(age / 60000)}m old (fresh is under ${DOF_FRESH_MS / 60000}m)` };
  const l = rec.lease;
  if (!l || typeof l !== "object" || typeof l.lease !== "string" || !Array.isArray(l.open_incidents) || !["L0", "L2"].includes(l.level)) {
    return { mode: "unknown", reason: "lease is malformed or incomplete (needs level, lease and open_incidents)" };
  }
  if (l.lease === "full" && l.level === "L0" && l.open_incidents.length === 0) return { mode: "full", age_ms: age };
  if (l.lease.startsWith("repair-only") && l.level === "L2" && l.open_incidents.length > 0) {
    return { mode: "repair-only", incidents: l.open_incidents.map((i) => String(i.id ?? i.number ?? "?")), age_ms: age };
  }
  return { mode: "unknown", reason: `lease '${l.lease.slice(0, 60)}' is inconsistent with its incident list` };
}

// ------------------------------------------------------------------------------------ discovery

export function discover(prs, nowMs, { p90Ms = null } = {}) {
  const threshold = Math.max(MIN_DWELL_MS, Number.isFinite(p90Ms) ? p90Ms : 0);
  const out = [];
  for (const pr of prs ?? []) {
    const head = String(pr.headRefOid ?? "");
    const green = greenAt(pr);
    if (!head || green === null) continue;
    const dwell = nowMs - green;
    if (dwell < threshold) continue;
    out.push({ pr: Number(pr.number), head_sha: head, green_at_ms: green, dwell_ms: dwell, threshold_ms: threshold, draft: pr.isDraft === true, title: String(pr.title ?? "").slice(0, 120) });
  }
  return out.sort((a, b) => b.dwell_ms - a.dwell_ms);
}

// ------------------------------------------------------------------------------------ causality

/**
 * Test each hypothesis against merge-when-green's runs. `runs` is GitHub's list, or null when it
 * could not be read: then every hypothesis is untested and nothing is attributed.
 */
export function attribute(c, runs, nowMs) {
  const H = {};
  const mark = (id, status, evidence) => (H[id] = { id, text: HYPOTHESES[id], status, evidence });
  if (!Array.isArray(runs)) {
    for (const id of Object.keys(HYPOTHESES)) mark(id, "untested", "merge-when-green runs could not be read");
  } else {
    const after = runs.filter((r) => (ms(r.created_at) ?? 0) >= c.green_at_ms);
    const done = after.filter((r) => r.status === "completed");
    const waiting = after.filter((r) => QUEUED_STATUSES.includes(r.status) && nowMs - (ms(r.created_at) ?? nowMs) > 10 * 60 * 1000);
    mark("H1", after.length === 0 ? "survives" : "falsified", after.length === 0 ? "no run created since the head went green" : `runs ${after.slice(0, 3).map((r) => r.id).join(", ")} were created after it went green`);
    mark("H2", done.length > 0 ? "survives" : "falsified", done.length > 0 ? `runs ${done.slice(0, 3).map((r) => `${r.id} (${r.conclusion})`).join(", ")} completed and it is still open` : "no run has completed since it went green");
    mark("H3", waiting.length > 0 ? "survives" : "falsified", waiting.length > 0 ? `runs ${waiting.slice(0, 3).map((r) => `${r.id} ${r.status}`).join(", ")} waiting over 10 minutes` : "no run has waited over 10 minutes since it went green");
    mark("H4", c.draft ? "survives" : "falsified", c.draft ? "GitHub reports it as a draft" : "GitHub reports it ready for review");
  }
  const survivors = Object.values(H).filter((h) => h.status === "survives").map((h) => h.id);
  const untested = Object.values(H).some((h) => h.status === "untested");
  // The listed space is not exhaustive (H0: a cause nobody listed), so the record never says
  // "cause" here: one survivor is the leading hypothesis, several are contributing together, and a
  // cause is asserted only when an intervention's outcome confirms it (see recordVerification).
  return {
    hypotheses: H,
    space: { enumerated: Object.keys(HYPOTHESES).length, exhaustive: false, residual: "H0: a cause not in the listed space" },
    survivors: untested ? Object.keys(HYPOTHESES) : survivors,
    leading: !untested && survivors.length === 1 ? survivors[0] : null,
    contributing: !untested && survivors.length > 1 ? survivors : [],
    cause: null,
    status: untested ? "untested" : survivors.length === 0 ? "no-listed-hypothesis-survives" : survivors.length === 1 ? "leading" : "contributing",
  };
}

// Operations by consequence. Unknown or narrowed DoF authority denies only protected operations;
// diagnosis (reads, attribution, self-tests, verification) and recovery (waking the second home,
// forced ticks) always continue, and unrelated healthy work is never stopped by this loop.
export const OP_CLASS = Object.freeze({
  "I1-wake-merge-when-green": "protected",
  "I2-free-runner-capacity": "protected",
  "I3-diagnose-merge-refusal": "diagnostic",
  "second-home-wake": "recovery",
  "self-test": "diagnostic",
  "verification": "diagnostic",
  "attribution": "diagnostic",
});

export function dofAllows(op, dof) {
  const cls = OP_CLASS[op] ?? "protected";
  if (cls !== "protected") return { allow: true, cls };
  if (dof.mode === "full") return { allow: true, cls };
  return { allow: false, cls, why: dof.mode === "repair-only" ? `DoF repair-only: ${dof.incidents.join(", ")}` : `DoF lease unknown: ${dof.reason}; protected operations fail closed` };
}

// ------------------------------------------------------------------------------------ leverage

/**
 * Every way to act, with what it would resolve, what it would make worse, whether it is admissible
 * (DoF and Solomon decide, not this function) and its cost. The chosen one resolves the most
 * surviving hypotheses, worsens none, and is admissible; ties go to the cheaper; otherwise hold.
 */
export function interventions(attr, dof, solomon = solomonDecide) {
  const wake = solomon(CALLER, DISPATCH_TOOL, `chidionyema/idp/.github/workflows/${WORKFLOW}`);
  const capacity = solomon(CALLER, { name: "github.actions.cancel", tier: 1 }, "chidionyema/idp/actions/runs");
  const gate = dofAllows("I1-wake-merge-when-green", dof);
  const dofOk = gate.allow;
  const dofWhy = gate.why ?? null;
  const all = [
    { id: "I0-hold", resolves: [], worsens: [], cost: 0, admissible: true, why: "always admissible" },
    { id: "I1-wake-merge-when-green", resolves: ["H1", "H4"], worsens: ["H3"], cost: 1, admissible: dofOk && wake.allow, why: !dofOk ? dofWhy : wake.allow ? `admitted by ${wake.rule}` : wake.reason },
    { id: "I2-free-runner-capacity", resolves: ["H3"], worsens: [], cost: 3, admissible: dofOk && capacity.allow, why: !dofOk ? dofWhy : capacity.allow ? `admitted by ${capacity.rule}` : capacity.reason },
    { id: "I3-diagnose-merge-refusal", resolves: ["H2"], worsens: [], cost: 2, admissible: false, why: "no fleet resource is admitted for refusal diagnosis yet" },
  ];
  const surv = new Set(attr.survivors);
  for (const i of all) {
    i.effect = i.resolves.filter((h) => surv.has(h)).length;
    i.harmful = i.worsens.some((h) => surv.has(h));
  }
  const pick = all.filter((i) => i.admissible && i.effect > 0 && !i.harmful).sort((a, b) => b.effect - a.effect || a.cost - b.cost)[0] ?? all[0];
  return { chosen: pick.id, options: all };
}

// ------------------------------------------------------------------------------------ the tick

async function obligationFor(storage, key, payload, nowMs) {
  const knownId = await storage.get(`${IDEM_PREFIX}${key}`);
  if (knownId) return { obl: await storage.get(`${OBL_PREFIX}${knownId}`), created: false };
  const r = await createObligation(storage, { idempotency_key: key, producer_id: PRODUCER, capability: CAPABILITY, mission_id: key.slice(0, 96), payload, ttl_ms: 86_400_000 }, nowMs);
  return r.body?.obligation ? { obl: r.body.obligation, created: true } : { error: r.body?.error ?? `HTTP ${r.status}` };
}

/**
 * One tick. `gh` is the GitHub reader (or null); `prs` the open pull requests read this tick.
 * Returns {events, report}. The tick requests; it never records execution or verification.
 */
export async function tick({ storage, gh, prs, nowMs, p90Ms = null, solomon = solomonDecide }) {
  const events = [];
  const report = { class: CLASS_G1, discovered: 0, derived: 0, routed: 0, held: 0, dispatched: null, pending_receipts: 0, refusals: [] };
  const revoked = await ensureProviders(storage, nowMs);
  if (revoked.length > 0) {
    for (const r of revoked) report.refusals.push({ by: "artery", reason: `${r.provider_id} is ${r.status}${r.reason ? `: ${r.reason}` : ""}; revocation stands, the loop is stopped` });
    return { events, report };
  }
  const dof = dofDecision(await storage.get(DOF_KEY), nowMs);
  report.dof = dof.mode === "full" ? "full" : `${dof.mode}: ${dof.reason ?? (dof.incidents ?? []).join(", ")}`;

  const found = discover(prs, nowMs, { p90Ms });
  report.discovered = found.length;
  const toDispatch = [];
  let runs = null;
  if (found.length > 0 && gh) {
    const since = new Date(Math.min(...found.map((c) => c.green_at_ms))).toISOString();
    const r = await gh.workflowRuns(WORKFLOW, since);
    runs = r.ok ? r.data?.workflow_runs ?? [] : null;
    if (!r.ok) report.refusals.push({ by: "observer", reason: `merge-when-green runs: ${r.error}` });
  }
  for (const c of found.slice(0, MAX_NEW_PER_TICK)) {
    const o = await obligationFor(storage, `${CLASS_G1}:${c.pr}@${c.head_sha}`, { class: CLASS_G1, pr: c.pr, head_sha: c.head_sha, green_at_ms: c.green_at_ms }, nowMs);
    if (o.error) {
      report.refusals.push({ pr: c.pr, by: "artery", reason: o.error });
      continue;
    }
    const id = o.obl.obligation_id;
    if (await storage.get(`${CLOSED}${id}`)) continue;
    const ent = `obl:${id}`;
    const discId = `gen:g1:${c.pr}@${c.head_sha.slice(0, 12)}`;
    if (o.created) {
      report.derived += 1;
      events.push(
        ev(discId, "generaliser.discovered", `pr:${c.pr}`, nowMs, {
          consequential: true,
          evidence: `#${c.pr} head ${c.head_sha.slice(0, 12)} green since ${new Date(c.green_at_ms).toISOString()}, dwell ${Math.round(c.dwell_ms / 60000)}m > ${Math.round(c.threshold_ms / 60000)}m`,
          value: { class: CLASS_G1, dwell_ms: c.dwell_ms, threshold_ms: c.threshold_ms },
        }),
      );
    }
    if (await storage.get(`${DISP}${id}`)) {
      report.pending_receipts += 1;
      continue;
    }
    const attr = attribute(c, runs, nowMs);
    const plan = interventions(attr, dof, solomon);
    events.push(
      ev(`gen:obl:${id}:analysis:${hourOf(nowMs)}`, "obligation.derived", ent, nowMs, {
        claim: "evaluation",
        stage: "captured",
        links: [{ rel: "derived_from", to: `pr:${c.pr}` }, { rel: "evaluates", to: discId }],
        value: { class: CLASS_G1, pr: c.pr, head_sha: c.head_sha, attribution: attr, interventions: plan },
      }),
    );
    if (plan.chosen === "I1-wake-merge-when-green") {
      report.routed += 1;
      events.push(ev(`gen:obl:${id}:admitted`, "obligation.admitted", ent, nowMs, { stage: "admitted", value: { dof: dof.mode, solomon: "S5-generaliser" } }));
      toDispatch.push({ id, ent, pr: c.pr, head: c.head_sha, class: CLASS_G1, attribution: { leading: attr.leading, contributing: attr.contributing, analysis: `gen:obl:${id}:analysis:${hourOf(nowMs)}` } });
    } else {
      report.held += 1;
      const wake = plan.options.find((x) => x.id === "I1-wake-merge-when-green");
      report.refusals.push({ pr: c.pr, by: wake.admissible ? "analysis" : "policy", reason: `${plan.chosen} (${attr.status}${attr.leading ? ` ${attr.leading}` : attr.contributing.length ? ` ${attr.contributing.join("+")}` : ""}); wake: ${wake.admissible ? (wake.harmful ? "would add load to a saturated pool" : "resolves nothing that survives") : wake.why}` });
    }
  }

  // The canary: when nothing real exercised the path for CANARY_EVERY_MS, one sanctioned wake of
  // merge-when-green proves dispatch -> execution receipt -> independent verification for real.
  const last = (await storage.get(LAST_DISPATCH)) ?? 0;
  // Never while real work is held: a held obligation may be held because the pool is saturated.
  if (found.length === 0 && toDispatch.length === 0 && nowMs - last >= CANARY_EVERY_MS && (await storage.list({ prefix: DISP })).size === 0) {
    const bucket = Math.floor(nowMs / CANARY_EVERY_MS);
    const o = await obligationFor(storage, `${CLASS_CANARY}:${bucket}`, { class: CLASS_CANARY, bucket }, nowMs);
    if (o.obl && !(await storage.get(`${CLOSED}${o.obl.obligation_id}`))) {
      const plan = interventions({ survivors: ["H1"] }, dof, solomon);
      const ent = `obl:${o.obl.obligation_id}`;
      events.push(ev(`gen:obl:${o.obl.obligation_id}:derived`, "obligation.derived", ent, nowMs, { stage: "captured", value: { class: CLASS_CANARY, chosen: plan.chosen } }));
      if (plan.chosen === "I1-wake-merge-when-green") {
        events.push(ev(`gen:obl:${o.obl.obligation_id}:admitted`, "obligation.admitted", ent, nowMs, { stage: "admitted", value: { dof: dof.mode, solomon: "S5-generaliser" } }));
        toDispatch.push({ id: o.obl.obligation_id, ent, class: CLASS_CANARY });
      } else report.refusals.push({ by: "policy", reason: `canary held: ${plan.options[1].why}` });
    }
  }

  if (toDispatch.length > 0) {
    const perms = gh ? await gh.tokenPermissions() : { ok: false, error: "GitHub App not provisioned" };
    let d;
    if (!perms.ok) d = { ok: false, error: perms.error };
    else if (perms.data?.actions !== "write") d = { ok: false, error: `installation token lacks actions:write (actions: ${perms.data?.actions ?? "none"})` };
    else d = await gh.dispatchWorkflow(WORKFLOW);
    report.dispatched = d.ok ? "requested" : d.error;
    const bot = d.ok ? ((await gh.botLogin()).data ?? null) : null;
    for (const t of toDispatch) {
      if (!d.ok) {
        events.push(ev(`gen:obl:${t.id}:dispatch-refused:${hourOf(nowMs)}`, "obligation.dispatch_refused", t.ent, nowMs, { consequential: true, evidence: `${WORKFLOW} dispatch: ${d.error}` }));
        continue;
      }
      await storage.put(`${DISP}${t.id}`, { obligation_id: t.id, class: t.class, pr: t.pr ?? null, head: t.head ?? null, requested_at_ms: nowMs, bot, run_id: null });
      if (t.attribution) await storage.put(`gen:attr:${t.id}`, t.attribution);
      events.push(ev(`gen:obl:${t.id}:requested:${nowMs}`, "obligation.dispatch_requested", t.ent, nowMs, { value: { workflow: WORKFLOW, status: 204, meaning: "a request; execution is only what merge-when-green attests" } }));
    }
    if (d.ok) await storage.put(LAST_DISPATCH, nowMs);
  }

  // Requests no executor run answered: never execution, always visible.
  for (const [, disp] of await storage.list({ prefix: DISP })) {
    if (disp.run_id === null && nowMs - disp.requested_at_ms > UNEXECUTED_AFTER_MS) {
      await storage.delete(`${DISP}${disp.obligation_id}`);
      events.push(
        ev(`gen:obl:${disp.obligation_id}:unexecuted:${disp.requested_at_ms}`, "obligation.dispatch_unexecuted", `obl:${disp.obligation_id}`, nowMs, {
          consequential: true,
          evidence: `${WORKFLOW} was requested at ${new Date(disp.requested_at_ms).toISOString()} and no run of it attested execution within ${UNEXECUTED_AFTER_MS / 60000}m`,
        }),
      );
    }
  }
  return { events, report };
}

// ------------------------------------------------------------------------------------ execution

/**
 * merge-when-green's own receipt, authenticated by its OIDC identity (the caller checks the token;
 * this checks the identity again). Run id, event and actor come from the verified token, never the
 * body; the body adds only which pull requests the run landed.
 */
export async function recordExecution(storage, { identity, claims, body }, nowMs) {
  if (identity !== EXECUTOR) return { status: 403, body: { error: `only ${EXECUTOR} attests execution`, events: [] } };
  const runId = String(claims?.run_id ?? "");
  if (!/^\d+$/.test(runId)) return { status: 422, body: { error: "the token carries no run id", events: [] } };
  const landed = Array.isArray(body?.landed) ? body.landed.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50) : [];
  const receipt = { run_id: runId, run_attempt: String(claims.run_attempt ?? ""), event_name: String(claims.event_name ?? ""), actor: String(claims.actor ?? ""), landed, outcome: String(body?.outcome ?? "unknown").slice(0, 20), received_at_ms: nowMs };
  const key = `${RCPT}${runId}:${receipt.run_attempt}`;
  if (await storage.get(key)) return { status: 200, body: { duplicate: true, bound: [], events: [] } };
  await storage.put(key, receipt);
  const events = [{ ...ev(`gen:rcpt:${runId}:${receipt.run_attempt}`, "fleet.executed", `run:${runId}`, nowMs, { value: receipt }), source: "merge-when-green" }];
  const bound = [];
  for (const [, disp] of await storage.list({ prefix: DISP })) {
    const ent = `obl:${disp.obligation_id}`;
    const afterRequest = nowMs >= disp.requested_at_ms;
    const ourWake = receipt.event_name === "workflow_dispatch" && disp.bot !== null && receipt.actor === disp.bot;
    let digest = null;
    if (disp.class === CLASS_G1 && afterRequest && landed.includes(disp.pr)) digest = await prDigest(disp.pr, disp.head, runId);
    else if (disp.class === CLASS_CANARY && afterRequest && ourWake) digest = await canaryDigest(disp.obligation_id, runId);
    if (digest === null) {
      if (disp.class === CLASS_G1 && ourWake && afterRequest) {
        events.push(ev(`gen:obl:${disp.obligation_id}:progressed:${runId}`, "obligation.progressed", ent, nowMs, { value: { run_id: runId, note: `the woken run did not land #${disp.pr}` } }));
        await storage.put(`${DISP}${disp.obligation_id}`, { ...disp, run_id: disp.run_id ?? runId });
      }
      continue;
    }
    const c = await claimObligation(storage, disp.obligation_id, { provider_id: EXECUTOR, lease_ttl_ms: 15 * 60 * 1000 }, nowMs);
    if (c.status >= 300) {
      events.push(ev(`gen:obl:${disp.obligation_id}:bind-refused:${runId}`, "obligation.bind_refused", ent, nowMs, { consequential: true, evidence: `claim by the executor: ${c.body?.error ?? c.status}` }));
      continue;
    }
    const a = await applyObligation(
      storage,
      disp.obligation_id,
      { provider_id: EXECUTOR, lease_epoch: c.body?.lease_epoch, transition_idempotency_key: `apply:${disp.obligation_id}:${runId}`, artifact_sha256: digest, effect_receipt: { ...receipt, attested_by: EXECUTOR, caused_by_wake: ourWake } },
      nowMs,
    );
    if (a.status >= 300) {
      events.push(ev(`gen:obl:${disp.obligation_id}:apply-refused:${runId}`, "obligation.bind_refused", ent, nowMs, { consequential: true, evidence: `apply by the executor: ${a.body?.error ?? a.status}` }));
      continue;
    }
    await storage.delete(`${DISP}${disp.obligation_id}`);
    bound.push(disp.obligation_id);
    events.push(ev(`gen:obl:${disp.obligation_id}:executed`, "obligation.executed", ent, nowMs, { stage: "claimed", links: [{ rel: "observes", to: `run:${runId}` }], value: { run_id: runId, caused_by_wake: ourWake } }));
  }
  return { status: 200, body: { bound, events } };
}

// ------------------------------------------------------------------------------------ verification

/** What the independent verifier needs: applied obligations and the receipt each was bound to. */
export async function pendingVerification(storage) {
  const out = [];
  for (const [, o] of await storage.list({ prefix: OBL_PREFIX })) {
    if (o.producer_id !== PRODUCER || o.stage !== "applied") continue;
    out.push({ obligation_id: o.obligation_id, class: o.payload?.class, pr: o.payload?.pr ?? null, head_sha: o.payload?.head_sha ?? null, run_id: o.effect_receipt?.run_id ?? null });
  }
  return out;
}

/** The verifier's decision from what IT read on GitHub. Pure; runs in the verifier's own home. */
export async function judge(p, pull, run, { ancestry = null } = {}) {
  if (!run || String(run.id) !== String(p.run_id) || !String(run.path ?? "").endsWith(WORKFLOW)) return { verdict: "unverified", evidence: `run ${p.run_id} is not a ${WORKFLOW} run` };
  if (p.class === CLASS_CANARY) {
    if (run.event !== "workflow_dispatch" || run.status !== "completed") return { verdict: "unverified", evidence: `run ${run.id} is ${run.event}/${run.status}` };
    return { verdict: "verified", verified_artifact_sha256: await canaryDigest(p.obligation_id, run.id), evidence: `${WORKFLOW} run ${run.id} executed on dispatch and completed (${run.conclusion})` };
  }
  if (!pull?.merged) return { verdict: "unverified", evidence: `#${p.pr} is not merged` };
  if (pull.head?.sha !== p.head_sha) return { verdict: "external", evidence: `#${p.pr} merged at head ${String(pull.head?.sha).slice(0, 12)}, not ${String(p.head_sha).slice(0, 12)}` };
  const merged = ms(pull.merged_at);
  const start = ms(run.run_started_at ?? run.created_at);
  const end = ms(run.updated_at);
  if (merged === null || start === null || end === null || merged < start || merged > end + 120_000) {
    return { verdict: "external", evidence: `#${p.pr} merged at ${pull.merged_at}, outside run ${run.id} (${run.run_started_at ?? run.created_at}..${run.updated_at})` };
  }
  // A second mechanism, not a second reading of the same API: the merge commit must be an ancestor
  // of main by git itself, in the verifier's own checkout.
  if (ancestry !== true) return { verdict: "unverified", evidence: `#${p.pr} merge commit ${String(pull.merge_commit_sha).slice(0, 12)} ${ancestry === false ? "is not on main by git" : "was not checked by git"}` };
  return { verdict: "verified", verified_artifact_sha256: await prDigest(p.pr, p.head_sha, run.id), evidence: `#${p.pr} merged at ${pull.merged_at} at head ${p.head_sha.slice(0, 12)} inside ${WORKFLOW} run ${run.id}; merge commit on main by git` };
}

/**
 * The verifier's verdict, authenticated by its OIDC identity. `verified` goes through the artery,
 * which refuses a verifier that is the producer or the consumer and any digest mismatch;
 * `external` closes the obligation as convergence this loop did not cause; anything else is kept open.
 */
export async function recordVerification(storage, { identity, body }, nowMs) {
  if (identity !== VERIFIER) return { status: 403, body: { error: `only ${VERIFIER} verifies`, events: [] } };
  const id = String(body?.obligation_id ?? "");
  const o = await storage.get(`${OBL_PREFIX}${id}`);
  if (!o) return { status: 404, body: { error: "OBLIGATION_NOT_FOUND", events: [] } };
  const ent = `obl:${id}`;
  const evidence = String(body?.evidence ?? "").slice(0, 300);
  const src = { source: "release-observer" };
  if (body?.verdict === "verified") {
    const v = await verifyObligation(storage, id, { verifier_id: VERIFIER, verified_artifact_sha256: String(body?.verified_artifact_sha256 ?? "") }, nowMs);
    if (v.status >= 300) return { status: v.status, body: { error: v.body?.error, events: [] } };
    await storage.put(`${CLOSED}${id}`, { at_ms: nowMs, why: "verified" });
    const out = [{ ...ev(`gen:obl:${id}:verified`, "obligation.verified", ent, nowMs, { stage: "yielded", evidence: evidence || "verified", value: { verifier: VERIFIER } }), ...src }];
    const attr = await storage.get(`gen:attr:${id}`);
    if (attr && (attr.leading || attr.contributing?.length)) {
      // The intervention predicted by the leading hypothesis was made and its outcome verified by
      // another identity: the hypothesis is now supported by intervention, not by elimination alone.
      const confirmed = attr.leading ? [attr.leading] : attr.contributing.filter((h) => h === "H1" || h === "H4");
      out.push(ev(`gen:obl:${id}:cause`, "cause.confirmed", ent, nowMs, { claim: "evaluation", links: [{ rel: "evaluates", to: `gen:obl:${id}:verified` }], value: { investigation: { cause: confirmed, confirmed_by: `intervention I1, outcome verified by ${VERIFIER}`, residual_open: "H0 not excluded" } } }));
    }
    return { status: 200, body: { events: out } };
  }
  if (body?.verdict === "external") {
    await storage.put(`${CLOSED}${id}`, { at_ms: nowMs, why: "external convergence" });
    return { status: 200, body: { events: [{ ...ev(`gen:obl:${id}:external`, "obligation.superseded", ent, nowMs, { value: { label: "observed external convergence, not this loop's yield", evidence } }), ...src }] } };
  }
  return { status: 200, body: { events: [{ ...ev(`gen:obl:${id}:unverified:${hourOf(nowMs)}`, "obligation.unverified", ent, nowMs, { consequential: true, evidence: evidence || "the verifier could not confirm" }), ...src }] } };
}

// ------------------------------------------------------------------------------------ self-test

function memory() {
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

/**
 * The edge watchdog's functional fitness: the real tick, receipt binding and verification code,
 * end to end, against a canary world in memory. It proves the code path; the real I/O is proven
 * by the live canary obligation and by the second home.
 */
export async function selfTest(nowMs, solomon = solomonDecide) {
  const storage = memory();
  const head = "c".repeat(40);
  const iso = (t) => new Date(t).toISOString();
  const pr = { number: 1, isDraft: false, headRefOid: head, title: "canary", commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [{ __typename: "CheckRun", completedAt: iso(nowMs - 60 * 60_000) }] } } } }] } };
  const gh = {
    workflowRuns: async () => ({ ok: true, data: { workflow_runs: [] } }),
    tokenPermissions: async () => ({ ok: true, data: { actions: "write" } }),
    dispatchWorkflow: async () => ({ ok: true, status: 204 }),
    botLogin: async () => ({ ok: true, data: "canary[bot]" }),
  };
  await storage.put(DOF_KEY, { identity: DOF_AUTHORITY, received_at_ms: nowMs, lease: { level: "L0", lease: "full", open_incidents: [] } });
  const steps = [];
  const t = await tick({ storage, gh, prs: [pr], nowMs, solomon });
  steps.push(["discover", t.report.discovered === 1]);
  steps.push(["derive with attribution", t.events.some((e) => e.kind === "obligation.derived" && e.value?.attribution?.leading === "H1" && e.value.attribution.cause === null)]);
  steps.push(["DoF and Solomon admit", t.report.routed === 1]);
  steps.push(["request is not execution", t.report.dispatched === "requested" && (await pendingVerification(storage)).length === 0]);
  const x = await recordExecution(storage, { identity: EXECUTOR, claims: { run_id: "7", run_attempt: "1", event_name: "workflow_dispatch", actor: "canary[bot]" }, body: { landed: [1] } }, nowMs + 60_000);
  steps.push(["executor receipt binds", x.body.bound.length === 1]);
  const p = (await pendingVerification(storage))[0];
  const j = p ? await judge(p, { merged: true, merged_at: iso(nowMs + 90_000), merge_commit_sha: "d".repeat(40), head: { sha: head } }, { id: 7, path: `.github/workflows/${WORKFLOW}`, created_at: iso(nowMs + 30_000), run_started_at: iso(nowMs + 30_000), updated_at: iso(nowMs + 100_000), status: "completed", event: "workflow_dispatch" }, { ancestry: true }) : { verdict: "none" };
  const v = await recordVerification(storage, { identity: VERIFIER, body: { obligation_id: p?.obligation_id, ...j } }, nowMs + 120_000);
  const o = p ? await storage.get(`${OBL_PREFIX}${p.obligation_id}`) : null;
  steps.push(["independent verification", v.status === 200 && o?.stage === "independently_verified" && o.verifier_id === VERIFIER && o.consumer_id === EXECUTOR && o.producer_id === PRODUCER]);
  return steps;
}
