// Observes every sync that can be observed from here and turns what it sees into heartbeat beats
// (idp#8165). Pure and injectable: `fetchFn` and `now` are arguments, so every failure mode below is
// testable with no network.
//
// The beat carries the VERDICT, because the engine judges liveness from when a beat arrived, not from
// when the sync last worked. A probe that re-posted "OK" for a sync whose last success was three days
// ago would show it green. So a sync that failed, or is older than its allowed age, is posted as an
// anomaly beat, and a sync the probe cannot observe posts NOTHING and stays BLIND with the reason
// printed. Nothing here ever turns "could not look" into "looked and it was fine".

const API = "https://api.github.com";
const FINISHED = new Set(["success", "failure", "timed_out", "startup_failure"]);

/** Grade a workflow's completed runs, newest first. Cancelled and skipped runs prove nothing. */
export function gradeWorkflowRuns({ runs, maxAgeS, now }) {
  const judged = (Array.isArray(runs) ? runs : []).filter((r) => r && FINISHED.has(r.conclusion));
  if (judged.length === 0) return { observable: false, reason: "no finished run to judge" };
  const latest = judged[0];
  const at = Date.parse(latest.updated_at ?? latest.created_at ?? "");
  if (!Number.isFinite(at)) return { observable: false, reason: "latest run has no usable timestamp" };
  const lastSuccess = judged.find((r) => r.conclusion === "success");
  let consecutiveFailures = 0;
  for (const r of judged) {
    if (r.conclusion === "success") break;
    consecutiveFailures += 1;
  }
  const ageS = Math.max(0, Math.round((now - at) / 1000));
  const metrics = {
    conclusion: latest.conclusion,
    run_id: latest.id ?? null,
    run_url: latest.html_url ?? null,
    age_s: ageS,
    last_success_at: lastSuccess ? (lastSuccess.updated_at ?? lastSuccess.created_at ?? null) : null,
    consecutive_failures: consecutiveFailures,
  };
  if (latest.conclusion !== "success") {
    return { observable: true, tempo_kind: "anomaly", verdict: "FAIL", exit_code: 1, metrics };
  }
  if (Number.isFinite(maxAgeS) && ageS > maxAgeS) {
    return { observable: true, tempo_kind: "anomaly", verdict: "OVERDUE", exit_code: 1, metrics };
  }
  return { observable: true, tempo_kind: "heartbeat", verdict: "OK", exit_code: 0, metrics };
}

export function beatFor(entity, grade, now) {
  return {
    entity_id: entity.entity_id,
    tempo_kind: grade.tempo_kind,
    verdict: grade.verdict,
    exit_code: grade.exit_code,
    source: "sync-probe",
    device_ts: now,
    interval_s: entity.interval_s,
    metrics: grade.metrics,
  };
}

async function readRuns({ probe, fetchFn, token }) {
  const url = `${API}/repos/${probe.repo}/actions/workflows/${probe.workflow}/runs?status=completed&per_page=20`;
  const headers = { accept: "application/vnd.github+json", "user-agent": "estate-sync-probe" };
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetchFn(url, { headers, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    return { ok: false, reason: `GitHub unreachable: ${e.message}` };
  }
  if (res.status === 404) {
    return { ok: false, reason: `${probe.repo} or ${probe.workflow} is not readable without a token (private or missing)` };
  }
  if (res.status === 403 || res.status === 429) {
    return { ok: false, reason: `GitHub refused the read (HTTP ${res.status}): rate limited or needs a token` };
  }
  if (!res.ok) return { ok: false, reason: `GitHub answered HTTP ${res.status}` };
  let body;
  try {
    body = await res.json();
  } catch (e) {
    return { ok: false, reason: `GitHub answer was not JSON: ${e.message}` };
  }
  if (!body || !Array.isArray(body.workflow_runs)) return { ok: false, reason: "GitHub answer had no workflow_runs" };
  return { ok: true, runs: body.workflow_runs };
}

/**
 * A workflow with an "unconfigured" job finishes SUCCESS while doing nothing when its repo variables are
 * unset. Success of that run proves nothing, so the latest run's jobs are read: if the unconfigured job is
 * the one that ran, the sync is UNCONFIGURED, an anomaly, never green.
 */
async function readRanUnconfigured({ probe, runId, fetchFn, token }) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "estate-sync-probe" };
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetchFn(`${API}/repos/${probe.repo}/actions/runs/${runId}/jobs?per_page=20`, { headers, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    return { ok: false, reason: `GitHub unreachable while reading jobs: ${e.message}` };
  }
  if (!res.ok) return { ok: false, reason: `GitHub answered HTTP ${res.status} reading the jobs of run ${runId}` };
  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, reason: "GitHub jobs answer was not JSON" };
  }
  if (!body || !Array.isArray(body.jobs)) return { ok: false, reason: "GitHub jobs answer had no jobs" };
  return { ok: true, unconfigured: body.jobs.some((j) => j?.name === probe.unconfigured_job && j?.conclusion === "success") };
}

/** The edge host is the live-state host with its first label swapped, so no DNS zone is typed here. */
export function edgeUrl(base, label, path) {
  try {
    const u = new URL(base);
    const parts = u.hostname.split(".");
    if (parts.length < 3) return null;
    parts[0] = label;
    return `${u.protocol}//${parts.join(".")}${path}`;
  } catch {
    return null;
  }
}

/**
 * Grade an edge door. GREEN needs BOTH: the door answers armed, AND bytes were delivered within the
 * allowed age. A door that answers /health but has received nothing is STALE_NO_DELIVERY, an anomaly:
 * /health alone would have read green through fifteen days of total silence.
 */
export function gradeEdgeHealth({ httpStatus, body, require, delivery = null, maxAgeS = null, now = Date.now() }) {
  const metrics = { http_status: httpStatus, ...Object.fromEntries(Object.keys(require).map((k) => [k, body?.[k] ?? null])) };
  const armed = httpStatus === 200 && body && Object.entries(require).every(([k, v]) => body[k] === v);
  if (!armed) return { observable: true, tempo_kind: "anomaly", verdict: "FAIL", exit_code: 1, metrics };
  if (maxAgeS === null) return { observable: true, tempo_kind: "heartbeat", verdict: "OK", exit_code: 0, metrics };
  metrics.last_delivery_at = delivery ? new Date(delivery.at).toISOString() : null;
  metrics.last_delivery_sha = delivery?.sha ?? null;
  metrics.last_delivery_ref = delivery?.ref ?? null;
  metrics.delivery_age_s = delivery ? Math.max(0, Math.round((now - delivery.at) / 1000)) : null;
  if (!delivery || metrics.delivery_age_s > maxAgeS) {
    return { observable: true, tempo_kind: "anomaly", verdict: "STALE_NO_DELIVERY", exit_code: 1, metrics };
  }
  return { observable: true, tempo_kind: "heartbeat", verdict: "OK", exit_code: 0, metrics };
}

/** Newest commit on any of the intake refs: the proof that bytes landed, which /health can never give. */
async function readDelivery({ delivery, fetchFn, token }) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "estate-sync-probe" };
  if (token) headers.authorization = `Bearer ${token}`;
  let newest = null;
  for (const ref of delivery.refs) {
    let res;
    try {
      res = await fetchFn(`${API}/repos/${delivery.repo}/commits?sha=${encodeURIComponent(ref)}&per_page=1`, { headers, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      return { ok: false, reason: `GitHub unreachable while reading delivery: ${e.message}` };
    }
    if (res.status === 404 || res.status === 409) continue; // the ref does not exist: nothing was delivered on it
    if (!res.ok) return { ok: false, reason: `GitHub answered HTTP ${res.status} reading delivery on ${ref}` };
    let body;
    try {
      body = await res.json();
    } catch {
      return { ok: false, reason: `GitHub delivery answer for ${ref} was not JSON` };
    }
    const at = Date.parse(body?.[0]?.commit?.committer?.date ?? "");
    if (Number.isFinite(at) && (newest === null || at > newest.at)) newest = { at, sha: body[0].sha ?? null, ref };
  }
  return { ok: true, newest };
}

async function readEdge({ probe, base, fetchFn }) {
  const url = edgeUrl(base, probe.label, probe.path);
  if (!url) return { ok: false, reason: "no live-state origin to derive the edge host from" };
  let res;
  try {
    res = await fetchFn(url, { headers: { "user-agent": "estate-sync-probe" }, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    return { ok: false, reason: `edge unreachable from the probe: ${e.message}` };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { ok: true, httpStatus: res.status, body };
}

/** Never throws: a sync that cannot be observed is reported, not raised. */
export async function probeSyncs({ entities, fetchFn = fetch, now = Date.now(), token = "", base = "" }) {
  const beats = [];
  const report = [];
  for (const entity of entities) {
    const probe = entity.sync?.probe;
    if (!probe || probe.kind === "none") {
      report.push({ id: entity.entity_id, status: "BLIND", detail: probe?.reason ?? "no probe declared" });
      continue;
    }
    if (probe.kind === "edge_health") {
      const edgeRead = await readEdge({ probe, base, fetchFn });
      if (!edgeRead.ok) {
        report.push({ id: entity.entity_id, status: "BLIND", detail: edgeRead.reason });
        continue;
      }
      let delivered = null;
      if (probe.delivery) {
        const dRead = await readDelivery({ delivery: probe.delivery, fetchFn, token });
        if (!dRead.ok) {
          report.push({ id: entity.entity_id, status: "BLIND", detail: dRead.reason });
          continue;
        }
        delivered = dRead.newest;
      }
      const edgeGrade = gradeEdgeHealth({
        httpStatus: edgeRead.httpStatus, body: edgeRead.body, require: probe.require,
        delivery: delivered, maxAgeS: probe.delivery ? probe.delivery.max_age_s : null, now,
      });
      beats.push(beatFor(entity, edgeGrade, now));
      const seen = edgeGrade.metrics.last_delivery_at ? `last delivery ${edgeGrade.metrics.last_delivery_at}` : "no delivery on record";
      report.push({ id: entity.entity_id, status: edgeGrade.verdict, detail: `edge answered HTTP ${edgeRead.httpStatus}; ${seen}` });
      continue;
    }
    if (probe.kind !== "github_workflow") {
      report.push({ id: entity.entity_id, status: "BLIND", detail: `unknown probe kind ${probe.kind}` });
      continue;
    }
    const read = await readRuns({ probe, fetchFn, token });
    if (!read.ok) {
      report.push({ id: entity.entity_id, status: "BLIND", detail: read.reason });
      continue;
    }
    const grade = gradeWorkflowRuns({ runs: read.runs, maxAgeS: probe.max_age_s, now });
    if (!grade.observable) {
      report.push({ id: entity.entity_id, status: "BLIND", detail: grade.reason });
      continue;
    }
    if (probe.unconfigured_job && grade.verdict === "OK") {
      const un = await readRanUnconfigured({ probe, runId: grade.metrics.run_id, fetchFn, token });
      if (!un.ok) {
        report.push({ id: entity.entity_id, status: "BLIND", detail: un.reason });
        continue;
      }
      if (un.unconfigured) {
        grade.tempo_kind = "anomaly";
        grade.verdict = "UNCONFIGURED";
        grade.exit_code = 1;
        grade.metrics.unconfigured = true;
      }
    }
    beats.push(beatFor(entity, grade, now));
    report.push({ id: entity.entity_id, status: grade.verdict, detail: grade.verdict === "UNCONFIGURED" ? "the run succeeded by doing nothing: its repo variables are unset" : `last run ${grade.metrics.conclusion}, ${grade.metrics.age_s}s old` });
  }
  return { beats, report };
}
