#!/usr/bin/env node
// Independently executable acceptance for the trace spine and the Generaliser loop (#8415).
//
//   node scripts/trace-proof.mjs            the loop's real code end to end in a canary world (exit 0 = all held)
//   node scripts/trace-proof.mjs --optimus  how many loop steps did NOT hold (0 = closed)
//   node scripts/trace-proof.mjs --live     certification of production. CERTIFIED only with a fresh
//                                           error-free tick, a passing edge self-test, a live second
//                                           home, a known DoF lease, and real yield in the last 24 h
//                                           verified by the second home AND read back here from GitHub.
//                                           A heartbeat alone never certifies.
//   node scripts/trace-proof.mjs --gha      the second home's duties (release workflow): attest the
//                                           authoritative DoF lease, verify owed yield from GitHub,
//                                           measure propagation on this runner's own clock, keep a
//                                           copy of the record and prove it rebuilds the same view,
//                                           and recover the edge (forced tick, then Telegram) when unfit.
//
// Credentials by name only, never printed: LIVE_STATE_READ_TOKEN, LIVE_STATE_INGEST_TOKEN,
// GITHUB_TOKEN, TELEGRAM_BOT_TOKEN, TELEGRAM_HOME_CHANNEL (read by the door); OIDC from the job.
// Exit: 0 held, 1 failed, 2 BLIND.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const EDGE = process.env.TRACE_EDGE_URL ?? "https://live.meridianlabs.cloud";
const REPO = process.env.GITHUB_REPOSITORY ?? "chidionyema/idp";
const MIN = 60_000;
const sha = (s) => createHash("sha256").update(s).digest("hex");

async function edge(path, { token, method = "GET", body } = {}) {
  const r = await fetch(`${EDGE}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 200) };
  }
  return { status: r.status, ok: r.ok, data };
}

async function githubWrite(path, body) {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (!token) return { ok: false, error: "GITHUB_TOKEN is not set" };
  const r = await fetch(`https://api.github.com${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.ok ? { ok: true, data: await r.json() } : { ok: false, error: `POST ${path.split("?")[0]} HTTP ${r.status}` };
}

async function github(path) {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (!token) return { ok: false, error: "GITHUB_TOKEN is not set" };
  const r = await fetch(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
  return r.ok ? { ok: true, data: await r.json() } : { ok: false, error: `GET ${path.split("?")[0]} HTTP ${r.status}` };
}

// ------------------------------------------------------------------------------------ failover

export const FAILOVER_MARK = "TRACE-FAILOVER v1";
export const RECONCILED_MARK = "TRACE-RECONCILED v1";
export const CUSTODY_ISSUE = 8415;

/** Failover records the second home wrote while the edge was gone, not yet reconciled. */
export function pendingFailovers(comments) {
  const done = new Set();
  for (const c of comments) for (const m of String(c.body ?? "").matchAll(/^TRACE-RECONCILED v1 (\d+)$/gm)) done.add(m[1]);
  return comments.filter((c) => String(c.body ?? "").startsWith(FAILOVER_MARK) && !done.has(String(c.id)));
}

export function parseFailover(comment) {
  const m = /```json\n([\s\S]*?)\n```/.exec(String(comment.body ?? ""));
  if (!m) return [];
  try {
    const d = JSON.parse(m[1]);
    return Array.isArray(d.events) ? d.events : [];
  } catch {
    return [];
  }
}

/** The second home doing the edge's capture itself: failed runs through the same lifecycle. */
export async function failoverEvents(runs, readJobs, readCommit, nowMs, surfaces) {
  const { lifecycle } = await import("../src/failure-lifecycle.mjs");
  const out = [];
  for (const run of runs.slice(0, 20)) {
    const jobs = await readJobs(run.id, run.run_attempt ?? 1);
    const commit = await readCommit(run.head_sha);
    const lc = lifecycle(run, jobs, commit, null, nowMs, surfaces);
    out.push({ ...lc.failure, source: "second-home-failover" });
  }
  return out;
}

// A bounded census, not a sample. An unreadable, truncated or changing enumeration is BLIND.
export async function censusFailures(readGithub, readEntity, repo, nowMs, maxPages = 10) {
  const since = new Date(nowMs - 2 * 3600_000).toISOString();
  const range=encodeURIComponent(since+".."+new Date(nowMs).toISOString());
  const due = new Map();
  const missing = [];
  const missingAttempts = new Map();
  const blind = (reason) => ({ complete: false, reason, window_start_ms: nowMs - 2 * 3600_000, window_end_ms: nowMs, github_failed: [...due.keys()], missing });
  for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
    let expected = null;
    const seen = new Set();
    for (let page = 1; page <= maxPages; page++) {
      const result = await readGithub(`/repos/${repo}/actions/runs?status=${conclusion}&created=${range}&per_page=100&page=${page}`);
      const rows = result?.data?.workflow_runs;
      const total = result?.data?.total_count;
      if (!result?.ok || !Array.isArray(rows) || !Number.isSafeInteger(total) || total < 0 || (expected !== null && total !== expected)) return blind("enumeration unreadable or changed: " + conclusion);
      expected = total;
      for (const run of rows) {
        if (!Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || !Number.isFinite(Date.parse(run.updated_at)) || seen.has(run.id)) return blind("invalid or duplicate run identity: " + conclusion);
        seen.add(run.id);
        if (nowMs - Date.parse(run.updated_at) > 10 * 60_000) {
          if (due.has(run.id)) return blind("run changed conclusion during census");
          due.set(run.id, run.run_attempt);
        }
      }
      if (seen.size === expected) break;
      if (rows.length < 100 || page === maxPages || seen.size > expected) return blind("incomplete enumeration: " + conclusion);
    }
  }
  for (const [id, attempt] of due) {
    const result = await readEntity(id,attempt);
    if(result?.status===404&&result?.data?.error==="failure observation not found"){missing.push(id);missingAttempts.set(id,attempt);continue;}
    if (!result?.ok || !Array.isArray(result?.data?.steps)) return blind("unreadable spine entity: " + id+" HTTP "+(result?.status??"unknown"));
    if (!result.data.steps.some((s) => s.kind === "workflow.failed" && s.entity === `run:${id}` && s.id === `gh:run:${id}:${attempt}:failed`)) { missing.push(id); missingAttempts.set(id,attempt); }
  }
  return { complete: true, window_start_ms: nowMs - 2 * 3600_000, window_end_ms: nowMs, github_failed: [...due.keys()], missing, missing_attempts: [...missingAttempts] };
}

// Repair only exact, independently observed failure attempts; never infer a cause or a pass.
// Reuse the same immutable observation identity as the primary's lifecycle. A raced append
// is not trusted: the caller repeats the entire independent census before attesting.
export async function reconcileMissingFailures(census, readGithub, append, repo, nowMs, surfaces, cap = 20) {
  if (!census.complete || !Array.isArray(census.missing_attempts)) return [];
  const { lifecycle } = await import("../src/failure-lifecycle.mjs");
  const repaired = [];
  for (const [id, attempt] of census.missing_attempts.slice(0, cap)) {
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(attempt) || attempt < 1 || !census.missing.includes(id)) continue;
    const r = await readGithub(`/repos/${repo}/actions/runs/${id}/attempts/${attempt}`);
    const run = r?.data;
    if (!r?.ok || run?.id !== id || run.run_attempt !== attempt || run.status !== "completed" ||
        !["failure", "timed_out", "startup_failure"].includes(run.conclusion) ||
        !/^[0-9a-f]{40}$/.test(run.head_sha ?? "") || !Number.isFinite(Date.parse(run.updated_at)) ||
        Date.parse(run.updated_at) > nowMs) continue;
    const {readRunJobs}=await import("../src/trace-github.mjs");
    const j = await readRunJobs(readGithub,repo,id,attempt);
    if (!j?.ok || !Array.isArray(j.data?.jobs) || j.data.total_count !== j.data.jobs.length) continue;
    const c = await readGithub(`/repos/${repo}/commits/${run.head_sha}`);
    if (!c?.ok || c.data?.sha !== run.head_sha) continue;
    const event = lifecycle(run, j.data.jobs, c.data, null, nowMs, surfaces).failure;
    const receipt = await append([event]);
    if (receipt?.ok && (receipt.data?.accepted === 1 || receipt.data?.duplicates === 1)) repaired.push(id);
  }
  return repaired;
}

// ------------------------------------------------------------------------------------ offline

async function offline() {
  const { selfTest } = await import("../src/generaliser.mjs");
  return selfTest(Date.now());
}

// ------------------------------------------------------------------------------------ certification

async function live() {
  const read = process.env.LIVE_STATE_READ_TOKEN;
  if (!read) {
    console.log("BLIND   certify  LIVE_STATE_READ_TOKEN is not set (read it from the vault by name)");
    return 2;
  }
  const v = await edge("/api/trace", { token: read });
  if (!v.ok) {
    console.log(`FAIL    certify  GET /api/trace HTTP ${v.status}`);
    return 1;
  }
  const view = v.data;
  const now = Date.now();
  const fails = [];
  const g = view.generaliser;
  const age = g ? now - g.at_ms : Infinity;
  if (age > 3 * MIN) fails.push(`last tick ${Math.round(age / 1000)} s ago (needs under 180 s)`);
  if (g?.errors?.length) fails.push(`tick errors: ${g.errors.join(" | ")}`);
  const fit = view.fitness;
  if (!fit || now - fit.at_ms > 15 * MIN || !fit.ok) fails.push(`edge self-test ${fit ? (fit.ok ? "stale" : `failing: ${fit.steps.filter((s) => !s.ok).map((s) => s.name).join(", ")}`) : "never ran"}`);
  if (!fit || fit.second_home_silent) fails.push("second home silent over 45 min");
  if (!view.dof || view.dof.mode === "unknown") fails.push(`DoF lease unknown: ${view.dof?.reason ?? "none"}`);
  const cert = view.certificate;
  if (!cert) fails.push("no certificate computed");
  else for (const p of cert.predicates) if (p.status !== "PASS") fails.push(`${p.id}: ${p.status} (value ${p.value}, target ${p.target})${p.reason ? ` ${p.reason}` : ""}`);
  const yielded = (view.work ?? []).filter((w) => w.entity.startsWith("obl:") && w.stage === "yielded" && now - (w.times?.yielded ?? 0) < 24 * 60 * MIN);
  let readback = null;
  if (yielded.length === 0) fails.push("no obligation reached verified yield in the last 24 h");
  else {
    const l = await edge(`/api/trace/entity?id=${encodeURIComponent(yielded[0].entity)}`, { token: read });
    const executed = (l.data?.steps ?? []).find((s) => s.kind === "obligation.executed");
    const verified = (l.data?.steps ?? []).find((s) => s.kind === "obligation.verified");
    const runId = executed?.value?.run_id;
    if (!verified || verified.source !== "release-observer") fails.push(`${yielded[0].entity} has no verification from the second home`);
    if (!runId) fails.push(`${yielded[0].entity} has no execution receipt`);
    else {
      const r = await github(`/repos/${REPO}/actions/runs/${runId}`);
      readback = r.ok ? `run ${runId} ${r.data.path} ${r.data.event}/${r.data.status}/${r.data.conclusion}` : r.error;
      if (!r.ok || !String(r.data.path).endsWith("merge-when-green.yml")) fails.push(`independent readback of run ${runId}: ${readback}`);
    }
  }
  const rows = [
    ["spine", `${view.events} events, head ${view.head}, view ${String(view.view_sha256).slice(0, 16)}`],
    ["tick", g ? `${Math.round(age / 1000)} s ago, ${g.took_ms} ms, loop ${JSON.stringify(g.loop)}` : "none"],
    ["self-test", fit ? `${fit.ok ? "ok" : "FAIL"} ${Math.round((now - fit.at_ms) / 1000)} s ago` : "none"],
    ["dof", view.dof ? `${view.dof.mode}${view.dof.reason ? `: ${view.dof.reason}` : ""}` : "none"],
    ["invariant", `${view.invariant.count} unevaluated, oldest ${Math.round(view.invariant.oldest_age_ms / 1000)} s`],
    ["yield 24h", `${yielded.length}${readback ? `; readback ${readback}` : ""}`],
  ];
  for (const [k, val] of rows) console.log(`${k.padEnd(10)} ${val}`);
  for (const [src, hops] of Object.entries(view.latency ?? {})) for (const [hop, x] of Object.entries(hops)) if (x.n) console.log(`latency    ${src} ${hop} n=${x.n} p50=${x.p50} p95=${x.p95} p99=${x.p99} max=${x.max} ms`);
  const il = view.independent_latency;
  if (il) for (const k of ["ack_ms", "push_ms", "visible_ms"]) if (il[k]?.n) console.log(`measured   ${k} n=${il[k].n} p50=${il[k].p50} p95=${il[k].p95} p99=${il[k].p99} max=${il[k].max} ms (second home's clock)`);
  if (fails.length === 0) {
    console.log("CERTIFIED");
    return 0;
  }
  for (const f of fails) console.log(`NOT CERTIFIED  ${f}`);
  return 1;
}

// ------------------------------------------------------------------------------------ second home

// Through the estate's one Telegram door (bin/estate-fleet-telegram, GOV-016): this file never
// names the API. Credentials by name: TELEGRAM_BOT_TOKEN, TELEGRAM_HOME_CHANNEL.
async function telegram(text) {
  try {
    execFileSync("python3", ["bin/estate-fleet-telegram", "send", text], { encoding: "utf8", timeout: 30_000 });
    return "sent";
  } catch (e) {
    return `door exited ${e?.status ?? "?"}`;
  }
}

async function probeLatency(read, ingest) {
  const id = `wd:gha:probe:${process.env.GITHUB_RUN_ID ?? "local"}:${Date.now()}`;
  let pushAt = null;
  let ws = null;
  const opened = new Promise((resolve) => {
    try {
      ws = new WebSocket(`${EDGE.replace(/^http/, "ws")}/ws`, ["estate-bearer", read]);
      ws.onopen = () => resolve(true);
      ws.onerror = () => resolve(false);
      ws.onmessage = (m) => {
        try {
          if (JSON.parse(m.data).type === "trace" && pushAt === null) pushAt = Date.now();
        } catch {
          /* not ours */
        }
      };
    } catch {
      resolve(false);
    }
  });
  const wsOk = await Promise.race([opened, new Promise((r) => setTimeout(() => r(false), 5000))]);
  const t0 = Date.now();
  const a = await edge("/api/trace/append", { token: ingest, method: "POST", body: [{ id, source: "watchdog-gha", kind: "watchdog.probe", entity: "watchdog:gha", t: { occurred: t0, observed: t0 } }] });
  const ack = Date.now() - t0;
  let visible = null;
  for (let i = 0; i < 80 && visible === null; i++) {
    const r = await edge(`/api/trace/entity?id=watchdog:gha`, { token: read });
    if ((r.data?.steps ?? []).some((s) => s.id === id)) visible = Date.now() - t0;
    else await new Promise((res) => setTimeout(res, 250));
  }
  for (let i = 0; i < 20 && wsOk && pushAt === null; i++) await new Promise((res) => setTimeout(res, 250));
  try {
    ws?.close();
  } catch {
    /* closed */
  }
  return { ok: a.ok && visible !== null, ack_ms: a.ok ? ack : null, visible_ms: visible, push_ms: pushAt !== null ? pushAt - t0 : null, ws: wsOk };
}

// Independently exercise the actual trace door, without touching founder instructions.
export async function probeConscience(call, nonce, now = Date.now) {
  const started = now();
  if (!/^[a-z0-9-]{8,64}$/.test(nonce)) throw Error("invalid conscience probe nonce");
  const entity = `watchdog:conscience:${nonce}`;
  const event = { id: `${entity}:positive`, entity, kind: "watchdog.probe", source: "watchdog-gha",
    t: { occurred: started, observed: started }, value: { nonce, canary: true } };
  const checks = [];
  const check = (id, ok) => checks.push({ id, ok: ok === true });
  const before = await call("/health");
  const sha = before.data?.commit_sha;
  const artifact = before.data?.artifact_sha256;
  if (!before.ok || !/^[a-f0-9]{40}$/.test(sha ?? "") || !/^[a-f0-9]{64}$/.test(artifact ?? "")) {
    return { status: "BLIND", checks, reason: "unbound production revision" };
  }
  const append = (e) => call("/api/trace/append", e);
  const positive = await append(event);
  check("positive-admitted", positive.status === 200 && positive.data?.accepted === 1 && positive.data?.conflicts?.length === 0);
  const duplicate = await append(event);
  check("exact-replay-idempotent", duplicate.status === 200 && duplicate.data?.accepted === 0 && duplicate.data?.duplicates === 1);
  const conflict = await append({ ...event, value: { ...event.value, nonce: `${nonce}-changed` } });
  check("changed-replay-conflicts", conflict.status === 200 && conflict.data?.accepted === 0 && conflict.data?.conflicts?.includes(event.id));
  const negatives = [
    ["missing-evidence", { ...event, id: `${entity}:missing`, consequential: true }, /carries its evidence/],
    ["foreign-retraction", { ...event, id: `${entity}:foreign`, source: "canary-foreign", claim: "retraction", links: [{ rel: "supersedes", to: event.id }] }, /cannot retract/],
    ["hypothesis-stage", { ...event, id: `${entity}:hypothesis`, claim: "hypothesis", stage: "yielded" }, /hypothesis cannot move work/],
  ];
  for (const [name, e, reason] of negatives) {
    const result = await append(e);
    check(name, result.status === 422 && result.data?.accepted === 0 && result.data?.refused?.some(x => reason.test(x.problem)));
  }
  const read = await call(`/api/trace/entity?id=${encodeURIComponent(entity)}`);
  const rows = read.data?.steps;
  check("immutable-readback", read.status === 200 && Array.isArray(rows) && rows.length === 1 &&
    rows[0].id === event.id && rows[0].source === event.source && rows[0].value?.nonce === nonce &&
    rows[0].value?.canary === true && rows[0].t?.occurred === started &&
    Number.isSafeInteger(rows[0].t?.committed));
  const after = await call("/health");
  if (!after.ok || after.data?.commit_sha !== sha || after.data?.artifact_sha256 !== artifact) {
    return { status: "BLIND", checks, reason: "production revision changed during probe" };
  }
  return { status: checks.every(c => c.ok) ? "PASS" : "FAIL", checks, surface: "surface:conscience",
    target_sha: sha, artifact_sha256: artifact, challenge: nonce, started_at_ms: started, ended_at_ms: now(), scope: "trace admission, immutability and rejection only" };
}

async function gha() {
  const read = process.env.LIVE_STATE_READ_TOKEN;
  const ingest = process.env.LIVE_STATE_INGEST_TOKEN;
  if (!read || !ingest) {
    console.log("BLIND   second-home  LIVE_STATE_READ_TOKEN and LIVE_STATE_INGEST_TOKEN are required");
    return 2;
  }
  const { attest } = await import("./trace-attest.mjs");
  const { judge } = await import("../src/generaliser.mjs");
  const { foldTrace, canonicalView } = await import("../src/trace-spine.mjs");
  const fails = [];

  // 1. The authoritative DoF lease, as bin/dof-gate computes it on main.
  let lease = null;
  try {
    lease = JSON.parse(execFileSync("python3", ["bin/dof-gate", "--lease"], { encoding: "utf8", timeout: 60_000 }));
  } catch (e) {
    const out = String(e?.stdout ?? "");
    try {
      lease = JSON.parse(out); // exit 3 is repair-only, still a lease
    } catch {
      fails.push(`dof-gate --lease: ${String(e?.message ?? e).slice(0, 160)}`);
    }
  }
  if (lease) {
    const a = await attest({ type: "dof.lease", lease });
    console.log(a.line.slice(0, 240));
    if (a.code !== 0) fails.push("DoF lease attestation refused");
  }

  // 0. Is the primary there at all? If not, this home captures failures itself and keeps them on
  // GitHub (an issue comment on the custody issue) until the edge is back to take them.
  const health = await edge("/api/trace/certificate").catch(() => ({ ok: false, status: 0 }));
  if (!health.ok) {
    const since = new Date(Date.now() - 2 * 3600_000).toISOString();
    const runs = await github(`/repos/${REPO}/actions/runs?status=failure&created=%3E%3D${encodeURIComponent(since)}&per_page=30`);
    const surfaces = JSON.parse((await import("node:fs")).readFileSync("catalog/failure-surfaces.json", "utf8")).surfaces;
    const evs = runs.ok
      ? await failoverEvents(runs.data.workflow_runs ?? [], async (id,attempt) => (await (await import("../src/trace-github.mjs")).readRunJobs(github,REPO,id,attempt)).data?.jobs ?? null, async (sha) => (await github(`/repos/${REPO}/commits/${sha}`)).data ?? null, Date.now(), surfaces)
      : [];
    const body = `${FAILOVER_MARK}\nedge unreachable (HTTP ${health.status}); ${evs.length} failure(s) captured by the second home, run ${process.env.GITHUB_RUN_ID ?? "local"}\n\n\`\`\`json\n${JSON.stringify({ events: evs })}\n\`\`\``;
    const r = await githubWrite(`/repos/${REPO}/issues/${CUSTODY_ISSUE}/comments`, { body });
    console.log(`failover edge unreachable; ${evs.length} failure(s) kept on #${CUSTODY_ISSUE} (${r.ok ? "written" : r.error})`);
    console.log(`telegram ${await telegram(`Trace edge unreachable (HTTP ${health.status}); the second home captured ${evs.length} failure(s) and holds them for reconciliation. ${EDGE}/trace`)}`);
    return 1;
  }
  // Back from a failover: give the edge what this home held, by the same ids (idempotent).
  const comments = await github(`/repos/${REPO}/issues/${CUSTODY_ISSUE}/comments?per_page=100&since=${encodeURIComponent(new Date(Date.now() - 7 * 86_400_000).toISOString())}`);
  for (const c of comments.ok ? pendingFailovers(comments.data) : []) {
    const evs = parseFailover(c);
    const a = evs.length ? await edge("/api/trace/append", { token: ingest, method: "POST", body: evs }) : { ok: true, data: { accepted: 0 } };
    if (a.ok) await githubWrite(`/repos/${REPO}/issues/${CUSTODY_ISSUE}/comments`, { body: `${RECONCILED_MARK} ${c.id}\n${a.data.accepted} new, ${a.data.duplicates ?? 0} already present` });
    console.log(`reconcile failover ${c.id}: ${a.ok ? `${a.data.accepted} appended` : `HTTP ${a.status}`}`);
  }

  // The existing second home records a bounded runtime probe, not a declaration of certification.
  const { randomUUID } = await import("node:crypto");
  const nonce = randomUUID();
  let conscience;
  try {
    conscience = await probeConscience((path, event) => edge(path, { token: event ? ingest : read, method: event ? "POST" : "GET", body: event }), nonce);
  } catch (e) {
    conscience = { status: "BLIND", checks: [], reason: String(e?.message ?? e).slice(0, 160) };
  }
  console.log("conscience-runtime " + JSON.stringify(conscience));
  if (conscience.status !== "PASS") fails.push("Conscience runtime probe " + conscience.status);

  // Complete bounded census of the declared two-hour creation window, never a truncated sample.
  const coverageAt = Date.now();
  let census;
  try {
    const readEntity = (id,attempt) => edge(`/api/trace/entity?id=${encodeURIComponent(`run:${id}`)}&failure_attempt=${attempt}`, { token: read });
    census = await censusFailures(github, readEntity, REPO, coverageAt);
    if (census.complete && census.missing.length) {
      const surfaces = JSON.parse((await import("node:fs")).readFileSync("catalog/failure-surfaces.json", "utf8")).surfaces;
      const repaired = await reconcileMissingFailures(census, github, events => edge("/api/trace/append", { token: ingest, method: "POST", body: events }), REPO, coverageAt, surfaces);
      console.log(`coverage reconciliation: ${repaired.length} exact observations appended; independent readback required`);
      census = await censusFailures(github, readEntity, REPO, coverageAt);
    }
  } catch (e) {
    census = { complete: false, reason: String(e?.message ?? e).slice(0, 160), window_start_ms: coverageAt - 2 * 3600_000, window_end_ms: coverageAt, github_failed: [], missing: [] };
  }
  delete census.missing_attempts; // internal repair input, not part of the certificate schema
  census.runtime_diagnostics = { conscience }; // diagnostic only; never credit coverage from this payload
  const cov = await attest({ type: "observation", events: [{ id: `wd:gha:coverage:${coverageAt}`, kind: "coverage.check", entity: "watchdog:gha", t: { occurred: coverageAt, observed: Date.now() }, value: census }] });
  console.log(`coverage ${census.github_failed.length} due run(s), ${census.missing.length} missing; complete=${census.complete} -> ${cov.code === 0 ? "attested" : "refused"}`);
  if (!census.complete || census.missing.length || cov.code !== 0) fails.push(`coverage failed: ${census.reason ?? census.missing.join(",")}`);

  // 2. Owed verifications, judged from this home's own reads of GitHub and git.
  const pending = await edge("/api/trace/pending", { token: read });
  for (const p of pending.data?.pending ?? []) {
    const run = p.run_id ? await github(`/repos/${REPO}/actions/runs/${p.run_id}`) : { ok: false };
    const pull = p.pr ? await github(`/repos/${REPO}/pulls/${p.pr}`) : { ok: true, data: null };
    let ancestry = null;
    if (pull.ok && pull.data?.merge_commit_sha) {
      try {
        execFileSync("git", ["fetch", "--quiet", "origin", "main"], { timeout: 60_000 });
        execFileSync("git", ["merge-base", "--is-ancestor", pull.data.merge_commit_sha, "FETCH_HEAD"], { timeout: 20_000 });
        ancestry = true;
      } catch (e) {
        ancestry = e?.status === 1 ? false : null;
      }
    }
    const j = await judge(p, pull.ok ? pull.data : null, run.ok ? run.data : null, { ancestry });
    const a = await attest({ type: "verification", obligation_id: p.obligation_id, ...j });
    console.log(`verify  ${p.obligation_id} ${j.verdict}: ${j.evidence} -> ${a.code === 0 ? "recorded" : a.line.slice(0, 160)}`);
  }

  // 3. Fitness, propagation on this clock, and recovery.
  let fit = await edge("/api/trace/fitness", { token: read });
  let view = await edge("/api/trace", { token: read });
  const unfit = () => !fit.ok || !fit.data?.ok || !view.ok || Date.now() - (view.data?.generaliser?.at_ms ?? 0) > 3 * MIN;
  let recovered = null;
  if (unfit()) {
    const t = await edge("/api/trace/tick", { token: ingest, method: "POST", body: {} });
    fit = await edge("/api/trace/fitness", { token: read });
    view = await edge("/api/trace", { token: read });
    recovered = !unfit();
    const msg = `Generaliser edge was unfit; forced tick HTTP ${t.status}; ${recovered ? "recovered" : "STILL UNFIT"} (${EDGE}/trace)`;
    console.log(`recover ${msg}`);
    if (!recovered) {
      fails.push("edge unfit after a forced tick");
      console.log(`telegram ${await telegram(msg)}`);
    }
  }
  const lat = await probeLatency(read, ingest);
  console.log(`latency ack ${lat.ack_ms} ms, push ${lat.push_ms} ms, visible ${lat.visible_ms} ms (this runner's clock)`);
  if (!lat.ok) fails.push("probe event never became visible");
  const now = Date.now();
  const hb = await attest({
    type: "observation",
    events: [
      { id: `wd:gha:${process.env.GITHUB_RUN_ID ?? "local"}:hb:${now}`, kind: "watchdog.gha", entity: "watchdog:gha", t: { occurred: now, observed: now }, value: { fitness_ok: fit.data?.ok === true, recovered } },
      { id: `wd:gha:${process.env.GITHUB_RUN_ID ?? "local"}:lat:${now}`, kind: "watchdog.latency", entity: "watchdog:gha", t: { occurred: now, observed: now }, value: { ack_ms: lat.ack_ms, push_ms: lat.push_ms, visible_ms: lat.visible_ms } },
    ],
  });
  console.log(hb.line.slice(0, 200));

  // 4. A second physical copy of the record, and proof it rebuilds the identical view.
  const records = [];
  let batches = {};
  let after = "";
  for (let i = 0; i < 200; i++) {
    const page = await edge(`/api/trace/export?after=${encodeURIComponent(after)}&limit=2000`, { token: read });
    if (!page.ok) {
      fails.push(`export HTTP ${page.status}`);
      break;
    }
    records.push(...page.data.records);
    if (page.data.batches) batches = page.data.batches;
    if (!page.data.next) break;
    after = page.data.next;
  }
  const at = Date.now();
  const projections = Object.fromEntries(Object.entries(batches).filter(([, b]) => typeof b?.projected === "number").map(([k, b]) => [Number(k), b.projected]));
  const local = sha(canonicalView(foldTrace(records, at, { projections })));
  const remote = await edge(`/api/trace?at=${at}`, { token: read });
  const same = remote.data?.view_sha256 === local;
  const file = process.env.TRACE_EXPORT_FILE ?? "trace-export.json";
  writeFileSync(file, JSON.stringify({ exported_at_ms: at, records, batches, view_sha256: local }));
  console.log(`copy    ${records.length} records -> ${file}; rebuilt view ${same ? "IDENTICAL" : "DIFFERS"} (${local.slice(0, 16)})`);
  if (!same) fails.push("the copy does not rebuild the live view");

  for (const f of fails) console.log(`FAIL    second-home  ${f}`);
  return fails.length === 0 ? 0 : 1;
}

const direct = import.meta.url === `file://${process.argv[1]}`;
const arg = direct ? process.argv[2] : "--imported";
if (arg === "--certificate-failing") {
  const c = await edge("/api/trace/certificate").catch(() => ({ ok: false }));
  if (!c.ok) {
    console.log("BLIND   certificate unreachable");
    process.exit(2);
  }
  console.log(c.data.failing);
  process.exit(0);
}
if (arg === "--live") process.exit(await live());
else if (arg === "--gha") process.exit(await gha());
else if (arg !== "--imported") {
  const steps = await offline();
  const open = steps.filter(([, ok]) => !ok).length;
  if (arg === "--optimus") console.log(open);
  else for (const [name, ok] of steps) console.log(`${ok ? "PASS" : "FAIL"}    ${name}`);
  process.exit(open === 0 ? 0 : 1);
}
