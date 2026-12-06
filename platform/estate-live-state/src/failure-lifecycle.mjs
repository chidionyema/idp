// The mandatory failure lifecycle (#8415 with #7940, #7771, #8188; founder 2026-12-05 08:22):
// for every observed failure f, D(f) and C(f) and R(f) and O(f):
//   D  a durable dependency trace: run -> head commit -> pull request / branch -> declared obligation
//   C  a durable causal trace: the failed job and step, from GitHub's own job record
//   R  an owned root-cause investigation with an explicit evidence status (never invented certainty)
//   O  a durable corrective obligation in the delivery artery, owned by the agent the commit names
// Zero orphaned failures, zero unsupported root-cause certifications, and zero unchanged retries of
// a known deterministic failure: a re-run of the same head that fails at the same step is named.
//
// Class G2 `workflow-run-failed`: any completed run of any workflow that failed, on any branch,
// mapped to its surface in catalog/failure-surfaces.json (a run of an unregistered workflow is
// itself a failure: surface.unmapped). Class G3 `producer-silent`: a live-state producer silent
// past its own declared interval. Run 47498119256 (promote refused a proof output it could not
// count, 2026-12-05) is the first live instance G2 exists to catch.

import { createObligation, sha256Hex, OBL_PREFIX, IDEM_PREFIX } from "./delivery-artery.mjs";
import { ensureProviders } from "./generaliser.mjs";

export const CLASS_G2 = "workflow-run-failed";
export const CLASS_G3 = "producer-silent";
export const FAILURE_KINDS = Object.freeze(["workflow.failed", "producer.silent"]);
export const PRODUCER = "edge:generaliser";
export const MAX_PER_TICK = 4;
const SEEN = "g2:seen:";
const SIG = "g2:sig:";

const ev = (id, kind, entity, nowMs, extra = {}) => ({ id, source: "generaliser", kind, entity, t: { occurred: nowMs, observed: nowMs }, ...extra });
const ms = (iso) => {
  const v = Date.parse(iso ?? "");
  return Number.isFinite(v) ? v : null;
};

/** The failed step that ended the run, from GitHub's job record: the causal trace's first link. */
export function failedStep(jobs) {
  for (const j of jobs ?? []) {
    if (!["failure", "timed_out", "startup_failure"].includes(j.conclusion)) continue;
    if (!Number.isSafeInteger(j.id) || j.id < 1 || typeof j.name !== "string" || !j.name.trim()) continue;
    const step = (j.steps ?? []).find((s) => ["failure", "timed_out", "startup_failure"].includes(s.conclusion));
    return { job: String(j.name ?? "?"), job_id: j.id, step: step ? String(step.name) : null, started_at: step?.started_at ?? j.started_at ?? null, ended_at: step?.completed_at ?? j.completed_at ?? null };
  }
  return null;
}

/** Trailers a commit message declares (Claim:, Agent:), for the dependency trace and ownership. */
export function trailers(message) {
  const out = {};
  for (const m of String(message ?? "").matchAll(/^(Claim|Agent|Proof-Command):\s*(.+)$/gm)) out[m[1].toLowerCase()] = m[2].trim();
  return out;
}

/**
 * One failure through the lifecycle. `run` is GitHub's run, `jobs` its jobs, `commit` the head
 * commit (or null). Returns the events and the corrective obligation's key and payload.
 */
export function lifecycle(run, jobs, commit, priorSignature, nowMs, surfaces = null) {
  const runEnt = `run:${run.id}`;
  const ended = ms(run.updated_at) ?? nowMs;
  const step = failedStep(jobs);
  const tr = trailers(commit?.commit?.message);
  const claim = /#(\d+)/.exec(tr.claim ?? "")?.[1] ?? null;
  const owner = tr.agent ?? null;
  const signature = step ? `${run.head_sha}|${run.path}|${step.job}|${step.step}` : null;
  const unchangedRetry = signature !== null && priorSignature === signature;
  const failId = `gh:run:${run.id}:${run.run_attempt ?? 1}:failed`;
  const file = String(run.path ?? "").split("/").pop();
  const surface = surfaces ? surfaces.find((x) => x.id === `workflow:${file}`) ?? null : undefined;
  const links = [{ rel: "derived_from", to: `commit:${run.head_sha}` }];
  if (claim) links.push({ rel: "part_of", to: `issue:${claim}` });
  if (surface) links.push({ rel: "part_of", to: surface.id });
  const failure = {
    id: failId,
    source: "github-live",
    kind: "workflow.failed",
    entity: runEnt,
    t: { occurred: ended, observed: Math.max(ended, nowMs) },
    links,
    consequential: true,
    evidence: `${run.path} run ${run.id} attempt ${run.run_attempt ?? 1} on ${run.head_branch} failed${step ? ` at ${step.job} / ${step.step ?? "?"}` : ""}: ${run.html_url ?? ""}`.slice(0, 400),
    value: { workflow: run.path, branch: run.head_branch, head_sha: run.head_sha, attempt: run.run_attempt ?? 1, failed: step, surface: surface ? surface.id : surface === null ? "unregistered" : "unknown", critical: surface?.critical ?? null },
  };
  // R: what the evidence supports, and what it does not. A cause is never asserted here: the
  // failed step locates the defect; why that step failed is the owner's investigation.
  const investigation = {
    status: step ? "located" : "unlocated",
    located_at: step,
    cause: null,
    cause_status: "open: the failed step is evidence of where, not of why",
    unchanged_retry: unchangedRetry,
    dependency: { commit: run.head_sha, branch: run.head_branch, claim_issue: claim, owner },
  };
  const key = `${CLASS_G2}:${signature ?? `run:${run.id}`}`;
  const payload = { class: CLASS_G2, run_id: run.id, attempt: run.run_attempt ?? 1, workflow: run.path, head_sha: run.head_sha, failed: step, owner, claim_issue: claim };
  return { failure, investigation, key, payload, signature, unchangedRetry, owner, claim, surface };
}

/**
 * The tick for G2: read completed failed runs of the gates since the cursor, and carry each one
 * through D, C, R and O. `gh` needs failedRuns(file, sinceIso), runJobs(id) and commit(sha).
 */
export function historicalFailureBacklog(events) {
  const byId = new Map(events.map(e => [e.id, e]));
  return events.filter(e => {
    const v = e.value;
    if (e.kind !== "workflow.failed" || !/^run:[1-9][0-9]*$/.test(e.entity ?? "") ||
        !Number.isSafeInteger(v?.attempt) || v.attempt < 1 ||
        !/^[0-9a-f]{40}$/.test(v?.head_sha ?? "") ||
        e.id !== `gh:${e.entity}:${v.attempt}:failed`) return false;
    const id = `g2:${e.entity.slice(4)}:${v.attempt}:investigation`;
    return ![byId.get(id), byId.get(id + ":causal-repair")].some(i => {
      const inv = i?.value?.investigation;
      return i?.source === "generaliser" && i.kind === "failure.investigation" &&
        inv?.dependency?.commit === v.head_sha && inv?.dependency?.branch === v.branch &&
        Number.isSafeInteger(inv?.located_at?.job_id) && inv.located_at.job_id > 0 &&
        i.links?.some(l => l.rel === "evaluates" && l.to === e.id);
    });
  }).sort((a,b) => (a.t?.occurred ?? 0) - (b.t?.occurred ?? 0) || a.id.localeCompare(b.id));
}

export async function tickFailures({ storage, gh, nowMs, sinceMs, surfaces = null, capture = null, commitLifecycle = null, readInvestigation = null, backlog = [] }) {
  const events = [];
  const report = { class: CLASS_G2, failures: 0, obligations: 0, unchanged_retries: 0, orphans: 0, unmapped: 0, refusals: [] };
  if (!gh) return { events, report };
  let r = await gh.failedRuns(new Date(sinceMs).toISOString());
  if (!r.ok) {
    report.refusals.push({ by: "observer", reason: `failed runs: ${r.error}` });
    // A large historical backlog must not blind the two-hour independent census.
    // Historical refusal remains visible; this never claims historical completeness.
    if(!capture||sinceMs>=nowMs-2*3600000)return {events,report};
    r=await gh.failedRuns(new Date(nowMs-2*3600000).toISOString());
    if(!r.ok){report.refusals.push({by:"recent-observer",reason:r.error});return {events,report};}
    report.recent_only=true;
  }
  const runs=r.data?.workflow_runs??[];
  report.observed_candidates=runs.length;
  if(capture){
    // Capture every completed failure before the bounded causal work. Existing immutable
    // records are reused, and lack of provider authority cannot suppress observations.
    try{report.observations=await capture(runs.map(run=>lifecycle(run,null,null,null,nowMs,surfaces).failure));}
    catch(e){report.refusals.push({by:"observation-custody",reason:String(e?.message??e)});return {events,report};}
  }
  const revoked = await ensureProviders(storage, nowMs);
  if (revoked.length > 0) {
    report.refusals.push({ by: "artery", reason: `${revoked.map((r) => `${r.provider_id} ${r.status}`).join(", ")}; revocation stands` });
    return { events, report };
  }
  // The latest-run search cannot return every earlier failed attempt: a later successful
  // rerun can replace it, or it can age out of the search window. The existing immutable
  // spine is the discovery source, but GitHub's exact-attempt endpoint is the evidence.
  const candidates = [...runs];
  const current = new Set(runs.map(run => `${run.id}:${run.run_attempt ?? 1}`));
  const historical = [];
  report.historical_backlog = backlog.length;
  if (gh.runAttempt) {
    let lookups = 0;
    for (const event of backlog) {
      if (lookups >= 2) break;
      const id = Number(event.entity.slice(4)), attempt = event.value.attempt;
      const key = `${id}:${attempt}`;
      if (current.has(key) || !Number.isSafeInteger(id) || id < 1) continue;
      if ((await storage.get(`g2:evidence-retry:${key}`) ?? 0) > nowMs) continue;
      if (await storage.get(`g2:causal-repair:${key}`)) continue;
      lookups++;
      const exact = await gh.runAttempt(id, attempt);
      const run = exact?.data;
      if (!exact?.ok || run?.id !== id || run.run_attempt !== attempt ||
          run.head_sha !== event.value.head_sha || run.head_branch !== event.value.branch ||
          run.path !== event.value.workflow || run.status !== "completed" ||
          !["failure", "timed_out", "startup_failure"].includes(run.conclusion) ||
          !Number.isFinite(Date.parse(run.updated_at)) || Date.parse(run.updated_at) > nowMs) {
        report.refusals.push({by:"historical-evidence",reason:`run ${key}: exact attempt unreadable or mismatched`});
        await storage.put(`g2:evidence-retry:${key}`,nowMs+15*60_000);
        continue;
      }
      historical.push(run);
      current.add(key);
    }
  }
  report.historical_selected = historical.length;
  let handled = 0;
  for (const run of [...historical, ...candidates]) {
    if (handled >= MAX_PER_TICK) break;
    const seenKey = `${SEEN}${run.id}:${run.run_attempt ?? 1}`;
    const seen = await storage.get(seenKey);
    const attempt = run.run_attempt ?? 1;
    const investigationId = `g2:${run.id}:${attempt}:investigation`;
    const repairKey = `g2:causal-repair:${run.id}:${attempt}`;
    const retryKey = `g2:evidence-retry:${run.id}:${attempt}`;
    let previous = null;
    if (seen) {
      if (!readInvestigation || await storage.get(repairKey)) continue;
      previous = await readInvestigation(investigationId);
      if (!previous) {
        report.refusals.push({ by: "causal-custody", reason: `run ${run.id}: acknowledged investigation missing` });
        continue;
      }
      if (previous.value?.investigation?.located_at?.job_id) {
        await storage.put(repairKey, true);
        continue;
      }
    }
    if ((await storage.get(retryKey) ?? 0) > nowMs) continue;
    handled += 1;
    const jobs = await gh.runJobs(run.id, attempt);
    const step = jobs.ok && Array.isArray(jobs.data?.jobs) ? failedStep(jobs.data.jobs) : null;
    // Preserve observation custody, but never acknowledge causal work on unreadable evidence.
    // A per-attempt cooldown prevents a permanently unlocated run starving later runs.
    if (!step) {
      await storage.put(retryKey, nowMs + 15 * 60_000);
      report.refusals.push({ by: "causal-evidence", reason: `run ${run.id} attempt ${attempt}: failed job not located` });
      if (!capture && !seen) events.push(lifecycle(run, null, null, null, nowMs, surfaces).failure);
      continue;
    }
    const commit = await gh.commit(run.head_sha);
    if (!commit.ok) {
      await storage.put(retryKey, nowMs + 15 * 60_000);
      report.refusals.push({ by: "dependency-evidence", reason: `run ${run.id}: commit unreadable` });
      if (!capture && !seen) events.push(lifecycle(run, jobs.data.jobs, null, null, nowMs, surfaces).failure);
      continue;
    }
    if (previous) {
      const dep = previous.value?.investigation?.dependency;
      const failId = `gh:run:${run.id}:${attempt}:failed`;
      if (previous.id !== investigationId || previous.source !== "generaliser" ||
          previous.kind !== "failure.investigation" || previous.value?.class !== CLASS_G2 ||
          !String(previous.entity).startsWith("obl:") ||
          !previous.links?.some(l => l.rel === "evaluates" && l.to === failId) ||
          dep?.commit !== run.head_sha || dep?.branch !== run.head_branch) {
        report.refusals.push({ by: "causal-custody", reason: `run ${run.id}: historical identity mismatch` });
        await storage.put(retryKey, nowMs + 15 * 60_000);
        continue;
      }
      const repair = ev(`${investigationId}:causal-repair`, "failure.investigation", previous.entity, nowMs, {
        claim: "evaluation", stage: "captured", links: [{ rel: "evaluates", to: failId }],
        value: { ...previous.value, investigation: { ...previous.value.investigation,
          located_at: step, status: "located" } },
      });
      if (!commitLifecycle) continue;
      try { await commitLifecycle([repair]); }
      catch (err) {
        report.refusals.push({ by: "causal-custody", reason: `run ${run.id}: ${String(err?.message ?? err)}` });
        continue;
      }
      await storage.put(repairKey, true);
      report.causal_repairs = (report.causal_repairs ?? 0) + 1;
      continue;
    }
    const sigKey = `${SIG}${run.head_sha}|${run.path}`;
    const lc = lifecycle(run, jobs.ok ? jobs.data?.jobs : null, commit.ok ? commit.data : null, (await storage.get(sigKey)) ?? null, nowMs, surfaces);
    report.failures += 1;
    const localEvents=capture?[]:[lc.failure];
    if (surfaces && lc.surface === null) {
      report.unmapped += 1;
      localEvents.push(ev(`g2:${run.id}:unmapped`, "surface.unmapped", `workflow:${String(run.path).split("/").pop()}`, nowMs, { consequential: true, evidence: `${run.path} failed and has no entry in catalog/failure-surfaces.json` }));
    }
    const done = await corrective(storage, lc.key, lc.payload, nowMs);
    if (!done) {
      report.orphans += 1;
      if(!capture)events.push(...localEvents);
      report.refusals.push({ by: "artery", reason: `run ${run.id}: no corrective obligation could be recorded` });
      continue;
    }
    if (done.created) report.obligations += 1;
    localEvents.push(investigationEvent(`g2:${run.id}:${run.run_attempt ?? 1}:investigation`, done.obl, lc.failure.id, [{ rel: "derived_from", to: `run:${run.id}` }, ...(lc.claim ? [{ rel: "part_of", to: `issue:${lc.claim}` }] : [])], { class: CLASS_G2, owner: lc.owner ?? "unowned: the commit names no agent", investigation: lc.investigation }, nowMs));
    if (lc.unchangedRetry) {
      report.unchanged_retries += 1;
      localEvents.push(
        ev(`g2:${run.id}:${run.run_attempt ?? 1}:unchanged-retry`, "failure.unchanged_retry", `obl:${done.obl.obligation_id}`, nowMs, {
          consequential: true,
          evidence: `the same head ${String(run.head_sha).slice(0, 12)} failed again at the same step (${lc.investigation.located_at?.step}); a known deterministic failure was retried unchanged`,
        }),
      );
    }
    // Seen is an acknowledgement of custody, not merely of attempted work.
    if(commitLifecycle){
      try{await commitLifecycle(localEvents);}
      catch(e){report.refusals.push({by:"lifecycle-custody",reason:`run ${run.id}: ${String(e?.message??e)}`});continue;}
    }else events.push(...localEvents);
    if (lc.signature) await storage.put(sigKey, lc.signature);
    await storage.put(seenKey, nowMs);
    await storage.put(repairKey, true);
  }
  return { events, report };
}

async function corrective(storage, rawKey, payload, nowMs) {
  // The artery bounds idempotency keys at 128 characters: a long signature is kept by its digest.
  const key = rawKey.length <= 120 ? rawKey : `${rawKey.split(":")[0]}:${(await sha256Hex(rawKey)).slice(0, 48)}`;
  const knownId = await storage.get(`${IDEM_PREFIX}${key}`);
  if (knownId) {
    const obl = await storage.get(`${OBL_PREFIX}${knownId}`);
    return obl ? { obl, created: false } : null;
  }
  const c = await createObligation(storage, { idempotency_key: key, producer_id: PRODUCER, capability: "failure.correct", mission_id: key.slice(0, 96), payload, ttl_ms: 86_400_000 }, nowMs);
  return c.body?.obligation ? { obl: c.body.obligation, created: true } : null;
}

function investigationEvent(id, obl, failureId, links, value, nowMs) {
  return ev(id, "failure.investigation", `obl:${obl.obligation_id}`, nowMs, { claim: "evaluation", stage: "captured", links: [{ rel: "evaluates", to: failureId }, ...links], value });
}

/**
 * G3: producers silent past their own declared interval (fold's own stale rule). Each silence is
 * one failure, from the moment it was last heard, carried through D, C, R and O.
 */
export async function tickSilence({ storage, stale, nowMs }) {
  const events = [];
  const report = { class: CLASS_G3, silent: stale.length, obligations: 0, orphans: 0 };
  if ((await ensureProviders(storage, nowMs)).length > 0) return { events, report: { ...report, refused: "a revoked identity stands; silence recorded nowhere new" } };
  for (const p of stale.slice(0, 20)) {
    const since = Number(p.ts ?? p.last_ts ?? 0);
    const key = `${CLASS_G3}:${p.key}@${since}`;
    if (await storage.get(`${SEEN}${key}`)) continue;
    const failId = `g3:${p.key}:${since}`;
    events.push({
      id: failId,
      source: "live-state",
      kind: "producer.silent",
      entity: `producer:${p.key}`,
      t: { occurred: since > 0 ? since : nowMs, observed: nowMs },
      links: [{ rel: "part_of", to: "surface:live-state-producers" }],
      consequential: true,
      evidence: `${p.key} last heard ${since > 0 ? new Date(since).toISOString() : "never"}, interval ${p.interval_s ?? "?"} s`,
      value: { producer: p.key, last_heard_ms: since || null, interval_s: p.interval_s ?? null },
    });
    const done = await corrective(storage, key, { class: CLASS_G3, producer: p.key, since }, nowMs);
    if (!done) {
      report.orphans += 1;
      continue;
    }
    if (done.created) report.obligations += 1;
    events.push(investigationEvent(`${failId}:investigation`, done.obl, failId, [], { class: CLASS_G3, owner: `producer ${p.key}`, investigation: { status: "located", located_at: { producer: p.key, silent_since: since || null }, cause: null, cause_status: "open: silence locates where, not why", unchanged_retry: false } }, nowMs));
    await storage.put(`${SEEN}${key}`, nowMs);
  }
  return { events, report };
}
