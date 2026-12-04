// Pure deterministic projection for Workstream 04 (Atlas / Backstage Lite capability catalogue)
// and Workstream 06 (Specialist Surfaces: Concierge, Delivery, Assurance/Optimus, Argon,
// Prospector, Meridian Live) over estate-live-state.v1 snapshots.
//
// Forensic provenance (Backstage Lite recovery):
//   - Legacy heavyweight Backstage v1.0.0 (`idp/backstage/`, `idp/platform/backstage/`): RETIRED.
//   - Original Mini Backstage (`argon` branch `origin/feat/backstage-router-integration`,
//     commit `6a75b9c`, `public/backstage.html`): thin iframe to laptop `/router/dash` (127.0.0.1:4200).
//   - Canonical cloud authority (ADR 0048, no single device): `catalog/estate-capability-registry.json`
//     swept into `EstateLiveStateDO` (`https://live.meridianlabs.cloud/registry.json` & `/registry`)
//     plus cloud router authority `https://llm.meridianlabs.cloud/health`.

export const ATLAS_SCHEMA = "atlas-catalog.v1";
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

function safeObj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function ageSeconds(rec, now) {
  const ts = rec?.last_seen_ts ?? rec?.ts;
  return typeof ts === "number" && Number.isFinite(ts) ? Math.max(0, Math.round((now - ts) / 1000)) : null;
}

/**
 * Project the Backstage Lite / Atlas capability catalogue from an estate-live-state.v1 snapshot.
 * Never upgrades `declared` records into `verified` or `operational`, and never hides BLIND records.
 */
export function projectAtlasCatalog(snapshot, now = Date.now()) {
  const subjects = safeObj(snapshot?.subjects);
  const main = subjects["capability-registry:main"] ?? null;
  const byPlane = {};
  const byKind = {};
  const records = [];
  let blindCount = 0;
  let verifiedCount = 0;
  let declaredCount = 0;

  for (const [key, rec] of Object.entries(subjects)) {
    if (!key.startsWith("capability:")) continue;
    const id = key.slice("capability:".length);
    const val = safeObj(rec?.value);
    const plane = String(val.plane || "unknown");
    const kind = String(val.kind || "unknown");
    const isBlind = rec?.status === "BLIND";
    const health = isBlind ? "blind" : String(val.health || "declared").toLowerCase();

    byPlane[plane] = (byPlane[plane] ?? 0) + 1;
    byKind[kind] = (byKind[kind] ?? 0) + 1;

    if (isBlind) {
      blindCount += 1;
    } else if (VERIFIED_HEALTH.has(health)) {
      verifiedCount += 1;
    } else {
      declaredCount += 1;
    }

    records.push({
      id,
      kind,
      plane,
      owner: String(val.owner || "unassigned"),
      health,
      status: rec?.status ?? "BLIND",
      reason: isBlind ? String(rec?.reason || "producer silent") : null,
      path: val.path ?? null,
      summary: String(val.summary || ""),
    });
  }

  records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const mainStatus = !main
    ? "BLIND"
    : main.status === "BLIND"
      ? "BLIND"
      : "DIRECT";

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
      total: records.length,
      verified: verifiedCount,
      declared: declaredCount,
      blind: blindCount,
    },
    by_plane: byPlane,
    by_kind: byKind,
    records,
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

  // 1. Mum's Concierge R1 (Modal + AES bridge)
  const concEval = subjects["concierge:eval"] ?? null;
  const concMoney = subjects["concierge:money"] ?? null;
  const concAgent = subjects["concierge:agent"] ?? null;
  const concEvalVal = safeObj(concEval?.value);
  const concMoneyVal = safeObj(concMoney?.value);
  const concLive = Boolean(concEval && concEval.status === "DIRECT");
  const purchasesEnabled = concMoneyVal.purchases_enabled === true || concEvalVal.purchases_enabled === true;

  // 2. Assurance / Optimus (optimus:* metrics)
  const optimus = summarizePrefix(subjects, "optimus:", now);

  // 3. Science / Argon (argon:* subjects)
  const argon = summarizePrefix(subjects, "argon:", now);

  // 4. Commerce / Prospector (prospector:* subjects)
  const prospector = summarizePrefix(subjects, "prospector:", now);

  // 5. Delivery / LightSpeed (lightspeed:* or delivery:* subjects)
  const lightspeed = summarizePrefix(subjects, "lightspeed:", now);

  // 6. Meridian Live / Intelligent Broadcasting (meridian-live:* subjects)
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
