// Certification of the failure law as executable predicates (#8415, review 08:49): every predicate
// is computed against the full register of failure-producing surfaces (the denominator), and an
// unknown is a failure, never an exclusion. CERTIFIED only when every predicate holds.
//
//   for every observed failure f:  D(f) and C(f) and R(f) and O(f)
//   uncaptured = 0, unsupported causes = 0, unchanged retries = 0, unclassified = 0,
//   recurrences of eliminated classes = 0, unmapped critical surfaces = 0,
//   independently verified coverage of critical surfaces = 100%

import { FAILURE_KINDS } from "./failure-lifecycle.mjs";

// Capture mechanisms that exist in code and run on a schedule the estate does not depend on a
// person for. A surface whose capture is not one of these is unmapped.
export const CAPTURE_IMPLEMENTED = Object.freeze(["gha-workflow", "edge-self-test", "watchdog-heartbeat", "live-state-producer"]);
// Captures the second home can check without trusting the edge (its own GitHub reads, its own clock).
export const INDEPENDENTLY_VERIFIABLE = Object.freeze(["gha-workflow", "watchdog-heartbeat"]);
export const COVERAGE_FRESH_MS = 2 * 60 * 60 * 1000;

const P = (id, text, value, target, ok, reason = null) => ({ id, text, value, target, status: value === null ? "BLIND" : ok ? "PASS" : "FAIL", reason });

/**
 * `events` are stored spine records; `surfaces` the register; `coverage` the newest second-home
 * coverage check ({at_ms, github_failed: [ids], missing: [ids]}) or null; `invariant` the fold's.
 */
export function certify({ events, surfaces, coverage, invariant, secondHomeLastMs, nowMs }) {
  const failures = events.filter((e) => FAILURE_KINDS.includes(e.kind));
  const evaluatedBy = new Map();
  for (const e of events) for (const l of e.links ?? []) if (l.rel === "evaluates") evaluatedBy.set(l.to, e);
  const noD = failures.filter((f) => !(f.links ?? []).some((l) => l.rel === "derived_from" || l.rel === "part_of"));
  // Capture and causal enrichment are separate immutable records. Count only a
  // trusted, exact-attempt investigation that binds back to the original head.
  const causal = new Set();
  const byId = new Map(failures.map(f => [f.id, f]));
  for (const e of events) {
    if (e.kind !== "failure.investigation" || e.source !== "generaliser" || e.value?.class !== "workflow-run-failed") continue;
    const inv = e.value.investigation;
    const step = inv?.located_at;
    if (!step || typeof step.job !== "string" || !step.job.trim() ||
        !Number.isSafeInteger(step.job_id) || step.job_id < 1) continue;
    for (const l of e.links ?? []) {
      if (l.rel !== "evaluates") continue;
      const f = byId.get(l.to);
      if (f?.kind !== "workflow.failed" || f.source !== "github-live" ||
          !/^[0-9a-f]{40}$/.test(f.value?.head_sha ?? "") ||
          inv.dependency?.commit !== f.value.head_sha ||
          inv.dependency?.branch !== f.value.branch ||
          !Number.isSafeInteger(f.value.attempt) || f.value.attempt < 1 ||
          ![`g2:${f.entity.slice(4)}:${f.value.attempt}:investigation`,
            `g2:${f.entity.slice(4)}:${f.value.attempt}:investigation:causal-repair`].includes(e.id) ||
          !f.entity.startsWith("run:") ||
          f.id !== `gh:${f.entity}:${f.value.attempt}:failed` ||
          !Number.isFinite(e.t?.committed) || !Number.isFinite(f.t?.committed) ||
          e.t.committed < f.t.committed) continue;
      causal.add(f.id);
    }
  }
  const noC = failures.filter((f) => !(f.value?.failed || f.value?.last_heard_ms !== undefined || causal.has(f.id)));
  const noR = failures.filter((f) => evaluatedBy.get(f.id)?.kind !== "failure.investigation");
  const noO = failures.filter((f) => !String(evaluatedBy.get(f.id)?.entity ?? "").startsWith("obl:"));
  const unsupported = events.filter((e) => {
    const inv = e.value?.investigation;
    const attr = e.value?.attribution;
    return (inv && inv.cause !== null && inv.cause !== undefined && !inv.confirmed_by) || (attr && attr.cause && !attr.confirmed_by);
  });
  const retries = events.filter((e) => e.kind === "failure.unchanged_retry" && !evaluatedBy.has(e.id));
  const critical = surfaces.filter((s) => s.critical);
  const unmapped = critical.filter((s) => !CAPTURE_IMPLEMENTED.includes(s.capture));
  // Old sampled records, future timestamps and missing arrays are not complete evidence.
  const fresh = coverage?.complete === true &&
    Number.isSafeInteger(coverage.at_ms) && coverage.at_ms <= nowMs &&
    nowMs - coverage.at_ms < COVERAGE_FRESH_MS &&
    Number.isSafeInteger(coverage.window_start_ms) && Number.isSafeInteger(coverage.window_end_ms) &&
    coverage.window_end_ms <= coverage.at_ms && nowMs - coverage.window_end_ms < COVERAGE_FRESH_MS &&
    coverage.window_end_ms - coverage.window_start_ms === COVERAGE_FRESH_MS &&
    Array.isArray(coverage.github_failed) && Array.isArray(coverage.missing) &&
    new Set(coverage.github_failed).size === coverage.github_failed.length &&
    coverage.github_failed.every(Number.isSafeInteger) &&
    coverage.missing.every((id) => coverage.github_failed.includes(id));
  const homeFresh = Number.isSafeInteger(secondHomeLastMs) && secondHomeLastMs > 0 &&
    secondHomeLastMs <= nowMs && nowMs - secondHomeLastMs < 45 * 60 * 1000;
  const verified = critical.filter(
    (s) => (s.id.startsWith("workflow:") && s.capture === "gha-workflow" && fresh && (coverage.missing ?? []).length === 0) || (s.capture === "watchdog-heartbeat" && homeFresh),
  );
  const predicates = [
    P("uncaptured_failures", "failures GitHub recorded that the spine did not capture (second home's count)", fresh ? (coverage.missing ?? []).length : null, 0, fresh && (coverage.missing ?? []).length === 0, fresh ? null : "no fresh complete bounded census from the second home"),
    P("failures_without_dependency_trace", "D(f)", noD.length, 0, noD.length === 0),
    P("failures_without_causal_trace", "C(f)", noC.length, 0, noC.length === 0),
    P("failures_without_owned_investigation", "R(f)", noR.length, 0, noR.length === 0),
    P("failures_without_corrective_obligation", "O(f)", noO.length, 0, noO.length === 0),
    P("unsupported_root_cause_assertions", "causes asserted without a confirming intervention", unsupported.length, 0, unsupported.length === 0),
    P("unchanged_deterministic_retries", "known deterministic failures retried unchanged and not evaluated", retries.length, 0, retries.length === 0),
    P("unclassified_consequential_observations", "consequential observations with no evaluation", invariant.count, 0, invariant.count === 0),
    P("recurrences_of_eliminated_classes", "failures matching a class certified eliminated", null, 0, false, "no class carries an executable signature yet, so recurrence cannot be measured"),
    P("unmapped_critical_surfaces", `critical surfaces with no capture: ${unmapped.map((s) => s.id).join(", ")}`.slice(0, 400), unmapped.length, 0, unmapped.length === 0),
    P("independently_verified_coverage", "share of critical surfaces whose capture the second home verified itself", critical.length ? verified.length / critical.length : null, 1, critical.length > 0 && verified.length === critical.length),
  ];
  return {
    computed_at: nowMs,
    denominator: { surfaces: surfaces.length, critical: critical.length, failures_observed: failures.length },
    predicates,
    failing: predicates.filter((p) => p.status !== "PASS").length,
    certified: predicates.every((p) => p.status === "PASS"),
  };
}
