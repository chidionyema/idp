// Pure deterministic 5-Dimensional Founder Domain Model projection (#8415).
// No storage, no network, no clock of its own: caller passes (snapshot, now).
//
// Enforces the empirically validated #8415 invariants over estate-live-state.v1:
//   1. Capture != Commitment != Effect (capture_only never leaks into committed or verified_effects)
//   2. Knowledge != Execution Authority (execution_authority === "none" never enters committed)
//   3. Declared != Operational (capability health="declared" never upgrades to 05 Operational / 06 Yielding)
//   4. Cross-surface concurrency measured over actual live event timestamps within +/-15m
//   5. Honest BLIND disclosure when capture, commerce, or legion producers are absent or stale

export const FOUNDER_5D_SCHEMA = "founder-5d.v1";
export const CONCURRENCY_WINDOW_MS = 900_000; // 15 minutes (matching #8415 empirical window)

export const CAPABILITY_STAGES = Object.freeze([
  { num: 1, code: "01", key: "discovered", label: "Discovered" },
  { num: 2, code: "02", key: "constructed", label: "Constructed" },
  { num: 3, code: "03", key: "verified", label: "Verified" },
  { num: 4, code: "04", key: "connected", label: "Connected" },
  { num: 5, code: "05", key: "operational", label: "Operational" },
  { num: 6, code: "06", key: "yielding", label: "Yielding" },
]);

const CAPTURE_KINDS = new Set(["instruction", "founder-capture", "capture"]);
const COMMITTED_KINDS = new Set(["obligation", "plan", "subgoal", "legion-lane", "agent-session"]);
const KNOWLEDGE_KINDS = new Set(["knowledge", "ruling", "decision", "hypothesis", "study", "research", "experiment", "critique"]);
const COMMITTED_STATES = new Set(["committed", "planned", "executing", "started", "blocked", "running", "interrupted", "active"]);
const VERIFIED_STATES = new Set(["verified", "verified_effect", "done", "completed", "passed"]);
const SUPERSEDED_STATES = new Set(["superseded", "amended", "cancelled", "aborted", "closed"]);

function kindOf(key) {
  const idx = key.indexOf(":");
  return idx >= 0 ? key.slice(0, idx) : "other";
}

function subjectOf(key) {
  const idx = key.indexOf(":");
  return idx >= 0 ? key.slice(idx + 1) : key;
}

function surfaceFor(key, rec) {
  const k = kindOf(key);
  const val = rec && typeof rec.value === "object" && rec.value !== null ? rec.value : {};
  if (typeof val.surface === "string" && val.surface.trim()) return val.surface.trim().toLowerCase();
  if (k === "agent-session") return typeof val.agent === "string" && val.agent ? `session:${val.agent.toLowerCase()}` : "agent-session-do";
  if (k.startsWith("legion")) return "legion";
  if (k === "concierge") return "concierge";
  if (k === "optimus" || k === "nats" || k === "host" || k === "solomon") return k;
  return rec && typeof rec.source === "string" && rec.source ? rec.source : k;
}

/**
 * Mechanically derive a capability's 01..06 utilisation stage from its live DO record.
 * Crucially separates DO transport status ("DIRECT" registry record) from actual operational maturity:
 * a record with health="declared" and no independent runtime evidence stays at 01/02, NEVER 05/06.
 */
export function classifyCapabilityStage(key, rec, allSubjects = {}) {
  const val = rec && typeof rec.value === "object" && rec.value !== null ? rec.value : {};
  const health = String(val.health ?? "").toLowerCase().trim();
  const hasEvidence = typeof rec?.evidence === "string" && rec.evidence.trim().length > 0 && !rec.evidence.startsWith("registry:");
  const hasRealValEvidence = typeof val.evidence === "string" && val.evidence.trim().length > 0;
  const provenEvidence = hasEvidence || hasRealValEvidence || Boolean(val.proof_sha || val.verified_sha);
  const capId = subjectOf(key);

  // Check if an independent live telemetry subject references this capability
  const hasLiveTelemetry = Object.entries(allSubjects).some(([k, v]) => {
    if (k === key || k.startsWith("capability:") || k.startsWith("capability-registry:")) return false;
    if (!v || v.status === "BLIND") return false;
    return k.includes(capId) || (typeof v.source === "string" && v.source.includes(capId));
  });

  const isDeclaredOnly = !provenEvidence && !hasLiveTelemetry && (health === "" || health === "declared" || health === "unverified" || health === "unknown");

  let stage = CAPABILITY_STAGES[0]; // 01 Discovered
  if (rec?.status === "BLIND") {
    stage = CAPABILITY_STAGES[0];
  } else if ((val.yielding === true || health === "yielding") && (provenEvidence || hasLiveTelemetry)) {
    stage = CAPABILITY_STAGES[5]; // 06 Yielding
  } else if ((health === "operational" || health === "live" || health === "healthy" || health === "active" || hasLiveTelemetry) && (provenEvidence || hasLiveTelemetry)) {
    stage = CAPABILITY_STAGES[4]; // 05 Operational
  } else if (health === "connected" || (Boolean(val.runtime || val.route || val.endpoint) && !isDeclaredOnly)) {
    stage = CAPABILITY_STAGES[3]; // 04 Connected
  } else if (health === "verified" || health === "tested" || health === "passing" || val.verified === true || provenEvidence) {
    stage = CAPABILITY_STAGES[2]; // 03 Verified
  } else if (val.kind || val.plane || val.owner || val.path || val.entrypoint) {
    stage = CAPABILITY_STAGES[1]; // 02 Constructed
  }

  return {
    key,
    id: capId,
    stage_num: stage.num,
    stage_code: stage.code,
    stage_key: stage.key,
    stage_label: stage.label,
    declared_only: isDeclaredOnly,
    do_status: rec?.status ?? "BLIND",
    declared_health: health || (rec?.status === "BLIND" ? "blind" : "declared"),
    kind: val.kind ?? null,
    plane: val.plane ?? null,
    owner: val.owner ?? null,
    summary: val.summary ?? rec?.reason ?? "",
    evidence: rec?.evidence ?? val.evidence ?? null,
  };
}

function summarizeRecord(key, rec, now) {
  const val = rec && typeof rec.value === "object" && rec.value !== null ? rec.value : {};
  const ageS = typeof rec?.ts === "number" && Number.isFinite(rec.ts) ? Math.max(0, Math.round((now - rec.ts) / 1000)) : null;
  return {
    key,
    kind: kindOf(key),
    subject: subjectOf(key),
    status: rec?.status ?? "BLIND",
    source: rec?.source ?? null,
    ts: rec?.ts ?? null,
    age_s: ageS,
    seq: rec?.seq ?? null,
    evidence: rec?.evidence ?? null,
    title: String(val.title ?? val.mission ?? val.summary ?? val.goal ?? subjectOf(key)).slice(0, 160),
    commitment_state: val.commitment_state ?? val.state ?? null,
    execution_authority: val.execution_authority ?? null,
    cognitive_modes: Array.isArray(val.cognitive_modes) ? val.cognitive_modes : [],
    thread_id: val.topic_thread_id ?? val.thread_id ?? null,
    revision_of: val.revision_of ?? null,
    superseded_by: val.superseded_by ?? null,
    value: rec?.value ?? null,
    reason: rec?.reason ?? null,
  };
}

/**
 * Pure fold of an estate-live-state.v1 snapshot into the validated #8415 5-Dimensional Founder Model.
 */
export function projectFounder5D(snapshot, now = Date.now()) {
  const snap = snapshot && typeof snapshot === "object" ? snapshot : {};
  const subjects = snap.subjects && typeof snap.subjects === "object" ? snap.subjects : {};
  const entries = Object.entries(subjects).sort(([a], [b]) => (a < b ? -1 : 1));

  // D3 OperationalState: Capture != Commitment != Effect + Superseded
  const captureOnly = [];
  const committed = [];
  const verifiedEffects = [];
  const superseded = [];
  let captureProducerSeen = false;

  // D4 KnowledgeState (execution_authority === "none" | "advisory")
  const knowledge = [];

  // D5 AttentionState (actual turn/event concurrency within +/-15m)
  const activeSurfaces = new Set();
  const concurrentThreads = [];

  // Capabilities (01..06)
  const capItems = [];
  const capStageCounts = { "01": 0, "02": 0, "03": 0, "04": 0, "05": 0, "06": 0 };
  let declaredOnlyCount = 0;

  // Commerce (concierge:*)
  const conciergeRaw = { eval: null, money: null, agent: null };

  // Legion (legion-muster:fleet, legion-worker:*, legion-lane:*, legion-formation:*)
  let legionFleet = null;
  const legionWorkers = [];
  const legionLanes = [];
  const legionFormations = [];

  for (const [key, rec] of entries) {
    if (!rec || typeof rec !== "object") continue;
    const k = kindOf(key);
    const val = rec.value && typeof rec.value === "object" && !Array.isArray(rec.value) ? rec.value : {};
    const item = summarizeRecord(key, rec, now);

    // 1. Capabilities (01..06)
    if (k === "capability") {
      const c = classifyCapabilityStage(key, rec, subjects);
      capItems.push(c);
      capStageCounts[c.stage_code] += 1;
      if (c.declared_only) declaredOnlyCount += 1;
      continue;
    }
    if (k === "capability-registry") continue;

    // 2. Commerce (concierge:{eval,money,agent})
    if (k === "concierge") {
      const sub = subjectOf(key);
      if (sub === "eval" || sub === "money" || sub === "agent") {
        conciergeRaw[sub] = rec;
      }
    }

    // 3. Legion Muster & Formations (PR #9022 schema)
    if (key === "legion-muster:fleet") legionFleet = rec;
    else if (k === "legion-worker") legionWorkers.push(item);
    else if (k === "legion-lane") legionLanes.push(item);
    else if (k === "legion-formation") legionFormations.push(item);

    // 4. D5 AttentionState (live activity within +/-15m on non-catalog subjects)
    const isFreshLive = rec.status !== "BLIND" && typeof rec.ts === "number" && Math.abs(now - rec.ts) <= CONCURRENCY_WINDOW_MS;
    if (isFreshLive) {
      const surf = surfaceFor(key, rec);
      activeSurfaces.add(surf);
      if (k === "agent-session" || k === "concierge" || k.startsWith("legion") || CAPTURE_KINDS.has(k) || COMMITTED_KINDS.has(k) || KNOWLEDGE_KINDS.has(k)) {
        concurrentThreads.push({
          key,
          surface: surf,
          topic_thread_id: item.thread_id ?? key,
          status: rec.status,
          age_s: item.age_s,
          title: item.title,
        });
      }
    }

    // 5. Hard Invariant: Knowledge != Execution Authority
    const execAuth = String(val.execution_authority ?? "").toLowerCase().trim();
    const isKnowledgeNoExec = execAuth === "none" || execAuth === "advisory" || (KNOWLEDGE_KINDS.has(k) && execAuth !== "authorized");
    if (isKnowledgeNoExec) {
      knowledge.push({
        ...item,
        execution_authority: execAuth || "none",
        artifact_type: String(val.artifact_type ?? k),
      });
      // Hard invariant: execution_authority === "none" NEVER enters operational.committed
      if (execAuth === "none" || KNOWLEDGE_KINDS.has(k)) {
        continue;
      }
    }

    // 6. Capture != Commitment != Effect
    const cState = String(val.commitment_state ?? val.state ?? val.status ?? "").toLowerCase().trim();
    if (CAPTURE_KINDS.has(k)) {
      captureProducerSeen = true;
      if (SUPERSEDED_STATES.has(cState) || item.superseded_by) {
        superseded.push(item);
      } else if (VERIFIED_STATES.has(cState) && rec.status === "DIRECT" && item.evidence) {
        verifiedEffects.push(item);
      } else if (COMMITTED_STATES.has(cState)) {
        committed.push(item);
      } else {
        captureOnly.push(item);
      }
      continue;
    }

    if (COMMITTED_KINDS.has(k)) {
      if (SUPERSEDED_STATES.has(cState) || item.superseded_by) {
        superseded.push(item);
      } else if (VERIFIED_STATES.has(cState) && rec.status === "DIRECT" && item.evidence) {
        verifiedEffects.push(item);
      } else if (rec.status !== "BLIND") {
        committed.push(item);
      }
    }

    // Independent Verified Operational Effects (DIRECT + non-empty machine evidence)
    const hasMachineEvidence = typeof rec.evidence === "string" && rec.evidence.trim().length > 0 && !rec.evidence.startsWith("registry:");
    if (rec.status === "DIRECT" && hasMachineEvidence && !CAPTURE_KINDS.has(k)) {
      verifiedEffects.push(item);
    }
  }

  concurrentThreads.sort((a, b) => (a.age_s ?? 1e9) - (b.age_s ?? 1e9));

  const formatCommerceSlot = (slotName, rec) => {
    if (!rec) return { status: "BLIND", reason: `concierge:${slotName} not reported in snapshot`, value: null, evidence: null, ts: null };
    if (rec.status === "BLIND") return { status: "BLIND", reason: rec.reason ?? "stale or malformed", value: null, evidence: rec.evidence ?? null, ts: rec.last_seen_ts ?? rec.ts ?? null };
    return { status: rec.status, reason: null, value: rec.value, evidence: rec.evidence ?? null, ts: rec.ts ?? null };
  };

  const commerce = {
    eval: formatCommerceSlot("eval", conciergeRaw.eval),
    money: formatCommerceSlot("money", conciergeRaw.money),
    agent: formatCommerceSlot("agent", conciergeRaw.agent),
    live_count: ["eval", "money", "agent"].filter((s) => conciergeRaw[s] && conciergeRaw[s].status !== "BLIND").length,
  };

  const legion = {
    fleet: legionFleet
      ? {
          status: legionFleet.status,
          reason: legionFleet.reason ?? null,
          value: legionFleet.value ?? null,
          ts: legionFleet.ts ?? null,
        }
      : { status: "BLIND", reason: "legion-muster:fleet not reported in snapshot", value: null, ts: null },
    workers: legionWorkers,
    lanes: legionLanes,
    formations: legionFormations,
  };

  const operationalOrYielding = capStageCounts["05"] + capStageCounts["06"];

  return {
    schema: FOUNDER_5D_SCHEMA,
    as_of: now,
    operational: {
      capture_feed: captureProducerSeen
        ? { status: "DIRECT", count: captureOnly.length, reason: null }
        : { status: "BLIND", count: null, reason: "no cloud capture/ledger producer emitting instruction:* to EstateLiveStateDO" },
      capture_only: captureOnly,
      committed,
      verified_effects: verifiedEffects,
      superseded,
    },
    knowledge: {
      count: knowledge.length,
      items: knowledge,
      invariant: "execution_authority:none records never auto-dispatch or enter operational.committed",
    },
    attention: {
      window_s: CONCURRENCY_WINDOW_MS / 1000,
      active_surfaces: [...activeSurfaces].sort(),
      cross_surface_active: activeSurfaces.size >= 2,
      concurrent_thread_count: concurrentThreads.length,
      threads: concurrentThreads.slice(0, 60),
    },
    capabilities: {
      total: capItems.length,
      declared_only_count: declaredOnlyCount,
      operational_or_yielding_count: operationalOrYielding,
      by_stage: capStageCounts,
      items: capItems,
    },
    commerce,
    legion,
  };
}
