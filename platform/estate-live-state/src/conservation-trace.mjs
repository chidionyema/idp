// Conservation of intent, read back from custody (#9172, parent #8415): for every requirement r of an accepted
// instruction I, is it accounted for at each transformation  r -> S (scenario) -> B (acceptance criterion) -> W (work
// packet) -> E (observed effect) -> V (independent verification)?  Pure and read-only: it adds no engine and no ledger,
// it audits the records instruction-custody.mjs already keeps. W is BOUND when an agent's claim on the instruction's
// source issue has been recorded as a work packet, and UNBOUND otherwise: a gap shown, never a certification. A (action)
// is a pull request the edge itself saw change a claimed path; P (progress) is that pull request merged. Both are observed
// by the edge on GitHub, never reported by the agent. D (decision) names the precedent a clarification was resolved from,
// and L (learning) maps every breach state to the failure class and debug pack that teach the estate about it.
import { splitRequirementClauses, acceptanceCanFail } from "./instruction-custody.mjs";
import { adversarialAudit, isAdversarial } from "./adversarial-classes.mjs";

const SHA256_RE = /^[0-9a-f]{64}$/;
const isScenario = (s) => !String(s?.kind ?? "").startsWith("anti_dilution_");
const nonEmpty = (x) => typeof x === "string" && x.trim().length > 0;

/** The positive scenarios whose recorded span is exactly a slice of the verbatim text, and where each one starts and ends. */
function boundSpans(rec) {
  const v = String(rec?.verbatim_text ?? "");
  return (Array.isArray(rec?.scenarios) ? rec.scenarios : []).filter((s) => isScenario(s) && !isAdversarial(s)).map((s) => {
    const start = s.start_offset, end = s.end_offset;
    const bound = nonEmpty(s.source_quote) && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end <= v.length && v.slice(start, end) === s.source_quote;
    return { s, start, end, bound };
  });
}

/** One row per requirement clause: where its trace holds and where it breaks. */
export function traceRequirements(rec) {
  const v = String(rec?.verbatim_text ?? "");
  const spans = boundSpans(rec).filter((x) => x.bound);
  return splitRequirementClauses(v).map((clause, i) => {
    let covered = true;
    for (let k = clause.start_offset; k < clause.end_offset; k++) {
      if (/\s/u.test(v[k])) continue;
      if (!spans.some((x) => x.start <= k && k < x.end)) { covered = false; break; }
    }
    const mine = spans.filter((x) => x.start < clause.end_offset && x.end > clause.start_offset).map((x) => x.s);
    const S = covered && mine.length > 0;
    const B = S && mine.every((s) => nonEmpty(s.given) && nonEmpty(s.when) && acceptanceCanFail(s.then));
    const audit = adversarialAudit(rec);
    // A requirement is settled only when its own scenarios AND every adversarial scenario of the instruction are closed on receipts.
    const advAll = (Array.isArray(rec?.scenarios) ? rec.scenarios : []).filter(isAdversarial);
    const closed = (s) => s.status === "VERIFIED" && SHA256_RE.test(String(s.receipt_sha256 ?? "")) && nonEmpty(s.verified_by);
    const advClosed = (s) => closed(s) && SHA256_RE.test(String(s.refusal_receipt_sha256 ?? "")) && s.refusal_receipt_sha256 !== s.receipt_sha256;
    const verified = mine.length > 0 && mine.every(closed) && advAll.every(advClosed);
    const notRaiser = verified && [...mine, ...advAll].every((s) => s.verified_by !== rec.actor && !(Array.isArray(rec.touched_by) && rec.touched_by.includes(s.verified_by)));
    // Independence is proven only when the raiser is itself attested: a typed actor name proves nothing about who else holds the ingest credential.
    const independent = notRaiser && rec.actor_attested === true;
    const E = verified && [...mine, ...advAll].every((s) => /^https:\/\/\S+$/.test(String(s.production_evidence_url ?? "")));
    let state;
    if (!S) state = "UNTRACED";
    else if (!B) state = "WEAKENED";
    else if (audit.altered.length) state = "ADVERSARIAL_TAMPERED";
    else if (audit.missing.length) state = "ADVERSARIAL_MISSING";
    else if (verified && !notRaiser) state = "SELF_VERIFIED";
    else if (verified && !E) state = "SETTLED_WITHOUT_EFFECT";
    else if (verified && !independent) state = "INDEPENDENCE_UNPROVEN";
    else if (verified) state = "VERIFIED";
    else state = "OPEN";
    return { requirement: i + 1, quote: clause.quote.slice(0, 120), start_offset: clause.start_offset, end_offset: clause.end_offset, S, B, W: Array.isArray(rec.work_packets) && rec.work_packets.length > 0 ? "BOUND" : "UNBOUND", A: Array.isArray(rec.actions) && rec.actions.length > 0, P: Array.isArray(rec.actions) && rec.actions.some((a) => a.merged_at), E, V: independent, state };
  });
}

/** failure -> learning: each breach state is a failure class with a catalog entry and a debug pack (a test checks both exist). */
export const LEARNING = Object.freeze({
  UNTRACED: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  WEAKENED: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  SELF_VERIFIED: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  SETTLED_WITHOUT_EFFECT: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  INDEPENDENCE_UNPROVEN: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  ADVERSARIAL_MISSING: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  ADVERSARIAL_TAMPERED: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
});

const BREACH = new Set(["UNTRACED", "WEAKENED", "SELF_VERIFIED", "SETTLED_WITHOUT_EFFECT", "INDEPENDENCE_UNPROVEN", "ADVERSARIAL_MISSING", "ADVERSARIAL_TAMPERED"]);

/** The estate-wide counts for the founder surface. unaccounted = a requirement lost or weakened on the way to a criterion. */
export function conservationSummary(instructions) {
  const out = { requirements_total: 0, requirements_unaccounted: 0, requirements_self_verified: 0, requirements_settled_without_effect: 0, requirements_independence_unproven: 0, requirements_adversarial_gap: 0, requirements_verified: 0, requirements_without_work_packet: 0, requirements_without_action: 0, requirements_action_unmerged: 0, decisions_total: 0, decisions_without_memory: 0, breach_states_without_learning: 0, instructions_in_breach: [] };
  const known = new Set((instructions ?? []).map((r) => r.instruction_id));
  const unlearned = new Set();
  for (const rec of instructions ?? []) {
    let breach = false;
    const precedent = rec?.clarification_resolution?.precedent_instruction_id;
    if (precedent) {
      out.decisions_total += 1;
      if (!known.has(precedent) || precedent === rec.instruction_id) out.decisions_without_memory += 1;
    }
    for (const row of traceRequirements(rec)) {
      out.requirements_total += 1;
      if (row.W === "UNBOUND") out.requirements_without_work_packet += 1;
      if (row.W === "BOUND" && !row.A) out.requirements_without_action += 1;
      if (row.A && !row.P) out.requirements_action_unmerged += 1;
      if (row.state === "UNTRACED" || row.state === "WEAKENED") out.requirements_unaccounted += 1;
      if (row.state === "SELF_VERIFIED") out.requirements_self_verified += 1;
      if (row.state === "SETTLED_WITHOUT_EFFECT") out.requirements_settled_without_effect += 1;
      if (row.state === "INDEPENDENCE_UNPROVEN") out.requirements_independence_unproven += 1;
      if (row.state === "ADVERSARIAL_MISSING" || row.state === "ADVERSARIAL_TAMPERED") out.requirements_adversarial_gap += 1;
      if (row.state === "VERIFIED") out.requirements_verified += 1;
      if (BREACH.has(row.state)) { breach = true; if (!LEARNING[row.state]) unlearned.add(row.state); }
    }
    if (breach && out.instructions_in_breach.length < 10) out.instructions_in_breach.push(rec.instruction_id);
  }
  out.breach_states_without_learning = unlearned.size;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Permanent 7-stage cross-surface work-packet conservation ledger (Argon #98, #8881, #9172, #9504).
// Extends conservation-trace.mjs (one layer, zero duplication) so work from AI Studio, Kimi,
// Gemini Web, ChatGPT, DeepSeek, AGY, OpenCode, Codex, Legion, Phone, and Voice cannot vanish
// between origin, private custody, reconciliation, PR integration, deployment, certification, and
// Founder Seal settlement.

const GIT_OR_SHA256_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HTTPS_URL_RE = /^https:\/\/\S+$/;
const GH_PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/;

export const WORK_CONSERVATION_STAGES = Object.freeze([
  "ORIGIN",
  "CONSERVATION",
  "RECONCILIATION",
  "INTEGRATION",
  "DEPLOYMENT",
  "CERTIFICATION",
  "SETTLEMENT",
]);

export const WORK_PACKET_ORIGINS = Object.freeze([
  "aistudio",
  "kimi",
  "gemini-web",
  "chatgpt-web",
  "deepseek-web",
  "claude-web",
  "zai-web",
  "agy",
  "opencode",
  "codex",
  "legion",
  "battalion",
  "phone",
  "voice",
  "github-pr",
]);

const VALID_ORIGINS = new Set(WORK_PACKET_ORIGINS);
const VALID_RECONCILIATION_VERDICTS = new Set([
  "NEW",
  "UNINTEGRATED",
  "PARTIAL_OVERLAP",
  "SUPERSEDED",
  "DUPLICATE_BLOCKED",
]);

/**
 * Deterministically grades one cross-surface work packet across all 7 lifecycle stages.
 * Fail-closed: synthetic prose or HTTP 200 alone never satisfies deployment, certification, or settlement.
 */
export function gradeWorkPacketConservation(packet) {
  const p = packet && typeof packet === "object" ? packet : {};
  const originSurface = String(p.origin_surface ?? "").trim().toLowerCase();
  const author = String(p.author ?? "").trim();
  const touched = Array.isArray(p.touched_by) ? p.touched_by.map((x) => String(x).trim()) : [];

  const stage1 =
    VALID_ORIGINS.has(originSurface) &&
    nonEmpty(p.source_ref) &&
    nonEmpty(author) &&
    GIT_OR_SHA256_RE.test(String(p.origin_digest ?? ""));

  const stage2 =
    stage1 &&
    nonEmpty(p.custody_ref) &&
    GIT_OR_SHA256_RE.test(String(p.custody_digest ?? ""));

  const reconVerdict = String(p.reconciliation_verdict ?? "").trim().toUpperCase();
  const stage3 =
    stage2 &&
    VALID_RECONCILIATION_VERDICTS.has(reconVerdict) &&
    GIT_OR_SHA256_RE.test(String(p.reconciliation_target_sha ?? ""));

  const stage4 =
    stage3 &&
    GH_PR_URL_RE.test(String(p.pr_url ?? "")) &&
    GIT_OR_SHA256_RE.test(String(p.integration_commit_sha ?? ""));

  const deployedSha = String(p.deployed_sha ?? "");
  const expectedDeploySha = String(p.merge_commit_sha || p.integration_commit_sha || "");
  const stage5 =
    stage4 &&
    nonEmpty(p.merged_at) &&
    HTTPS_URL_RE.test(String(p.release_run_url ?? "")) &&
    GIT_OR_SHA256_RE.test(deployedSha) &&
    deployedSha === expectedDeploySha;

  const certifiedBy = String(p.certified_by ?? "").trim();
  const selfCertified =
    nonEmpty(certifiedBy) && (certifiedBy === author || touched.includes(certifiedBy));
  const stage6 =
    stage5 &&
    nonEmpty(certifiedBy) &&
    !selfCertified &&
    SHA256_RE.test(String(p.certification_receipt_sha256 ?? "")) &&
    HTTPS_URL_RE.test(String(p.production_evidence_url ?? "")) &&
    p.falsifier_passed === true;

  const stage7 =
    stage6 &&
    nonEmpty(p.founder_seal_id) &&
    SHA256_RE.test(String(p.founder_seal_sha256 ?? ""));

  const stages = {
    ORIGIN: stage1,
    CONSERVATION: stage2,
    RECONCILIATION: stage3,
    INTEGRATION: stage4,
    DEPLOYMENT: stage5,
    CERTIFICATION: stage6,
    SETTLEMENT: stage7,
  };

  const missingStages = WORK_CONSERVATION_STAGES.filter((s) => !stages[s]);
  const stageReached = WORK_CONSERVATION_STAGES.filter((s) => stages[s]).length;

  let verdict;
  let nextSafeAction;
  let breach = false;

  if (p.ticket_closed === true && !stage7 && reconVerdict !== "SUPERSEDED") {
    verdict = "BREACH_CLOSED_UNSEALED";
    nextSafeAction = "REOPEN_TICKET_UNTIL_VERIFIED_FOUNDER_SEAL_9504";
    breach = true;
  } else if (selfCertified) {
    verdict = "BREACH_SELF_CERTIFIED";
    nextSafeAction = "REQUIRE_INDEPENDENT_VERIFIER_RECEIPT_8415";
    breach = true;
  } else if (reconVerdict === "DUPLICATE_BLOCKED" && nonEmpty(p.pr_url)) {
    verdict = "BREACH_DUPLICATE_BYPASS";
    nextSafeAction = "CLOSE_DUPLICATE_PR_AND_CONSOLIDATE_SINGLE_LAYER";
    breach = true;
  } else if (!stage1) {
    verdict = "AT_RISK_UNREGISTERED_ORIGIN";
    nextSafeAction = "RECORD_ORIGIN_SURFACE_REF_AND_DIGEST";
    breach = true;
  } else if (!stage2) {
    verdict = "AT_RISK_UNCONSERVED";
    nextSafeAction = "CONSERVE_TO_IMMUTABLE_PRIVATE_CUSTODY_WITH_DIGEST";
    breach = true;
  } else if (!stage3) {
    verdict = "CONSERVED_UNRECONCILED";
    nextSafeAction = "RECONCILE_AGAINST_MAIN_BEFORE_INVENTION";
  } else if (reconVerdict === "SUPERSEDED" || reconVerdict === "DUPLICATE_BLOCKED") {
    verdict = "DUPLICATE_SUPERSEDED";
    nextSafeAction = "ARCHIVE_AS_HISTORICAL_EVIDENCE";
  } else if (!stage4) {
    verdict = "RECONCILED_UNINTEGRATED";
    nextSafeAction = "PROMOTE_RECOVERY_VIA_SUBMIT_GATE";
  } else if (!stage5) {
    verdict = "INTEGRATED_UNDEPLOYED";
    nextSafeAction = "MERGE_AND_VERIFY_RELEASE_COMMIT_SHA";
  } else if (!stage6) {
    verdict = "DEPLOYED_UNCERTIFIED";
    nextSafeAction = "RUN_INDEPENDENT_PRODUCTION_VERIFICATION_AND_FALSIFIER";
  } else if (!stage7) {
    verdict = "OPERATING_UNSEALED";
    nextSafeAction = "REQUEST_TICKET_SPECIFIC_FOUNDER_SEAL_9504";
  } else {
    verdict = "SETTLED";
    nextSafeAction = "COMPLETE";
  }

  return {
    packet_id: String(p.packet_id ?? "unknown"),
    origin_surface: originSurface || null,
    reconciliation_verdict: reconVerdict || null,
    stage_reached: stageReached,
    stages,
    missing_stages: missingStages,
    verdict,
    breach,
    recovery_before_invention_ok: stage3 && !breach,
    next_safe_action: nextSafeAction,
  };
}

/**
 * Reconciles a reported source inventory against actually conserved IDs (e.g. 27 Argon apps vs 32 reported).
 * Never hides deltas: reports exact missing count, coverage percentage, and missing IDs.
 */
export function reconcileSourceInventory({ source, reportedCount, conservedIds = [], reportedIds = null }) {
  const uniqueConserved = [...new Set(conservedIds.map((x) => String(x).trim()).filter(Boolean))].sort();
  const uniqueReported = Array.isArray(reportedIds)
    ? [...new Set(reportedIds.map((x) => String(x).trim()).filter(Boolean))].sort()
    : null;
  const totalReported = uniqueReported ? uniqueReported.length : Math.max(0, Number(reportedCount) || 0);
  const conservedSet = new Set(uniqueConserved);
  const missingIds = uniqueReported ? uniqueReported.filter((id) => !conservedSet.has(id)) : [];
  const deltaCount = uniqueReported ? missingIds.length : Math.max(0, totalReported - uniqueConserved.length);
  const conservedPct = totalReported > 0 ? Number(((uniqueConserved.length / totalReported) * 100).toFixed(2)) : 0;

  return {
    source: String(source || "unknown"),
    reported_count: totalReported,
    conserved_count: uniqueConserved.length,
    delta_count: deltaCount,
    conserved_pct: conservedPct,
    missing_ids: missingIds,
    complete: totalReported > 0 && deltaCount === 0,
  };
}

/** Estate-wide audit across all tracked cross-surface work packets. */
export function auditWorkConservationLedger(packets = []) {
  const byOrigin = {};
  const byVerdict = {};
  const packetsInBreach = [];
  const recoveryBacklogIds = [];
  const graded = [];

  for (const pkt of packets ?? []) {
    const g = gradeWorkPacketConservation(pkt);
    graded.push(g);
    const originKey = g.origin_surface || "unknown";
    byOrigin[originKey] = (byOrigin[originKey] || 0) + 1;
    byVerdict[g.verdict] = (byVerdict[g.verdict] || 0) + 1;
    if (g.breach) packetsInBreach.push(g.packet_id);
    if (
      g.verdict === "RECONCILED_UNINTEGRATED" ||
      g.verdict === "CONSERVED_UNRECONCILED" ||
      g.verdict === "AT_RISK_UNCONSERVED"
    ) {
      recoveryBacklogIds.push(g.packet_id);
    }
  }

  const total = graded.length;
  const recoveryBacklogPct = total > 0 ? Number(((recoveryBacklogIds.length / total) * 100).toFixed(2)) : 0;

  return {
    total,
    settled: byVerdict.SETTLED || 0,
    operating_unsealed: byVerdict.OPERATING_UNSEALED || 0,
    integrated_undeployed: byVerdict.INTEGRATED_UNDEPLOYED || 0,
    reconciled_unintegrated: byVerdict.RECONCILED_UNINTEGRATED || 0,
    conserved_unreconciled: byVerdict.CONSERVED_UNRECONCILED || 0,
    at_risk_unconserved: (byVerdict.AT_RISK_UNCONSERVED || 0) + (byVerdict.AT_RISK_UNREGISTERED_ORIGIN || 0),
    breaches: packetsInBreach.length,
    recovery_backlog_pct: recoveryBacklogPct,
    by_origin: byOrigin,
    by_verdict: byVerdict,
    packets_in_breach: packetsInBreach,
    recovery_backlog_ids: recoveryBacklogIds,
    records: graded,
  };
}

/**
 * Verified baseline recovery register (2026-12-06 audit against idp main d278826a... and argon main).
 * Keeps every unintegrated recovery obligation visible on the Founder Surface until settled.
 */
export const RECOVERY_BASELINE_REGISTER = Object.freeze([
  Object.freeze({
    packet_id: "rec:argon-aistudio-27-of-32",
    origin_surface: "aistudio",
    author: "role:sync-intake",
    source_ref: "chidionyema/argon/src/aistudio (27 dirs / 1215 blobs vs 32 reported)",
    origin_digest: "76348ba1dd3241196e14554fdefdc10315604bc5",
    custody_ref: "chidionyema/argon@main:src/aistudio",
    custody_digest: "76348ba1dd3241196e14554fdefdc10315604bc5",
    reconciliation_verdict: "PARTIAL_OVERLAP",
    reconciliation_target_sha: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    ticket_closed: false,
  }),
  Object.freeze({
    packet_id: "rec:kimi-remote-lane-autosync-9045",
    origin_surface: "kimi",
    author: "role:coder",
    source_ref: "https://github.com/chidionyema/idp/pull/9045",
    origin_digest: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    custody_ref: "chidionyema/idp#9045 (.github/workflows/remote-lane-autosync.yml missing on main)",
    custody_digest: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    reconciliation_verdict: "UNINTEGRATED",
    reconciliation_target_sha: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    ticket_closed: false,
  }),
  Object.freeze({
    packet_id: "rec:kimi-estate-core-23",
    origin_surface: "kimi",
    author: "role:coder",
    source_ref: "https://github.com/chidionyema/estate-core/pull/23",
    origin_digest: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    custody_ref: "chidionyema/estate-core#23 (open unmerged: pi-bridge production hardening)",
    custody_digest: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    reconciliation_verdict: "UNINTEGRATED",
    reconciliation_target_sha: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    ticket_closed: false,
  }),
  Object.freeze({
    packet_id: "rec:kimi-agent-foundry-5",
    origin_surface: "kimi",
    author: "role:coder",
    source_ref: "https://github.com/chidionyema/agent-foundry/pull/5",
    origin_digest: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    custody_ref: "chidionyema/agent-foundry#5 (open unmerged: Legion 3 generic DAG runner)",
    custody_digest: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    reconciliation_verdict: "UNINTEGRATED",
    reconciliation_target_sha: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    ticket_closed: false,
  }),
  Object.freeze({
    packet_id: "rec:gemini-legion-3-modules",
    origin_surface: "gemini-web",
    author: "role:architect",
    source_ref: "legion-durable-engine.mjs + meridian-task-cache-compiler.mjs + speculative-dag-backpressure.mjs",
    origin_digest: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    custody_ref: "gmail-legion-work-package (all 3 paths verified absent on idp main)",
    custody_digest: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    reconciliation_verdict: "UNINTEGRATED",
    reconciliation_target_sha: "d278826a129db9b66a3d8c58fa27868a2ee5a70f",
    ticket_closed: false,
  }),
]);
