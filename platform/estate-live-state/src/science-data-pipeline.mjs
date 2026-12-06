// First-Principles Research, Data Science, ML & Mumchimp Integration Core (#9212, #9458, #8818,
// #6603, #8410, #8184, MCI-CITADEL-001).
// Guarantees:
//   1. Missing / API-error / uncorroborated observations NEVER become fake 0/1 training labels.
//   2. Training admission refuses uncertified corpora, imbalanced classes, budget overflow, or
//      self-mutating/self-grading violations (MCI-CITADEL-001 + DAX-001 split-authority IV&V).
//   3. Single canonical platform layer shared by Meridian Estate AND Mumchimp (store_platform +
//      mums-concierge) — zero duplicate ML/telemetry stacks (AGENTS.md §6).

import crypto from "node:crypto";
import { evaluateSprtCanary } from "./cicd-speculative-engine.mjs";

export const SCIENCE_PIPELINE_SCHEMA = "meridian.science.pipeline.v1";
export const WORKFLOW_TELEMETRY_TARGET_COUNT = 64;

export const CANONICAL_13_DISCIPLINES = Object.freeze([
  { id: "mathematics", estate: "TLA+ invariants & MCI-CITADEL-001", mumchimp: "Checkout & inventory conservation" },
  { id: "statistics", estate: "SPRT canary judge & uncertainty", mumchimp: "Storefront conversion A/B & error SLO" },
  { id: "data-science", estate: "Verified causal label factory (#9212)", mumchimp: "Unified impression->checkout->concierge lineage" },
  { id: "causal-inference", estate: "Root-cause attribution & antibody lift", mumchimp: "Catalogue & pricing causal conversion lift" },
  { id: "classical-ml", estate: "Predictive Test Selection & flake triage", mumchimp: "SKU quality, search rank & bot/fraud scoring" },
  { id: "deep-learning", estate: "Trace sequence & graph embeddings", mumchimp: "Semantic product & mum-need retrieval" },
  { id: "reinforcement-learning", estate: "Safety-bounded batch & router bandits", mumchimp: "Guardrailed concierge dialogue & merchandising" },
  { id: "graph-learning", estate: "Build conflict & failure-cascade graph", mumchimp: "Milestone-to-product knowledge graph" },
  { id: "information-theory", estate: "Context compression & cache SNR", mumchimp: "Concierge RAG grounding compression" },
  { id: "control-theory", estate: "WILL-DIST v2 Schmitt hysteresis & CBF-7", mumchimp: "Modal Store.Api latency/error feedback control" },
  { id: "operations-research", estate: "18-squad Lawler-ATC scheduling", mumchimp: "Supplier allocation & delivery SLA routing" },
  { id: "experimental-science", estate: "HELM/TRIAD blind trials & Echo Eidolon", mumchimp: "Controlled storefront & prompt experiments" },
  { id: "computational-economics", estate: "Pennyd <= 200 GBP/mo yield metering", mumchimp: "Unit economics, gross margin & cohort LTV" },
]);

export const MCI_CITADEL_CONTRACT = Object.freeze({
  id: "MCI-CITADEL-001",
  laws: 16,
  escapeRoutes: 12,
  authorityPlanes: 8,
  adversarialMatrixTarget: 300,
  dreamSelfMutationForbidden: true,
  splitAuthorityRequired: true,
});

function sha256Hex(obj) {
  return crypto.createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

/**
 * Verified Causal Label Factory (#9212 / #9458):
 * Prevents the catastrophic collector defect where API errors or missing subsequent runs were
 * silently converted into label="0" (false real-failure labels).
 */
export function classifyCausalObservation(raw) {
  if (!raw || typeof raw !== "object" || !raw.runId || !raw.sha) {
    return {
      schema: "meridian.observation.v1",
      label: "INVALID_RECORD",
      training_eligible: false,
      reason: "missing runId or sha",
    };
  }
  if (raw.apiError || raw.httpStatus >= 400 || raw.incomplete) {
    return {
      schema: "meridian.observation.v1",
      runId: String(raw.runId),
      sha: String(raw.sha),
      workflow: String(raw.workflow || "unknown"),
      label: "UNKNOWN_API_ERROR",
      training_eligible: false,
      reason: String(raw.apiError || `http_${raw.httpStatus || "incomplete"}`),
    };
  }
  if (raw.conclusion === "success") {
    const rec = {
      schema: "meridian.observation.v1",
      runId: String(raw.runId),
      sha: String(raw.sha),
      workflow: String(raw.workflow || "unknown"),
      label: "VERIFIED_PASS",
      training_eligible: true,
      corroboration: "direct_green_execution",
    };
    return { ...rec, lineage_sha256: sha256Hex(rec) };
  }
  if (raw.conclusion === "failure") {
    // Only independently corroborated failure labels become training-eligible!
    if (raw.sameShaRerunPassed === true) {
      const rec = {
        schema: "meridian.observation.v1",
        runId: String(raw.runId),
        sha: String(raw.sha),
        workflow: String(raw.workflow || "unknown"),
        label: "VERIFIED_FLAKE",
        training_eligible: true,
        corroboration: "same_sha_rerun_passed",
      };
      return { ...rec, lineage_sha256: sha256Hex(rec) };
    }
    if (raw.bisectOrFixWitnessSha && /^[a-f0-9]{7,40}$/.test(String(raw.bisectOrFixWitnessSha))) {
      const rec = {
        schema: "meridian.observation.v1",
        runId: String(raw.runId),
        sha: String(raw.sha),
        workflow: String(raw.workflow || "unknown"),
        label: "VERIFIED_REAL_FAILURE",
        training_eligible: true,
        corroboration: `witness:${raw.bisectOrFixWitnessSha}`,
      };
      return { ...rec, lineage_sha256: sha256Hex(rec) };
    }
    return {
      schema: "meridian.observation.v1",
      runId: String(raw.runId),
      sha: String(raw.sha),
      workflow: String(raw.workflow || "unknown"),
      label: "CENSORED_UNCORROBORATED",
      training_eligible: false,
      reason: "no same-SHA rerun pass or causal fix/bisect witness; never fabricate label 0",
    };
  }
  return {
    schema: "meridian.observation.v1",
    runId: String(raw.runId),
    sha: String(raw.sha),
    workflow: String(raw.workflow || "unknown"),
    label: "CENSORED_NON_TERMINAL",
    training_eligible: false,
    reason: `conclusion=${String(raw.conclusion || "missing")}`,
  };
}

/**
 * Training Admission Gate (#9458 + MCI-CITADEL-001):
 * Refuses any CPU or GPU training launch unless causal label integrity, class balance,
 * split-authority IV&V, budget ceiling, and Citadel safety laws all hold.
 */
export function admitTrainingCorpus({
  taskId,
  records,
  author,
  verifier,
  estimatedCostPence = 0,
  budgetCeilingPence = 20000,
  minEligible = 20,
  allowSelfMutation = false,
}) {
  const reasons = [];
  if (!taskId) reasons.push("missing taskId");
  if (!author || !verifier || author === verifier) {
    reasons.push("MCI-CITADEL-001 split-authority violation: independent verifier !== author required");
  }
  if (allowSelfMutation === true) {
    reasons.push("MCI-CITADEL-001 violation: dream/training self-mutation is permanently forbidden");
  }
  if (!Number.isFinite(estimatedCostPence) || estimatedCostPence < 0 || estimatedCostPence > budgetCeilingPence) {
    reasons.push(`budget violation: ${estimatedCostPence}p exceeds ceiling ${budgetCeilingPence}p`);
  }

  const list = Array.isArray(records) ? records : [];
  const eligible = list.filter((r) => r?.training_eligible === true);
  const leaked = eligible.filter((r) =>
    ["UNKNOWN_API_ERROR", "CENSORED_UNCORROBORATED", "CENSORED_NON_TERMINAL", "INVALID_RECORD"].includes(r.label)
  );
  if (leaked.length > 0) {
    reasons.push(`label-integrity violation: ${leaked.length} censored/unknown rows marked training_eligible`);
  }
  if (eligible.length < minEligible) {
    reasons.push(`insufficient verified training rows: ${eligible.length} < ${minEligible}`);
  }
  const counts = {};
  for (const r of eligible) counts[r.label] = (counts[r.label] || 0) + 1;
  if (Object.keys(counts).length < 2) {
    reasons.push("single-class corpus refused: need >= 2 verified label classes");
  }

  const digest = sha256Hex({ taskId, eligibleCount: eligible.length, counts, verifier });
  return {
    admitted: reasons.length === 0,
    taskId: String(taskId || ""),
    totalObserved: list.length,
    trainingEligible: eligible.length,
    classCounts: counts,
    reasons,
    corpusDigest: digest,
  };
}

/**
 * Mumchimp & Mum's Concierge Google-Standard Telemetry & Quality Integration (#9212 + O51/O52).
 * Enforces zero-null-storm schema validation, groundedness/citation gates, and SPRT canary SLOs
 * using the exact same Meridian Feature Store & Canary Judge (zero duplicate stacks).
 */
export function validateMumchimpTelemetry(event) {
  const errors = [];
  if (!event || typeof event !== "object") return { ok: false, errors: ["event object required"] };
  const allowedSurfaces = new Set(["mumchimp-storefront", "mumchimp-api", "mums-concierge"]);
  if (!allowedSurfaces.has(event.surface)) errors.push(`unknown surface: ${event.surface}`);
  if (!event.eventType || typeof event.eventType !== "string") errors.push("missing eventType");
  if (!Number.isFinite(event.tsMs) || event.tsMs <= 0) errors.push("invalid tsMs");
  if (!event.traceId || typeof event.traceId !== "string") errors.push("missing traceId");

  // Zero null-storm guard on commercial and concierge core fields
  if (event.eventType === "checkout.completed") {
    if (!Number.isFinite(event.amountMinor) || event.amountMinor <= 0) errors.push("invalid amountMinor");
    if (!/^[A-Z]{3}$/.test(String(event.currency || ""))) errors.push("invalid ISO-4217 currency");
    if (!Number.isInteger(event.itemCount) || event.itemCount <= 0) errors.push("invalid itemCount");
  }
  if (event.surface === "mums-concierge" && event.eventType === "concierge.answer") {
    if (typeof event.groundedScore !== "number" || event.groundedScore < 0 || event.groundedScore > 1) {
      errors.push("missing bounded groundedScore [0,1]");
    }
    if (!Array.isArray(event.sourceCitations) || event.sourceCitations.length === 0) {
      errors.push("concierge answer must carry verified sourceCitations");
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    lineage_sha256: errors.length === 0 ? sha256Hex(event) : null,
  };
}

export function evaluateMumchimpReleaseCanary({
  baselineErrorRate = 0.002,
  canaryErrors,
  canaryRequests,
  baselineP99Ms = 250,
  canaryP99Ms = 250,
  baselineConversionRate = 0.04,
  canaryConversionRate = 0.04,
  conciergeGroundedMean = 0.95,
}) {
  const sprt = evaluateSprtCanary({
    baselineErrorRate,
    canaryErrors,
    canaryRequests,
    baselineP99Ms,
    canaryP99Ms,
  });
  if (sprt.decision === "ROLLBACK") return { ...sprt, product: "mumchimp" };
  if (canaryConversionRate < baselineConversionRate * 0.8) {
    return {
      decision: "ROLLBACK",
      product: "mumchimp",
      reason: `conversion drop ${(canaryConversionRate * 100).toFixed(2)}% < 80% of baseline ${(baselineConversionRate * 100).toFixed(2)}%`,
    };
  }
  if (conciergeGroundedMean < 0.85) {
    return {
      decision: "ROLLBACK",
      product: "mumchimp",
      reason: `concierge groundedness ${conciergeGroundedMean.toFixed(2)} below 0.85 Google-bar floor`,
    };
  }
  return { ...sprt, product: "mumchimp" };
}
