// MERIDIAN-LIGHTSPEED-V2: First-Principles Trunk-Based CI/CD, Shift-Left Tricorder Admission,
// Conflict-Graph Speculative Merge Queue (Uber SubmitQueue + Google TAP), SPRT Automated Canary
// Analysis (Google Rapid ACA), Predictive Failure Intelligence, and KARMA Zero-Repeat Immunity.
// Pure ESM, zero external deps, Cloudflare Edge & Node 22+ compatible, zero polling.

import crypto from "node:crypto";

export const LIGHTSPEED_V2_SCHEMA = "meridian.lightspeed.v2";

// Authoritative D1 Guarded Paths (hardware passkey BatchGrantDO required; never starves non-D1).
export const D1_GUARDED_PREFIXES = Object.freeze([
  ".github/",
  ".githooks/",
  "platform/lightspeed-promoter/",
  "platform/lifeboat/",
  "platform/estate/governance/",
  "cage/i8096/",
  "bin/pre-push-wall",
  "bin/idp-pr-landable",
  "bin/pr-parity-checks",
  "bin/verify_three_proofs.py",
  "bin/idp-auth",
  "bin/idp-guarded-paths",
  "bin/idp-ci-guarded-paths",
  "GENESIS_SPORE.dna",
  "AGENTS.md",
]);

// Deterministic server-side Tricorder wall: enforces laws regardless of whether the caller is a
// local CLI, cloud runner, AI Studio, Gemini Web, or API bot (zero reliance on agent compliance).
const SECRET_PATTERNS = Object.freeze([
  { id: "secret-private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { id: "secret-openai-or-sk", re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { id: "secret-github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { id: "secret-aws-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "secret-bearer-literal", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/ },
]);

const STANDING_ORDER_PATTERNS = Object.freeze([
  { id: "standing-order-1-gcp-banned", re: /\b(?:gcloud|GCP_WORKLOAD_IDENTITY_PROVIDER|aistudio-drive-bootstrap)\b/ },
  { id: "standing-order-2-claude-banned", re: /\b(?:claude-3|claude-sonnet|claude-opus|anthropic-api)\b/i },
  { id: "standing-order-3-solomon-immutable", re: /\/Library\/Estate\/solomon/ },
  { id: "standing-order-4-retired-lane-push", re: /\b(?:git\s+push[^\n]*\blane\/|estate-execute\s+lane-submit)\b/ },
]);

const COWBOY_PATTERNS = Object.freeze([
  { id: "cowboy-hardcoded-loopback", re: /https?:\/\/(?:127\.0\.0\.1|localhost):\d+/ },
  { id: "cowboy-retired-pages-404", re: /genesis-founder-surface\.pages\.dev/ },
  { id: "cowboy-dead-oci-mcp", re: /mcp\.meridianlabs\.cloud/ },
  { id: "cowboy-no-verify-bypass", re: /--no-verify\b/ },
]);

const FORBIDDEN_AGENT_VENDORS = /(?:claude|anthropic|chatgpt|openai|gemini|kimi)/i;

function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex");
}

export function isD1GuardedPath(filePath) {
  const p = String(filePath || "").replace(/^\/+/, "");
  return D1_GUARDED_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix));
}

/**
 * Maps any repo path to its conflict-graph build partition so disjoint work executes in parallel
 * independent merge trains rather than colliding behind one serial global lock.
 */
export function partitionOfPath(filePath) {
  const p = String(filePath || "").replace(/^\/+/, "");
  if (p.startsWith("platform/estate-live-state/")) return "part:estate-live-state";
  if (p.startsWith("platform/router-edge/")) return "part:router-edge";
  if (p.startsWith("platform/lightspeed-promoter/")) return "part:lightspeed-promoter";
  if (p.startsWith("platform/estate/")) return "part:estate-runtime";
  if (p.startsWith("forge/")) return "part:forge-ml";
  if (p.startsWith("ops/aistudio/")) return "part:aistudio-ops";
  if (p.startsWith("mumchimp/") || p.startsWith("store_platform/")) return "part:mumchimp";
  if (p.startsWith("mums-concierge/") || p.startsWith("concierge/")) return "part:mums-concierge";
  if (p.startsWith("crates/")) return "part:rust-crates";
  if (p.startsWith("docs/")) return "part:docs";
  if (p.startsWith("tests/")) return "part:tests";
  const top = p.split("/")[0] || "root";
  return `part:${top}`;
}

export function partitionsOfFiles(files) {
  const set = new Set();
  for (const f of files || []) {
    set.add(partitionOfPath(typeof f === "string" ? f : f?.path));
  }
  return [...set].sort();
}

/**
 * Deterministic server-side auto-healer: fixes trailing whitespace, CRLF line endings, UTF-8 BOM,
 * missing final newline, and non-ASCII smart quotes so web/API surfaces never fail CI over style.
 */
export function autoHealContent(text) {
  const original = String(text ?? "");
  let healed = original.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  healed = healed
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-");
  healed = healed
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");
  if (healed.length > 0 && !healed.endsWith("\n")) healed += "\n";
  return {
    content: healed,
    changed: healed !== original,
    sha256: sha256Hex(healed),
  };
}

/**
 * Predictive Failure Intelligence (Google TAP / Meta PTS inspired):
 * Online Beta-Binomial risk estimator per partition & path trained strictly on verified causal
 * observations (never poisoned by unverified or API-error labels).
 */
export class PredictiveFailureOracle {
  constructor() {
    this.partitionStats = new Map();
    this.fileStats = new Map();
    this.totalRuns = 0;
    this.totalFailures = 0;
  }

  recordVerifiedOutcome({ partitions, files, failed, verifiedCausal }) {
    if (verifiedCausal !== true) return false; // Never learn from unverified / censored rows
    this.totalRuns += 1;
    if (failed) this.totalFailures += 1;
    for (const part of partitions || []) {
      const cur = this.partitionStats.get(part) || { n: 0, fail: 0 };
      cur.n += 1;
      if (failed) cur.fail += 1;
      this.partitionStats.set(part, cur);
    }
    for (const f of files || []) {
      const p = typeof f === "string" ? f : f?.path;
      if (!p) continue;
      const cur = this.fileStats.get(p) || { n: 0, fail: 0 };
      cur.n += 1;
      if (failed) cur.fail += 1;
      this.fileStats.set(p, cur);
    }
    return true;
  }

  predictFailureProbability({ partitions, files, linesChanged = 0 }) {
    // Weakly informative Beta(1, 9) prior (~0.10 baseline failure rate)
    let maxP = (this.totalFailures + 1) / (this.totalRuns + 10);
    for (const part of partitions || []) {
      const st = this.partitionStats.get(part);
      if (st) {
        const p = (st.fail + 1) / (st.n + 10);
        if (p > maxP) maxP = p;
      }
    }
    for (const f of files || []) {
      const pName = typeof f === "string" ? f : f?.path;
      const st = this.fileStats.get(pName);
      if (st) {
        const p = (st.fail + 1) / (st.n + 6);
        if (p > maxP) maxP = p;
      }
    }
    // Large diff risk uplift bounded to [0, 0.99]
    const sizePenalty = Math.min(0.25, Math.max(0, (linesChanged - 300) / 4000));
    const prob = Math.min(0.99, Math.max(0.01, maxP + sizePenalty));
    return {
      probability: Number(prob.toFixed(4)),
      band: prob >= 0.5 ? "HIGH_RISK_ISOLATE" : prob >= 0.2 ? "MEDIUM_RISK" : "LOW_RISK",
      recommended_test_mode: prob >= 0.5 ? "FULL_PARTITION_AND_CANARY" : "TARGETED_PTS_WITH_CLOSURE",
    };
  }
}

/**
 * KARMA Antibody Registry: compiles every novel observed failure signature into an executable
 * admission-time predicate so the exact same failure class can NEVER fail CI a second time.
 */
export class KarmaAntibodyRegistry {
  constructor() {
    this.antibodies = new Map();
  }

  synthesize({ classId, pattern, reason, sourceIncident }) {
    if (!classId || !pattern) throw new Error("antibody requires classId and pattern");
    const re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern), "i");
    const record = {
      classId: String(classId),
      pattern: re,
      reason: String(reason || `Blocked by KARMA antibody for ${classId}`),
      sourceIncident: String(sourceIncident || "auto-synthesized"),
      blockedCount: 0,
    };
    this.antibodies.set(record.classId, record);
    return record;
  }

  scan(content) {
    const hits = [];
    for (const ab of this.antibodies.values()) {
      if (ab.pattern.test(content)) {
        ab.blockedCount += 1;
        hits.push({
          code: `karma:${ab.classId}`,
          reason: ab.reason,
          sourceIncident: ab.sourceIncident,
        });
      }
    }
    return hits;
  }
}

/**
 * Google Rapid / Kayenta inspired Sequential Probability Ratio Test (SPRT) Canary Judge.
 * Decides PROMOTE, CONTINUE, or ROLLBACK statistically over live canary vs baseline telemetry
 * with zero human log reading.
 */
export function evaluateSprtCanary({
  baselineErrorRate = 0.002,
  canaryErrors,
  canaryRequests,
  baselineP99Ms = 120,
  canaryP99Ms = 120,
  p99MaxRatio = 1.35,
  alpha = 0.01,
  beta = 0.01,
}) {
  if (!Number.isFinite(canaryRequests) || canaryRequests <= 0) {
    return { decision: "BLIND_HOLD", reason: "no canary traffic observed yet", llr: 0 };
  }
  if (canaryP99Ms > baselineP99Ms * p99MaxRatio) {
    return {
      decision: "ROLLBACK",
      reason: `canary p99 latency ${canaryP99Ms}ms exceeds ${p99MaxRatio}x baseline (${baselineP99Ms}ms)`,
      llr: Infinity,
    };
  }
  const p0 = Math.max(0.0005, Math.min(0.2, baselineErrorRate));
  const p1 = Math.min(0.5, Math.max(p0 * 4, p0 + 0.015));
  const k = Math.max(0, canaryErrors);
  const n = canaryRequests;
  const llr =
    k * Math.log(p1 / p0) +
    (n - k) * Math.log((1 - p1) / (1 - p0));
  const upper = Math.log((1 - beta) / alpha);
  const lower = Math.log(beta / (1 - alpha));

  if (llr >= upper) {
    return {
      decision: "ROLLBACK",
      reason: `SPRT rejected H0: canary error rate ${(k / n * 100).toFixed(2)}% vs baseline ${(p0 * 100).toFixed(2)}% (LLR=${llr.toFixed(2)} >= ${upper.toFixed(2)})`,
      llr: Number(llr.toFixed(3)),
    };
  }
  if (llr <= lower) {
    return {
      decision: "PROMOTE",
      reason: `SPRT accepted H0: canary error rate ${(k / n * 100).toFixed(2)}% within SLO (LLR=${llr.toFixed(2)} <= ${lower.toFixed(2)})`,
      llr: Number(llr.toFixed(3)),
    };
  }
  return {
    decision: "CONTINUE",
    reason: `accumulating canary evidence (n=${n}, errors=${k}, LLR=${llr.toFixed(2)})`,
    llr: Number(llr.toFixed(3)),
  };
}

/**
 * Server-side Tricorder admission & deterministic auto-heal gate.
 * Every surface (CLI, Web, AI Studio, Cloud Legion, API) passes through this identical door.
 */
export function admitAndHealSubmission(sub, { antibodies, oracle, nowMs = Date.now() } = {}) {
  const findings = [];
  const healedFiles = [];
  let autoHealedCount = 0;

  if (!sub || typeof sub !== "object") {
    return { admitted: false, findings: [{ code: "schema-invalid", reason: "submission object required" }] };
  }
  if (!sub.id || !sub.idempotencyKey) {
    findings.push({ code: "missing-idempotency-key", reason: "id and idempotencyKey required for DAX-001 safety" });
  }
  if (!sub.claim || !/^chidionyema\/[A-Za-z0-9_.-]+#\d+$/.test(String(sub.claim))) {
    findings.push({ code: "missing-claim", reason: "valid Claim: chidionyema/<repo>#<issue> required" });
  }
  if (!sub.agent || !/^role:[a-z0-9_-]+$/.test(String(sub.agent)) || FORBIDDEN_AGENT_VENDORS.test(String(sub.agent))) {
    findings.push({ code: "invalid-agent-identity", reason: "Agent must be a vendor-neutral role lease (e.g. role:coder)" });
  }
  if (!sub.proofCommand || String(sub.proofCommand).trim().length < 5) {
    findings.push({ code: "missing-proof-command", reason: "Proof-Command required before queue entry" });
  }
  if (sub.targetBranch && /^lane\//.test(String(sub.targetBranch))) {
    findings.push({ code: "standing-order-4-retired-lane", reason: "lane/** branches are retired; submit to Lightspeed trunk" });
  }

  const files = Array.isArray(sub.files) ? sub.files : [];
  if (files.length === 0) {
    findings.push({ code: "empty-diff", reason: "submission must include at least one file change" });
  }

  let totalLines = 0;
  let touchesD1 = false;
  for (const f of files) {
    const filePath = String(f?.path || "");
    if (!filePath || filePath.includes("..")) {
      findings.push({ code: "invalid-path", path: filePath, reason: "path traversal or empty path refused" });
      continue;
    }
    if (isD1GuardedPath(filePath)) touchesD1 = true;

    const healed = autoHealContent(f.content ?? "");
    if (healed.changed) autoHealedCount += 1;
    totalLines += healed.content.split("\n").length;

    const isTestFile = /(?:^|\/)(?:test|tests)\/|\.test\./.test(filePath);
    for (const rule of SECRET_PATTERNS) {
      if (rule.re.test(healed.content)) {
        findings.push({ code: rule.id, path: filePath, reason: `hardcoded secret matched ${rule.id}` });
      }
    }
    for (const rule of STANDING_ORDER_PATTERNS) {
      if (!isTestFile && rule.re.test(healed.content)) {
        findings.push({ code: rule.id, path: filePath, reason: `Standing Order violation: ${rule.id}` });
      }
    }
    for (const rule of COWBOY_PATTERNS) {
      if (!isTestFile && rule.re.test(healed.content)) {
        findings.push({ code: rule.id, path: filePath, reason: `cowboy/hardcoded violation: ${rule.id}` });
      }
    }
    if (antibodies) {
      for (const hit of antibodies.scan(healed.content)) {
        findings.push({ ...hit, path: filePath });
      }
    }
    healedFiles.push({ path: filePath, content: healed.content, sha256: healed.sha256 });
  }

  if (findings.length > 0) {
    return {
      admitted: false,
      autoHealedCount,
      touchesD1,
      findings,
      fixHint: "resolve findings deterministically; zero raw CI logs required",
    };
  }

  const partitions = partitionsOfFiles(healedFiles);
  const risk = oracle
    ? oracle.predictFailureProbability({ partitions, files: healedFiles, linesChanged: totalLines })
    : { probability: 0.1, band: "LOW_RISK", recommended_test_mode: "TARGETED_PTS_WITH_CLOSURE" };

  // Server-side cryptographic custody stamp (identical across CLI, Web, AI Studio, Cloud runners).
  const treeDigest = sha256Hex(JSON.stringify(healedFiles.map((f) => [f.path, f.sha256])));
  const serverStamp = sha256Hex(`${sub.id}|${sub.claim}|${sub.agent}|${treeDigest}`);

  return {
    admitted: true,
    autoHealedCount,
    touchesD1,
    partitions,
    risk,
    treeDigest,
    serverStamp,
    admittedAt: nowMs,
    files: healedFiles,
    submission: {
      ...sub,
      files: healedFiles,
      partitions,
      touchesD1,
      risk,
      treeDigest,
      serverStamp,
      admittedAt: nowMs,
    },
  };
}

/**
 * Non-serial Conflict-Graph Partitioned Speculative Merge Queue + Continuous Staging/Canary/Prod
 * Controller designed to sustain 100-500+ concurrent agents without rebase livelock or founder deadlock.
 */
export class LightspeedV2Engine {
  constructor({ maxBatchSize = 16, baseMainSha = "main-000000", maxRetries = 2 } = {}) {
    this.maxBatchSize = maxBatchSize;
    this.maxRetries = maxRetries;
    this.mainSha = baseMainSha;
    this.prodSha = baseMainSha;
    this.lastGoodProdSha = baseMainSha;
    this.oracle = new PredictiveFailureOracle();
    this.antibodies = new KarmaAntibodyRegistry();
    this.seenIdempotency = new Map();
    this.partitionQueues = new Map(); // partitionKey -> array of admitted submissions
    this.d1BatchQueue = []; // Physically isolated D1 BatchGrantDO queue (never blocks non-D1)
    this.landed = [];
    this.rejected = [];
    this.rollbacks = [];
    this.events = []; // Real-time push event stream (WebSocket/SSE broadcast, zero polling)
    this.metrics = {
      admitted: 0,
      refusedAtAdmission: 0,
      autoHealedFiles: 0,
      deduped: 0,
      batchesRun: 0,
      bisectSplits: 0,
      transientRetries: 0,
      staleBaseRefreshes: 0,
      canaryRollbacks: 0,
      prodDeploys: 0,
      antibodiesSynthesized: 0,
    };
  }

  emit(type, payload) {
    const evt = { seq: this.events.length + 1, type, ...payload };
    this.events.push(evt);
    return evt;
  }

  submit(rawSubmission, nowMs = Date.now()) {
    const key = rawSubmission?.idempotencyKey;
    if (key && this.seenIdempotency.has(key)) {
      this.metrics.deduped += 1;
      const prior = this.seenIdempotency.get(key);
      this.emit("DEDUPED", { id: rawSubmission.id, idempotencyKey: key, priorStatus: prior.status });
      return { ok: prior.admitted, deduped: true, ...prior };
    }

    const res = admitAndHealSubmission(rawSubmission, {
      antibodies: this.antibodies,
      oracle: this.oracle,
      nowMs,
    });
    this.metrics.autoHealedFiles += res.autoHealedCount || 0;

    if (!res.admitted) {
      this.metrics.refusedAtAdmission += 1;
      const rec = { admitted: false, status: "REFUSED_AT_ADMISSION", findings: res.findings };
      if (key) this.seenIdempotency.set(key, rec);
      this.rejected.push({ id: rawSubmission?.id, stage: "ADMISSION", findings: res.findings });
      this.emit("REFUSED_AT_ADMISSION", { id: rawSubmission?.id, findings: res.findings });
      return { ok: false, ...rec };
    }

    this.metrics.admitted += 1;
    if (res.autoHealedCount > 0) {
      this.emit("AUTO_HEALED", { id: rawSubmission.id, healedFiles: res.autoHealedCount });
    }

    const entry = {
      ...res.submission,
      attempts: 0,
      status: res.touchesD1 ? "AWAITING_D1_BATCH_SEAL" : "QUEUED",
    };

    if (res.touchesD1) {
      this.d1BatchQueue.push(entry);
      const rec = { admitted: true, status: "AWAITING_D1_BATCH_SEAL", serverStamp: res.serverStamp };
      if (key) this.seenIdempotency.set(key, rec);
      this.emit("D1_BATCH_QUEUED", { id: entry.id, d1Pending: this.d1BatchQueue.length });
      return { ok: true, ...rec };
    }

    // Disjoint conflict-graph partition key: single-partition work runs in parallel independent trains;
    // multi-partition work uses canonical sorted composite key so overlapping targets serialize safely.
    const trainKey = entry.partitions.length === 1 ? entry.partitions[0] : `cross:${entry.partitions.join("+")}`;
    if (!this.partitionQueues.has(trainKey)) this.partitionQueues.set(trainKey, []);
    this.partitionQueues.get(trainKey).push(entry);

    const rec = { admitted: true, status: "QUEUED", trainKey, risk: entry.risk, serverStamp: res.serverStamp };
    if (key) this.seenIdempotency.set(key, rec);
    this.emit("ADMITTED", { id: entry.id, trainKey, risk: entry.risk });
    return { ok: true, ...rec };
  }

  /**
   * Release all queued D1 changes with ONE batched hardware passkey seal (BatchGrantDO).
   */
  sealD1Batch({ passkeyProofSha256 }) {
    if (!passkeyProofSha256 || !/^[a-f0-9]{64}$/.test(passkeyProofSha256)) {
      return { ok: false, reason: "valid 64-hex WebAuthn passkey seal required" };
    }
    const released = this.d1BatchQueue.splice(0, this.d1BatchQueue.length);
    for (const entry of released) {
      entry.d1Seal = passkeyProofSha256;
      entry.status = "QUEUED";
      const trainKey = entry.partitions.length === 1 ? entry.partitions[0] : `cross:${entry.partitions.join("+")}`;
      if (!this.partitionQueues.has(trainKey)) this.partitionQueues.set(trainKey, []);
      this.partitionQueues.get(trainKey).push(entry);
    }
    this.emit("D1_BATCH_SEALED", { count: released.length, seal: passkeyProofSha256.slice(0, 16) });
    return { ok: true, released: released.length };
  }

  /**
   * Optimal speculative batch size B* from empirical failure rate p (Uber SubmitQueue math):
   * High-risk submissions are isolated (batch=1); healthy partitions scale up to maxBatchSize.
   */
  optimalBatchSize(queue) {
    if (queue.length === 0) return 0;
    if (queue[0].risk?.band === "HIGH_RISK_ISOLATE") return 1;
    const avgP = queue.slice(0, this.maxBatchSize).reduce((a, x) => a + (x.risk?.probability ?? 0.05), 0) / Math.min(queue.length, this.maxBatchSize);
    const bStar = Math.floor(1 / Math.max(avgP, 0.05));
    return Math.max(1, Math.min(this.maxBatchSize, bStar, queue.length));
  }

  /**
   * Executes one parallel speculative cycle across ALL disjoint conflict-graph trains simultaneously.
   * `verifyBatchFn(batch, mainSha)` returns `{ ok, transient, failureClass, offendingIds, pattern }`.
   * `canaryFn(newSha)` optionally returns telemetry for SPRT Canary Analysis.
   */
  async runParallelCycle({ verifyBatchFn, canaryFn = null }) {
    const activeTrains = [...this.partitionQueues.entries()].filter(([, q]) => q.length > 0);
    if (activeTrains.length === 0) return { trainsProcessed: 0, landedThisCycle: 0 };

    let landedThisCycle = 0;

    // All disjoint partitions evaluate their speculative batches concurrently (non-serial!).
    const trainTasks = activeTrains.map(async ([trainKey, queue]) => {
      const bSize = this.optimalBatchSize(queue);
      const batch = queue.splice(0, bSize);
      return this._resolveSpeculativeBatch({ trainKey, batch, verifyBatchFn, canaryFn });
    });

    const results = await Promise.all(trainTasks);
    for (const r of results) landedThisCycle += r.landed;

    return {
      trainsProcessed: activeTrains.length,
      landedThisCycle,
      mainSha: this.mainSha,
      prodSha: this.prodSha,
    };
  }

  async _resolveSpeculativeBatch({ trainKey, batch, verifyBatchFn, canaryFn }) {
    if (batch.length === 0) return { landed: 0 };
    this.metrics.batchesRun += 1;

    // Auto-refresh stale bases server-side (zero worktree, zero agent rebase loop).
    for (const item of batch) {
      if (item.baseSha && item.baseSha !== this.mainSha) {
        item.baseSha = this.mainSha;
        this.metrics.staleBaseRefreshes += 1;
      }
    }

    const verdict = await verifyBatchFn(batch, this.mainSha);
    if (verdict.ok) {
      return this._landAndDeployBatch({ trainKey, batch, canaryFn });
    }

    // Verified transient infra/flake failure: retry bounded times WITHOUT poisoning causal labels.
    if (verdict.transient) {
      const retryable = batch.filter((x) => x.attempts < this.maxRetries);
      if (retryable.length > 0) {
        for (const x of retryable) x.attempts += 1;
        this.metrics.transientRetries += 1;
        this.emit("TRANSIENT_RETRY", { trainKey, count: retryable.length, reason: verdict.reason || "transient" });
        return this._resolveSpeculativeBatch({ trainKey, batch: retryable, verifyBatchFn, canaryFn });
      }
    }

    // O(log B) parallel binary bisection to isolate poisoned commit(s) while healthy commits land!
    if (batch.length > 1) {
      this.metrics.bisectSplits += 1;
      const mid = Math.ceil(batch.length / 2);
      const left = batch.slice(0, mid);
      const right = batch.slice(mid);
      this.emit("BISECT_SPLIT", { trainKey, batchSize: batch.length, left: left.length, right: right.length });
      const [rl, rr] = await Promise.all([
        this._resolveSpeculativeBatch({ trainKey, batch: left, verifyBatchFn, canaryFn }),
        this._resolveSpeculativeBatch({ trainKey, batch: right, verifyBatchFn, canaryFn }),
      ]);
      return { landed: rl.landed + rr.landed };
    }

    // Single poisoned commit isolated deterministically! Record causal outcome & synthesize KARMA antibody.
    const culprit = batch[0];
    culprit.status = "REJECTED_CAUSAL";
    this.rejected.push({ id: culprit.id, stage: "VERIFY_ISOLATED", failureClass: verdict.failureClass || "unknown" });
    this.oracle.recordVerifiedOutcome({
      partitions: culprit.partitions,
      files: culprit.files,
      failed: true,
      verifiedCausal: !verdict.transient,
    });
    if (verdict.failureClass && verdict.antibodyPattern) {
      this.antibodies.synthesize({
        classId: verdict.failureClass,
        pattern: verdict.antibodyPattern,
        reason: `Auto-synthesized after isolating ${culprit.id}`,
        sourceIncident: culprit.id,
      });
      this.metrics.antibodiesSynthesized += 1;
      this.emit("ANTIBODY_SYNTHESIZED", { classId: verdict.failureClass, culprit: culprit.id });
    }
    this.emit("ISOLATED_CULPRIT", { id: culprit.id, trainKey, failureClass: verdict.failureClass || "unknown" });
    return { landed: 0 };
  }

  async _landAndDeployBatch({ trainKey, batch, canaryFn }) {
    const candidateSha = sha256Hex(`${this.mainSha}|${trainKey}|${batch.map((x) => x.treeDigest).join(",")}`).slice(0, 12);
    const prevMain = this.mainSha;
    this.mainSha = candidateSha;
    this.emit("MERGED_MAIN", { trainKey, mainSha: candidateSha, count: batch.length, ids: batch.map((x) => x.id) });

    if (canaryFn) {
      const telemetry = await canaryFn(candidateSha, batch);
      const judge = evaluateSprtCanary(telemetry);
      if (judge.decision === "ROLLBACK") {
        // Instant automatic self-healing rollback + KARMA antibody synthesis!
        this.metrics.canaryRollbacks += 1;
        this.mainSha = prevMain;
        this.prodSha = this.lastGoodProdSha;
        this.rollbacks.push({ rolledBackSha: candidateSha, restoredSha: this.lastGoodProdSha, reason: judge.reason });
        this.emit("CANARY_ROLLBACK", {
          trainKey,
          rolledBackSha: candidateSha,
          restoredSha: this.lastGoodProdSha,
          reason: judge.reason,
        });
        for (const item of batch) {
          this.rejected.push({ id: item.id, stage: "CANARY_ROLLBACK", reason: judge.reason });
          this.oracle.recordVerifiedOutcome({ partitions: item.partitions, files: item.files, failed: true, verifiedCausal: true });
        }
        if (telemetry.failureClass && telemetry.antibodyPattern) {
          this.antibodies.synthesize({
            classId: telemetry.failureClass,
            pattern: telemetry.antibodyPattern,
            reason: judge.reason,
            sourceIncident: candidateSha,
          });
          this.metrics.antibodiesSynthesized += 1;
          this.emit("ANTIBODY_SYNTHESIZED", { classId: telemetry.failureClass, culprit: candidateSha });
        }
        return { landed: 0 };
      }
      this.prodSha = candidateSha;
      this.lastGoodProdSha = candidateSha;
      this.metrics.prodDeploys += 1;
      this.emit("PROD_LIVE", { trainKey, prodSha: candidateSha, canaryDecision: judge.decision });
    }

    for (const item of batch) {
      item.status = "LANDED";
      item.landedSha = candidateSha;
      this.landed.push(item);
      this.oracle.recordVerifiedOutcome({ partitions: item.partitions, files: item.files, failed: false, verifiedCausal: true });
    }
    return { landed: batch.length };
  }
}
