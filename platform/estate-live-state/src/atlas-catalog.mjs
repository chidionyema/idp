// Pure deterministic projection for Workstream 04 (AEI-24000 Multidimensional Estate Registry
// & Capability Atlas) and Workstream 06 (Specialist Surfaces) over estate-live-state.v1 snapshots.
//
// Inverts capability blindness completely:
// - Quantifies every blind axis (health, proof, metrics, dependencies, owner, contract, stale feed)
// - Projects N-dimensional cubes (plane x kind x health x owner x writer x cost_class x latency_class)
// - Emits a 3D authority-layered topology graph (layers, clusters, dependency/mirror edges)
// - Exposes every single iota of any capability atom across the 7 AEI-2300/24000 axes.

export const ATLAS_SCHEMA = "atlas-catalog.v1";
export const ATLAS_ATOM_SCHEMA = "atlas-atom.v1";
export const SPECIALISTS_SCHEMA = "specialist-surfaces.v1";

export const BACKSTAGE_LITE_PROVENANCE = Object.freeze({
  canonical_authority: "https://live.meridianlabs.cloud/registry",
  canonical_snapshot: "https://live.meridianlabs.cloud/registry.json",
  cloud_router_authority: "https://llm.meridianlabs.cloud/health",
  source_generator: "bin/capability-index",
  source_artifact: "catalog/estate-capability-registry.json",
  recovered_legacy_lite: {
    repo: "chidionyema/argon",
    branch: "origin/feat/backstage-router-integration",
    commit: "6a75b9c",
    path: "public/backstage.html",
    disposition: "superseded-by-cloud-edge",
  },
  retired_heavyweight: {
    repo: "chidionyema/idp",
    path: "backstage/",
    disposition: "retired-do-not-resurrect",
  },
});

const VERIFIED_HEALTH = new Set(["verified", "operational", "live", "healthy", "active"]);
const PLANE_DEPTH = Object.freeze({ estate: 0, idp: 1, cloud: 1, cluster: 2, unknown: 3 });

function safeObj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function safeArr(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length > 0) : [];
}

function ageSeconds(rec, now) {
  const ts = rec?.last_seen_ts ?? rec?.ts;
  return typeof ts === "number" && Number.isFinite(ts) ? Math.max(0, Math.round((now - ts) / 1000)) : null;
}

function inc(map, key, by = 1) {
  const k = String(key || "unknown");
  map[k] = (map[k] ?? 0) + by;
}

function deriveBlindAxes(val, isBlind, health) {
  const declared = safeArr(val.blind);
  const set = new Set(declared);
  if (isBlind) set.add("feed_stale");
  if (!VERIFIED_HEALTH.has(health)) set.add("health");
  if (!val.proof || !val.proof.receipt) set.add("proof");
  if (!val.owner || val.owner === "unassigned") set.add("owner");
  if (!val.path) set.add("source_path");
  if (!val.contract) set.add("contract");
  if (!val.depends_on || val.depends_on.length === 0) set.add("dependencies");
  if (!val.metrics || val.metrics.length === 0) set.add("metrics");
  return [...set].sort();
}

function normalizeAtomRecord(id, rec, now) {
  const val = safeObj(rec?.value);
  const plane = String(val.plane || "unknown");
  const kind = String(val.kind || "unknown");
  const isBlind = rec?.status === "BLIND";
  const health = isBlind ? "blind" : String(val.health || "declared").toLowerCase();
  const owner = String(val.owner || "unassigned");
  const writer = String(val.writer || "unknown");
  const contract = val.contract && typeof val.contract === "object" ? val.contract : null;
  const proof = val.proof && typeof val.proof === "object" ? val.proof : null;
  const cost = val.cost && typeof val.cost === "object" ? val.cost : null;
  const depends_on = safeArr(val.depends_on);
  const consumers = safeArr(val.consumers);
  const mirrors = safeArr(val.mirrors);
  const also_declared_in = safeArr(val.also_declared_in);
  const known_issues = safeArr(val.known_issues);
  const metrics = safeArr(val.metrics);
  const blind_axes = deriveBlindAxes(val, isBlind, health);
  const cost_class = String(contract?.cost_class || "unmeasured");
  const latency_class = String(contract?.latency_class || "unmeasured");

  return {
    id,
    kind,
    plane,
    owner,
    writer,
    rung: val.rung ?? null,
    health,
    health_source: val.health_source ?? null,
    health_observed_at: val.health_observed_at ?? null,
    status: rec?.status ?? "BLIND",
    reason: isBlind ? String(rec?.reason || "producer silent") : null,
    path: val.path ?? null,
    summary: String(val.summary || ""),
    contract,
    cost_class,
    latency_class,
    cost,
    proof,
    depends_on,
    consumers,
    mirrors,
    also_declared_in,
    known_issues,
    metrics,
    blind_axes,
    is_verified: !isBlind && VERIFIED_HEALTH.has(health),
    has_proof: Boolean(proof && proof.receipt),
    has_mirrors: mirrors.length > 0 || also_declared_in.length > 0,
    age_s: ageSeconds(rec, now),
    ts: rec?.last_seen_ts ?? rec?.ts ?? null,
    seq: rec?.seq ?? null,
    source: rec?.source ?? null,
    evidence_sha256: rec?.evidence?.sha256 ?? null,
  };
}

/**
 * Project the AEI-24000 Multidimensional Estate Capability Atlas from an estate-live-state.v1 snapshot.
 * Never upgrades `declared` records into `verified` or `operational`, and never hides BLIND records.
 */
export function projectAtlasCatalog(snapshot, now = Date.now()) {
  const subjects = safeObj(snapshot?.subjects);
  const main = subjects["capability-registry:main"] ?? null;
  const byPlane = {};
  const byKind = {};
  const byHealth = {};
  const byOwner = {};
  const byWriter = {};
  const byCostClass = {};
  const byLatencyClass = {};
  const blindByAxis = {};
  const matrixPlaneKind = {};
  const clusterMap = new Map();
  const records = [];

  let blindCount = 0;
  let verifiedCount = 0;
  let declaredCount = 0;
  let fullyIlluminatedCount = 0;
  let mirrorsCount = 0;
  let orphansCount = 0;
  let unprovenDeclaredCount = 0;
  let knownIssuesCount = 0;

  for (const [key, rec] of Object.entries(subjects)) {
    if (!key.startsWith("capability:")) continue;
    const id = key.slice("capability:".length);
    const atom = normalizeAtomRecord(id, rec, now);

    inc(byPlane, atom.plane);
    inc(byKind, atom.kind);
    inc(byHealth, atom.health);
    inc(byOwner, atom.owner);
    inc(byWriter, atom.writer);
    inc(byCostClass, atom.cost_class);
    inc(byLatencyClass, atom.latency_class);
    for (const axis of atom.blind_axes) inc(blindByAxis, axis);

    if (atom.status === "BLIND") {
      blindCount += 1;
    } else if (atom.is_verified) {
      verifiedCount += 1;
    } else {
      declaredCount += 1;
      if (!atom.has_proof) unprovenDeclaredCount += 1;
    }

    if (atom.is_verified && atom.has_proof && atom.blind_axes.length === 0) {
      fullyIlluminatedCount += 1;
    }
    if (atom.has_mirrors) mirrorsCount += 1;
    if (atom.depends_on.length === 0 && atom.consumers.length === 0) orphansCount += 1;
    if (atom.known_issues.length > 0) knownIssuesCount += 1;

    matrixPlaneKind[atom.plane] ??= {};
    matrixPlaneKind[atom.plane][atom.kind] ??= { total: 0, verified: 0, declared: 0, blind: 0 };
    const cell = matrixPlaneKind[atom.plane][atom.kind];
    cell.total += 1;
    if (atom.status === "BLIND") cell.blind += 1;
    else if (atom.is_verified) cell.verified += 1;
    else cell.declared += 1;

    const clusterId = `${atom.plane}:${atom.kind}`;
    if (!clusterMap.has(clusterId)) {
      clusterMap.set(clusterId, {
        id: clusterId,
        plane: atom.plane,
        kind: atom.kind,
        depth: PLANE_DEPTH[atom.plane] ?? 3,
        total: 0,
        verified: 0,
        declared: 0,
        blind: 0,
        mirrors: 0,
      });
    }
    const cluster = clusterMap.get(clusterId);
    cluster.total += 1;
    if (atom.status === "BLIND") cluster.blind += 1;
    else if (atom.is_verified) cluster.verified += 1;
    else cluster.declared += 1;
    if (atom.has_mirrors) cluster.mirrors += 1;

    records.push(atom);
  }

  records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // Build deterministic topology edges (dependency, consumer, and duplicate/mirror filaments).
  const byId = new Map(records.map((r) => [r.id, r]));
  const edges = [];
  const edgeSeen = new Set();
  for (const r of records) {
    for (const dep of r.depends_on) {
      const k = `dep:${r.id}->${dep}`;
      if (!edgeSeen.has(k) && edges.length < 2500) {
        edgeSeen.add(k);
        edges.push({ from: r.id, to: dep, rel: "depends_on", resolved: byId.has(dep) });
      }
    }
    for (const mirror of r.mirrors) {
      const k = `mir:${r.id}->${mirror}`;
      if (!edgeSeen.has(k) && edges.length < 2500) {
        edgeSeen.add(k);
        edges.push({ from: r.id, to: mirror, rel: "mirror", resolved: false });
      }
    }
  }

  const mainStatus = !main
    ? "BLIND"
    : main.status === "BLIND"
      ? "BLIND"
      : "DIRECT";

  const total = records.length;
  const visibilityScorePct = total > 0 ? Math.round((verifiedCount / total) * 1000) / 10 : 0;
  const illuminationScorePct = total > 0 ? Math.round((fullyIlluminatedCount / total) * 1000) / 10 : 0;

  return {
    schema: ATLAS_SCHEMA,
    generated_at: now,
    provenance: BACKSTAGE_LITE_PROVENANCE,
    transport: { mode: "ws-push", polling_interval_ms: 0 },
    registry: {
      status: mainStatus,
      reason: mainStatus === "BLIND" ? String(main?.reason || "capability-registry:main absent") : null,
      sha256: main?.evidence?.sha256 ?? null,
      age_s: ageSeconds(main, now),
      total,
      verified: verifiedCount,
      declared: declaredCount,
      blind: blindCount,
    },
    blindness_inversion: {
      visibility_score_pct: visibilityScorePct,
      illumination_score_pct: illuminationScorePct,
      fully_illuminated: fullyIlluminatedCount,
      unproven_declared: unprovenDeclaredCount,
      duplicates_and_mirrors: mirrorsCount,
      orphans: orphansCount,
      known_issues_total: knownIssuesCount,
      blind_by_axis: blindByAxis,
    },
    dimensions: {
      by_plane: byPlane,
      by_kind: byKind,
      by_health: byHealth,
      by_owner: byOwner,
      by_writer: byWriter,
      by_cost_class: byCostClass,
      by_latency_class: byLatencyClass,
      matrix_plane_x_kind: matrixPlaneKind,
    },
    topology: {
      layers: ["estate", "idp", "cluster", "unknown"],
      clusters: [...clusterMap.values()].sort((a, b) => a.depth - b.depth || (a.id < b.id ? -1 : 1)),
      edges_total: edges.length,
      edges,
    },
    by_plane: byPlane,
    by_kind: byKind,
    records,
  };
}

/**
 * Project a single capability atom across all 7 AEI-2300/24000 axes (every single iota).
 */
export function projectAtlasAtom(snapshot, capId, now = Date.now()) {
  const id = String(capId || "").trim();
  const subjects = safeObj(snapshot?.subjects);
  const rec = subjects[`capability:${id}`];
  if (!rec) return null;
  const atom = normalizeAtomRecord(id, rec, now);
  return {
    schema: ATLAS_ATOM_SCHEMA,
    generated_at: now,
    id: atom.id,
    axes: {
      time: { ts: atom.ts, age_s: atom.age_s, interval_s: rec?.interval_s ?? null, feed_status: atom.status },
      identity: { id: atom.id, plane: atom.plane, kind: atom.kind, owner: atom.owner, writer: atom.writer, rung: atom.rung, path: atom.path ?? "ABSENT" },
      capability: { contract: atom.contract ?? "ABSENT", latency_class: atom.latency_class, cost_class: atom.cost_class, summary: atom.summary },
      state: { health: atom.health, health_source: atom.health_source ?? "ABSENT", health_observed_at: atom.health_observed_at ?? "ABSENT", blind_axes: atom.blind_axes, known_issues: atom.known_issues, reason: atom.reason },
      causality: { depends_on: atom.depends_on, consumers: atom.consumers, mirrors: atom.mirrors, also_declared_in: atom.also_declared_in },
      authority: { proof: atom.proof ?? "ABSENT", evidence_sha256: atom.evidence_sha256 ?? "ABSENT", source: atom.source ?? "ABSENT", seq: atom.seq },
      cost: { cost: atom.cost ?? "ABSENT", metrics: atom.metrics },
    },
    raw: atom,
  };
}

function summarizePrefix(subjects, prefix, now) {
  const matched = Object.entries(subjects).filter(([k]) => k.startsWith(prefix));
  const direct = matched.filter(([, v]) => v?.status === "DIRECT");
  const blind = matched.filter(([, v]) => v?.status !== "DIRECT");
  const latestTs = matched.reduce((acc, [, v]) => {
    const t = v?.last_seen_ts ?? v?.ts ?? 0;
    return t > acc ? t : acc;
  }, 0);
  return {
    total: matched.length,
    direct: direct.length,
    blind: blind.length,
    age_s: latestTs > 0 ? Math.max(0, Math.round((now - latestTs) / 1000)) : null,
    keys: matched.map(([k]) => k).sort(),
  };
}

/**
 * Project Workstream 06 Specialist Surfaces with canonical route, owner, runtime, auth/effect
 * classes, safe navigation policy (no CSP/frame-ancestors bypasses), and honest live/BLIND state.
 */
export function projectSpecialistSurfaces(snapshot, now = Date.now()) {
  const subjects = safeObj(snapshot?.subjects);

  const concEval = subjects["concierge:eval"] ?? null;
  const concMoney = subjects["concierge:money"] ?? null;
  const concAgent = subjects["concierge:agent"] ?? null;
  const concEvalVal = safeObj(concEval?.value);
  const concMoneyVal = safeObj(concMoney?.value);
  const concLive = Boolean(concEval && concEval.status === "DIRECT");
  const purchasesEnabled = concMoneyVal.purchases_enabled === true || concEvalVal.purchases_enabled === true;

  const optimus = summarizePrefix(subjects, "optimus:", now);
  const argon = summarizePrefix(subjects, "argon:", now);
  const prospector = summarizePrefix(subjects, "prospector:", now);
  const lightspeed = summarizePrefix(subjects, "lightspeed:", now);
  const broadcast = summarizePrefix(subjects, "meridian-live:", now);

  const surfaces = [
    {
      id: "concierge",
      name: "Mum's Concierge R1",
      domain: "Concierge",
      owner: "chidionyema/mums-concierge",
      runtime: "modal-cloud",
      canonical_route: "https://chidionyema--mums-concierge-web-web.us-east.modal.run/concierge/surface",
      eval_route: "https://chidionyema--mums-concierge-web-web.us-east.modal.run/concierge/eval",
      auth_class: "authenticated-founder-and-signed-media",
      effect_class: purchasesEnabled ? "money-guarded" : "read-and-assist-only-purchases-disabled",
      embed_policy: "link-only",
      status: concLive ? "DIRECT" : "BLIND",
      reason: concLive ? null : String(concEval?.reason || "concierge:eval subject absent in live state"),
      age_s: ageSeconds(concEval, now),
      telemetry: {
        eval_passed: concEvalVal.passed ?? null,
        eval_total: concEvalVal.total ?? null,
        eval_ok: concEvalVal.ok ?? null,
        purchases_enabled: purchasesEnabled,
        daily_spend_ceiling_gbp: concMoneyVal.daily_spend_ceiling_gbp ?? null,
        agent_status: concAgent?.status ?? "BLIND",
      },
    },
    {
      id: "assurance",
      name: "Optimus Assurance",
      domain: "Assurance",
      owner: "chidionyema/idp:catalog/optimus-metrics.json",
      runtime: "cloudflare-edge-do",
      canonical_route: "/#view-subjects",
      auth_class: "authenticated-founder-session",
      effect_class: "read-only-measurement",
      embed_policy: "native",
      status: optimus.total === 0 ? "BLIND" : optimus.direct > 0 ? "DIRECT" : "BLIND",
      reason: optimus.total === 0 ? "no optimus:* subjects in live state" : optimus.direct === 0 ? "all optimus metrics BLIND" : null,
      age_s: optimus.age_s,
      telemetry: {
        metrics_total: optimus.total,
        metrics_direct: optimus.direct,
        metrics_blind: optimus.blind,
      },
    },
    {
      id: "delivery",
      name: "LightSpeed Delivery",
      domain: "Delivery",
      owner: "chidionyema/idp:platform/lightspeed-promoter",
      runtime: "cloudflare-edge",
      canonical_route: "https://lightspeed.meridianlabs.cloud/health",
      auth_class: "bearer-and-webhook-signed",
      effect_class: "governed-production-promotion",
      embed_policy: "link-only",
      status: lightspeed.direct > 0 ? "DIRECT" : "BLIND",
      reason: lightspeed.direct > 0 ? null : "no lightspeed:* live telemetry subject published yet",
      age_s: lightspeed.age_s,
      telemetry: {
        subjects_total: lightspeed.total,
        subjects_direct: lightspeed.direct,
      },
    },
    {
      id: "science",
      name: "Argon Science & Research",
      domain: "Science",
      owner: "chidionyema/argon",
      runtime: "cloud-worker-target",
      canonical_route: "/registry?q=argon",
      auth_class: "authenticated-founder-session",
      effect_class: "experiment-and-hypothesis",
      embed_policy: "native",
      status: argon.direct > 0 ? "DIRECT" : "BLIND",
      reason: argon.direct > 0 ? null : "no argon:* cloud telemetry subjects published yet",
      age_s: argon.age_s,
      telemetry: {
        subjects_total: argon.total,
        subjects_direct: argon.direct,
      },
    },
    {
      id: "commerce",
      name: "Prospector Commerce",
      domain: "Commerce",
      owner: "chidionyema/prospector",
      runtime: "cloud-worker-target",
      canonical_route: "/registry?q=prospector",
      auth_class: "authenticated-founder-session",
      effect_class: "acquisition-and-storefront",
      embed_policy: "link-only",
      status: prospector.direct > 0 ? "DIRECT" : "BLIND",
      reason: prospector.direct > 0 ? null : "no prospector:* cloud telemetry subjects published yet",
      age_s: prospector.age_s,
      telemetry: {
        subjects_total: prospector.total,
        subjects_direct: prospector.direct,
      },
    },
    {
      id: "broadcast",
      name: "Meridian Live",
      domain: "Meridian Live",
      owner: "chidionyema/idp",
      runtime: "cloudflare-edge-target",
      canonical_route: "/registry?q=broadcast",
      auth_class: "authenticated-founder-session",
      effect_class: "governed-broadcast",
      embed_policy: "native",
      status: broadcast.direct > 0 ? "DIRECT" : "BLIND",
      reason: broadcast.direct > 0 ? null : "no meridian-live:* cloud producer published yet",
      age_s: broadcast.age_s,
      telemetry: {
        subjects_total: broadcast.total,
        subjects_direct: broadcast.direct,
      },
    },
  ];

  const liveCount = surfaces.filter((s) => s.status === "DIRECT").length;
  return {
    schema: SPECIALISTS_SCHEMA,
    generated_at: now,
    summary: {
      total: surfaces.length,
      direct: liveCount,
      blind: surfaces.length - liveCount,
    },
    surfaces,
  };
}
