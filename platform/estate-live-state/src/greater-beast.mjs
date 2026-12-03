// Greater Beast Founder Surface projection (idp#8705, Greater Beast section 6).
//
// Single-buffer law (AEI-2300): reads the one EstateLiveStateDO folded snapshot.
// Truthful blindness law: when an instrument has not reported, is malformed, or is
// stale/BLIND, every affected counter renders value=null, state="BLIND", display="--"
// with an explicit reason -- never a fabricated zero.

export const GREATER_BEAST_SCHEMA = "greater-beast-surface.v1";

const TERMINAL_STATES = new Set(["OPERATING", "AUTHORISED_TERMINATION"]);
const UNCONTROLLABLE_STATUSES = new Set(["UNCONTROLLABLE", "RETIRED"]);

function isLive(subject) {
  return (
    subject !== null &&
    typeof subject === "object" &&
    subject.status !== "BLIND" &&
    subject.value !== undefined &&
    subject.value !== null
  );
}

function blindMetric(key, label, reason) {
  return {
    key,
    label,
    value: null,
    display: "--",
    state: "BLIND",
    reason,
    atom_count: 0,
  };
}

function measuredMetric(key, label, value, state, atomCount, extra = {}) {
  return {
    key,
    label,
    value,
    display: String(value),
    state,
    reason: null,
    atom_count: atomCount,
    ...extra,
  };
}

function escHtml(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function extractEntriesByPrefix(subjects, prefixes) {
  const live = [];
  const blind = [];
  for (const [key, entry] of Object.entries(subjects || {})) {
    const matched = prefixes.some((p) => key.startsWith(p));
    if (!matched) continue;
    if (isLive(entry)) {
      live.push({ key, entry });
    } else {
      blind.push({
        key,
        reason: entry?.reason || "instrument blind",
        ts: entry?.ts ?? null,
      });
    }
  }
  return { live, blind };
}

/**
 * Project the six Greater Beast founder counters, atom-depth lineage, ABYSS
 * interrupted trajectories, and Optimus fulfilment verdicts from one live-state
 * snapshot.
 */
export function projectGreaterBeast(snapshot, nowMs = null) {
  const asOf =
    typeof nowMs === "number" && Number.isFinite(nowMs)
      ? nowMs
      : typeof snapshot?.as_of === "number"
        ? snapshot.as_of
        : Date.now();
  const subjects =
    snapshot && typeof snapshot.subjects === "object" && snapshot.subjects !== null
      ? snapshot.subjects
      : {};

  // 1. Will / Obligation history (either direct summary `will:reduction` or atomic `obligation:*` / `mission:*`)
  const willSummary = subjects["will:reduction"] || subjects["greater-beast:will"] || null;
  const obligationSet = extractEntriesByPrefix(subjects, ["obligation:", "mission:"]);

  // 2. Mobilisable resource topology (either `discovery:topology` or atomic `resource:*`)
  const discoverySummary =
    subjects["discovery:topology"] || subjects["greater-beast:resources"] || null;
  const resourceSet = extractEntriesByPrefix(subjects, ["resource:"]);

  // 3. Continuity violations / ABYSS interrupted trajectories
  const continuitySummary =
    subjects["continuity:violations"] || subjects["greater-beast:continuity"] || null;
  const abyssSet = extractEntriesByPrefix(subjects, ["abyss:", "continuity-violation:"]);

  // 4. Optimus fulfilment verdicts
  const optimusSet = extractEntriesByPrefix(subjects, ["optimus:"]);

  const atoms = [];
  const conflicts = [];
  const abyssInterrupted = [];
  const optimusVerdicts = [];

  let totalHistory = null;
  let activeWill = null;
  let verifiedFulfilment = null;
  let unresolvedObligations = null;
  let willBlindReason = "no live will:reduction or obligation:* feed";
  let willAtomCount = 0;

  if (willSummary && isLive(willSummary) && typeof willSummary.value === "object") {
    const v = willSummary.value;
    if (typeof v.total_instruction_history === "number") {
      totalHistory = v.total_instruction_history;
      activeWill = typeof v.active_will_count === "number" ? v.active_will_count : null;
      verifiedFulfilment =
        typeof v.verified_fulfilment_count === "number" ? v.verified_fulfilment_count : null;
      unresolvedObligations =
        typeof v.unresolved_obligations_count === "number"
          ? v.unresolved_obligations_count
          : null;
      willAtomCount = totalHistory;
      willBlindReason = null;
      if (Array.isArray(v.active_will)) {
        for (const item of v.active_will) {
          atoms.push({
            mission_id: item.mission_id ?? null,
            instruction_id: item.instruction_id ?? null,
            state: item.state ?? "UNKNOWN",
            priority: item.priority ?? "P1",
            runnable: Boolean(item.runnable),
            in_conflict: Boolean(item.in_conflict),
            takeover_needed: Boolean(item.takeover_needed),
            resource_id: item.resource_id ?? null,
            effect_digest: item.last_checkpoint_digest ?? null,
            source_key: "will:reduction",
            age_s: typeof willSummary.ts === "number" ? Math.max(0, Math.round((asOf - willSummary.ts) / 1000)) : null,
          });
        }
      }
      if (Array.isArray(v.conflicts)) {
        conflicts.push(...v.conflicts);
      }
    }
  } else if (willSummary && !isLive(willSummary)) {
    willBlindReason = willSummary.reason || "will:reduction is BLIND";
  } else if (obligationSet.live.length > 0) {
    totalHistory = obligationSet.live.length;
    willAtomCount = totalHistory;
    willBlindReason = null;
    let active = 0;
    let verified = 0;
    let unresolved = 0;
    for (const { key, entry } of obligationSet.live) {
      const v = typeof entry.value === "object" && entry.value !== null ? entry.value : {};
      const st = String(v.state || "UNKNOWN");
      const hasVerifiedEffect = st === "OPERATING" && v.verified_effect === true;
      if (st === "AUTHORISED_TERMINATION") {
        // preserved in history, excluded from active_will
      } else if (hasVerifiedEffect) {
        verified += 1;
      } else {
        active += 1;
        unresolved += 1;
      }
      atoms.push({
        mission_id: v.mission_id || key.slice(key.indexOf(":") + 1),
        instruction_id: v.instruction_id || null,
        state: st,
        priority: v.priority || "P1",
        runnable: !TERMINAL_STATES.has(st) && !v.in_conflict,
        in_conflict: Boolean(v.in_conflict),
        takeover_needed: Boolean(v.takeover_needed),
        resource_id: v.resource_id || null,
        effect_digest: v.effect_digest || null,
        source_key: key,
        age_s: typeof entry.ts === "number" ? Math.max(0, Math.round((asOf - entry.ts) / 1000)) : null,
      });
    }
    activeWill = active;
    verifiedFulfilment = verified;
    unresolvedObligations = unresolved;
  }

  // Mobilisable resources R_t
  let mobilisableCount = null;
  let resourceAtomCount = 0;
  let resourceBlindReason = "no live discovery:topology or resource:* feed";
  const mobilisableResources = [];
  const refusedResources = [];

  if (discoverySummary && isLive(discoverySummary) && typeof discoverySummary.value === "object") {
    const v = discoverySummary.value;
    if (Array.isArray(v.resources)) {
      resourceAtomCount = v.resources.length;
      for (const r of v.resources) {
        const effective =
          r.effective_mobilisable === true &&
          r.status === "OPERATIONAL" &&
          r.verdict === "OK" &&
          !UNCONTROLLABLE_STATUSES.has(r.status);
        if (effective) {
          mobilisableResources.push({
            id: r.id,
            resource_class: r.resource_class || r.kind || "unknown",
            authority_scope: r.authority_scope || "unspecified",
            actuator: r.actuator || "none",
          });
        } else if (UNCONTROLLABLE_STATUSES.has(r.status) || r.declared_mobilisable === false) {
          refusedResources.push({ id: r.id, status: r.status, reason: r.authority_scope || r.status });
        }
      }
      mobilisableCount = mobilisableResources.length;
      resourceBlindReason = null;
    } else if (typeof v.mobilisable_count === "number") {
      mobilisableCount = v.mobilisable_count;
      resourceAtomCount = typeof v.total_resources === "number" ? v.total_resources : mobilisableCount;
      resourceBlindReason = null;
    }
  } else if (discoverySummary && !isLive(discoverySummary)) {
    resourceBlindReason = discoverySummary.reason || "discovery:topology is BLIND";
  } else if (resourceSet.live.length > 0) {
    resourceAtomCount = resourceSet.live.length;
    resourceBlindReason = null;
    for (const { key, entry } of resourceSet.live) {
      const r = typeof entry.value === "object" && entry.value !== null ? entry.value : {};
      const id = r.id || key.slice(key.indexOf(":") + 1);
      const effective =
        r.mobilisable === true &&
        r.status === "OPERATIONAL" &&
        !UNCONTROLLABLE_STATUSES.has(r.status);
      if (effective) {
        mobilisableResources.push({
          id,
          resource_class: r.resource_class || r.kind || "unknown",
          authority_scope: r.authority_scope || "unspecified",
          actuator: r.actuator || "none",
        });
      } else if (UNCONTROLLABLE_STATUSES.has(r.status) || r.mobilisable === false) {
        refusedResources.push({ id, status: r.status || "UNKNOWN", reason: r.authority_scope || "not mobilisable" });
      }
    }
    mobilisableCount = mobilisableResources.length;
  }

  // Continuity violations & ABYSS interrupted trajectories
  let continuityViolations = null;
  let continuityAtomCount = 0;
  let continuityBlindReason = "no live continuity:violations or will:reduction feed";

  if (continuitySummary && isLive(continuitySummary) && typeof continuitySummary.value === "object") {
    const v = continuitySummary.value;
    if (typeof v.count === "number") {
      continuityViolations = v.count;
      continuityAtomCount = Array.isArray(v.violations) ? v.violations.length : v.count;
      continuityBlindReason = null;
      if (Array.isArray(v.violations)) {
        abyssInterrupted.push(...v.violations);
      }
    }
  } else if (continuitySummary && !isLive(continuitySummary)) {
    continuityBlindReason = continuitySummary.reason || "continuity:violations is BLIND";
  } else if (willSummary && isLive(willSummary) && typeof willSummary.value?.continuity_violations_count === "number") {
    continuityViolations = willSummary.value.continuity_violations_count;
    continuityAtomCount = Array.isArray(willSummary.value.continuity_violations)
      ? willSummary.value.continuity_violations.length
      : continuityViolations;
    continuityBlindReason = null;
    if (Array.isArray(willSummary.value.continuity_violations)) {
      abyssInterrupted.push(...willSummary.value.continuity_violations);
    }
  } else if (abyssSet.live.length > 0) {
    continuityViolations = abyssSet.live.length;
    continuityAtomCount = abyssSet.live.length;
    continuityBlindReason = null;
    for (const { key, entry } of abyssSet.live) {
      abyssInterrupted.push({ key, ...(typeof entry.value === "object" ? entry.value : { detail: entry.value }) });
    }
  }

  for (const { key, entry } of optimusSet.live) {
    optimusVerdicts.push({
      metric: key.slice("optimus:".length),
      value: entry.value,
      status: entry.status,
      ts: entry.ts ?? null,
    });
  }

  const counters = {
    total_instruction_history:
      totalHistory === null
        ? blindMetric("total_instruction_history", "Total instruction history", willBlindReason)
        : measuredMetric("total_instruction_history", "Total instruction history", totalHistory, "UP", willAtomCount),
    active_will:
      activeWill === null
        ? blindMetric("active_will", "Active will", willBlindReason)
        : measuredMetric("active_will", "Active will", activeWill, activeWill > 0 ? "RUN" : "UP", willAtomCount),
    verified_fulfilment:
      verifiedFulfilment === null
        ? blindMetric("verified_fulfilment", "Verified fulfilment", willBlindReason)
        : measuredMetric("verified_fulfilment", "Verified fulfilment", verifiedFulfilment, "UP", willAtomCount),
    unresolved_obligations:
      unresolvedObligations === null
        ? blindMetric("unresolved_obligations", "Unresolved obligations", willBlindReason)
        : measuredMetric(
            "unresolved_obligations",
            "Unresolved obligations",
            unresolvedObligations,
            unresolvedObligations > 0 ? "DEGRADED" : "UP",
            willAtomCount
          ),
    mobilisable_resources:
      mobilisableCount === null
        ? blindMetric("mobilisable_resources", "Mobilisable resources", resourceBlindReason)
        : measuredMetric(
            "mobilisable_resources",
            "Mobilisable resources",
            mobilisableCount,
            mobilisableCount > 0 ? "UP" : "REFUSED",
            resourceAtomCount
          ),
    continuity_violations:
      continuityViolations === null
        ? blindMetric("continuity_violations", "Continuity violations", continuityBlindReason)
        : measuredMetric(
            "continuity_violations",
            "Continuity violations",
            continuityViolations,
            continuityViolations > 0 ? "REFUSED" : "UP",
            continuityAtomCount
          ),
  };

  const blindCounters = Object.values(counters)
    .filter((c) => c.state === "BLIND")
    .map((c) => c.key);

  const overallState =
    counters.continuity_violations.value > 0 || conflicts.length > 0
      ? "REFUSED"
      : blindCounters.length === 6
        ? "BLIND"
        : blindCounters.length > 0
          ? "DEGRADED"
          : "UP";

  return {
    schema: GREATER_BEAST_SCHEMA,
    title: "GREATER BEAST",
    subtitle: "LIVE WILLPOWER TO YIELD",
    as_of: asOf,
    snapshot_seq: snapshot?.seq ?? 0,
    overall_state: overallState,
    blind_counters: blindCounters,
    counters,
    atoms,
    conflicts,
    mobilisable_resources: mobilisableResources,
    refused_resources: refusedResources,
    abyss_interrupted: abyssInterrupted,
    optimus_verdicts: optimusVerdicts,
    blind_sources: [...obligationSet.blind, ...resourceSet.blind, ...abyssSet.blind],
  };
}

function stateTone(state) {
  switch (state) {
    case "UP":
      return { fg: "var(--good-ink)", bg: "var(--good-bg)" };
    case "RUN":
      return { fg: "var(--run-ink)", bg: "var(--run-bg)" };
    case "DEGRADED":
      return { fg: "var(--need-ink)", bg: "var(--need-bg)" };
    case "REFUSED":
      return { fg: "var(--red-ink)", bg: "var(--red-bg)" };
    default:
      return { fg: "var(--blind-ink)", bg: "var(--blind-bg)" };
  }
}

/**
 * Render token-pure AEI-2300 HTML for the Greater Beast founder panel.
 * Uses only CSS custom properties from packages/estate-ui-kit/tokens.json.
 */
export function renderGreaterBeastPanelHtml(projection) {
  const ordered = [
    projection.counters.total_instruction_history,
    projection.counters.active_will,
    projection.counters.verified_fulfilment,
    projection.counters.unresolved_obligations,
    projection.counters.mobilisable_resources,
    projection.counters.continuity_violations,
  ];
  const overall = stateTone(projection.overall_state);
  const cards = ordered
    .map((c) => {
      const tone = stateTone(c.state);
      const sub =
        c.state === "BLIND"
          ? `BLIND: ${escHtml(c.reason || "unmeasured")}`
          : `${escHtml(c.state)} | ${c.atom_count} atoms`;
      return `<div class="gb-kpi" data-key="${escHtml(c.key)}" data-state="${escHtml(c.state)}" style="background:var(--s2);border:1px solid var(--bd);border-radius:var(--r-md);padding:var(--sp3)">
  <div style="font-size:var(--xs);color:var(--txm)">${escHtml(c.label)}</div>
  <div style="font-size:var(--2xl);font-weight:700;color:${tone.fg}">${escHtml(c.display)}</div>
  <div style="font-size:var(--xs);color:var(--tx2)">${sub}</div>
</div>`;
    })
    .join("\n");

  return `<section class="panel" id="greater-beast-panel" data-schema="${escHtml(projection.schema)}" data-state="${escHtml(projection.overall_state)}" style="background:var(--s1);border:1px solid var(--bd);border-radius:var(--r-lg);padding:var(--sp4)">
  <header style="display:flex;justify-content:space-between;align-items:center;margin-bottom:var(--sp3)">
    <div>
      <h2 style="margin:0;color:var(--tx)">${escHtml(projection.title)}</h2>
      <div style="font-size:var(--xs);color:var(--txm)">${escHtml(projection.subtitle)} | seq #${escHtml(projection.snapshot_seq)}</div>
    </div>
    <span style="padding:var(--sp1) var(--sp2);border-radius:var(--r-pill);background:${overall.bg};color:${overall.fg};font-size:var(--xs)">${escHtml(projection.overall_state)}</span>
  </header>
  <div class="gb-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:var(--sp3)">
${cards}
  </div>
</section>`;
}
