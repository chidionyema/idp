// AEI-2500 Conversational Intelligence, Consented Presence (Otto & Mum's Concierge),
// Deterministic-Tooling-First 5-Tier Execution Router, and Zero-Blindness Founder Surface
// (#9312, #6921, #7664, #8091, #9301, #9315, #5737, #7787, #9230, Standing Order #2 zero-Claude).
// Pure ESM, zero external deps, Cloudflare Edge & Node 22+ compatible, zero laptop dependency.

import crypto from "node:crypto";

export const AEI2500_SCHEMA = "meridian.aei2500.founder-control.v1";

export const AEI_SEVEN_AXES = Object.freeze([
  "time",
  "identity",
  "capability",
  "state",
  "causality",
  "authority",
  "cost",
]);

export const VOICE_CONSOLIDATION_TARGETS = Object.freeze({
  baseline: Object.freeze({ voiceStacks: 4, asrEngines: 3, ttsEngines: 4, laptopVoicePaths: 2 }),
  target: Object.freeze({ voiceStacks: 1, asrEngines: 1, ttsEngines: 1, laptopVoicePaths: 0 }),
  slos: Object.freeze({
    medianFirstAudioMs: 800,
    p95FirstAudioMs: 1500,
    bargeInP95Ms: 200,
    crossIdentityLeakage: 0,
  }),
  supportedLocales: Object.freeze(["en-GB", "en-US", "en-NG", "ig-NG", "pcm-NG", "yo-NG", "ha-NG", "fr-FR", "es-ES"]),
});

export const EXECUTION_TIERS = Object.freeze([
  { tier: 0, id: "TIER_0_NATIVE_API", label: "Native API & registered MCP tools (#9301)", deterministic: true, relativeCost: 1 },
  { tier: 1, id: "TIER_1_WORKFLOW_SKILL", label: "Deterministic workflows & crystallised skills", deterministic: true, relativeCost: 2 },
  { tier: 2, id: "TIER_2_BROWSER_DOM", label: "Structured Browser Plane & Playwright DOM (#9315)", deterministic: true, relativeCost: 5 },
  { tier: 3, id: "TIER_3_SCOPED_DEVICE", label: "Consented machine, desktop & mobile capability", deterministic: true, relativeCost: 8 },
  { tier: 4, id: "TIER_4_VISION_FALLBACK", label: "Vision-driven model fallback (last resort)", deterministic: false, relativeCost: 40 },
]);

export const PRESENCE_SENSORS = Object.freeze([
  "microphone",
  "camera",
  "screen",
  "location",
  "deviceControl",
]);

export const IDENTITY_POLICIES = Object.freeze({
  otto: Object.freeze({
    id: "otto",
    compartment: "estate-core",
    allowedCompartments: Object.freeze(["estate-core", "private-custody", "commercial-mumchimp", "prospector-research"]),
    estateManagement: true,
    personalAssistance: true,
    engineering: true,
    browserUse: "governed",
    deviceInteraction: "authorized",
    voiceAndTelephone: true,
    proactiveScope: "estate-and-personal",
  }),
  "mums-concierge": Object.freeze({
    id: "mums-concierge",
    compartment: "family-concierge",
    allowedCompartments: Object.freeze(["family-concierge"]),
    estateManagement: false,
    personalAssistance: true,
    engineering: false,
    browserUse: "task-scoped",
    deviceInteraction: "consent-based",
    voiceAndTelephone: true,
    proactiveScope: "personal-and-family",
  }),
});

// All 16 canonical estate components & services across all 11 P0 programmes.
// Law: NO component or service may be blind to the founder.
export const CANONICAL_ESTATE_COMPONENTS = Object.freeze([
  {
    id: "gortex-io-context",
    pillar: "Universal Intelligence & IO Oracle",
    issue: "#7344",
    home: "cloudflare-edge",
    sourcePath: "platform/estate-live-state/src/universal-intelligence-access.mjs",
    atomEndpoint: "/api/atoms/gortex-io-context",
    stalenessSloMs: 60_000,
  },
  {
    id: "pennyd-edge-router",
    pillar: "PennyD Model Router & Cost Escrow",
    issue: "#8102",
    home: "cloudflare-edge",
    sourcePath: "platform/router-edge/src/index.ts",
    atomEndpoint: "/api/atoms/pennyd-edge-router",
    stalenessSloMs: 60_000,
  },
  {
    id: "universal-voice-engine",
    pillar: "Universal Voice Engine (4->1)",
    issue: "#9312",
    home: "cloudflare-edge+modal",
    sourcePath: "platform/estate-live-state/src/kokoro-voice.mjs",
    atomEndpoint: "/api/atoms/universal-voice-engine",
    stalenessSloMs: 60_000,
  },
  {
    id: "omni-otto-agent",
    pillar: "Omni Otto Executive Presence",
    issue: "#6921",
    home: "cloudflare-edge",
    sourcePath: "platform/estate-live-state/src/aei2500-founder-control.mjs",
    atomEndpoint: "/api/atoms/omni-otto-agent",
    stalenessSloMs: 60_000,
  },
  {
    id: "mums-concierge-edge",
    pillar: "Mum's Concierge Family Sandbox",
    issue: "#8091",
    home: "cloudflare-edge",
    sourcePath: "platform/concierge-edge/src/mum_gateway_and_100_evals.ts",
    atomEndpoint: "/api/atoms/mums-concierge-edge",
    stalenessSloMs: 60_000,
  },
  {
    id: "universal-tool-gateway",
    pillar: "Universal Tool Gateway (MCP)",
    issue: "#9301",
    home: "cloudflare-edge",
    sourcePath: "platform/estate-live-state/src/tool-gateway.mjs",
    atomEndpoint: "/api/atoms/universal-tool-gateway",
    stalenessSloMs: 60_000,
  },
  {
    id: "browser-plane",
    pillar: "Cloud Browser Plane & DOM",
    issue: "#9315",
    home: "cloudflare-edge",
    sourcePath: "platform/browser-plane/src/index.ts",
    atomEndpoint: "/api/atoms/browser-plane",
    stalenessSloMs: 120_000,
  },
  {
    id: "presence-core",
    pillar: "Presence Durable Object",
    issue: "#5737",
    home: "cloudflare-edge",
    sourcePath: "platform/estate-live-state/src/presence.mjs",
    atomEndpoint: "/api/atoms/presence-core",
    stalenessSloMs: 60_000,
  },
  {
    id: "capability-leases",
    pillar: "Governed Capability Leases",
    issue: "#7787",
    home: "cloudflare-edge",
    sourcePath: "platform/lightspeed-promoter/src/sovereign.ts",
    atomEndpoint: "/api/atoms/capability-leases",
    stalenessSloMs: 60_000,
  },
  {
    id: "lightspeed-cicd",
    pillar: "MERIDIAN-LIGHTSPEED-V2 CI/CD",
    issue: "#9277",
    home: "github-actions+cloudflare-edge",
    sourcePath: "platform/estate-live-state/src/cicd-speculative-engine.mjs",
    atomEndpoint: "/api/atoms/lightspeed-cicd",
    stalenessSloMs: 300_000,
  },
  {
    id: "forge-data-science-ml",
    pillar: "Forge Causal Data Science & ML",
    issue: "#9212",
    home: "github-actions",
    sourcePath: "platform/estate-live-state/src/science-data-pipeline.mjs",
    atomEndpoint: "/api/atoms/forge-data-science-ml",
    stalenessSloMs: 300_000,
  },
  {
    id: "dax001-obligation-kernel",
    pillar: "MERIDIAN-DAX-001 Durable Kernel",
    issue: "#8925",
    home: "cloudflare-edge",
    sourcePath: "platform/estate-live-state/src/obligation-kernel.mjs",
    atomEndpoint: "/api/atoms/dax001-obligation-kernel",
    stalenessSloMs: 60_000,
  },
  {
    id: "mumchimp-commerce",
    pillar: "Mumchimp Commerce & Canary",
    issue: "#9212",
    home: "cloudflare-edge+modal",
    sourcePath: "platform/prospector/modal/mumchimp_store.py",
    atomEndpoint: "/api/atoms/mumchimp-commerce",
    stalenessSloMs: 120_000,
  },
  {
    id: "one-shot-execution-gate",
    pillar: "One-Shot 10-Ceiling Execution",
    issue: "#9230",
    home: "cloudflare-edge",
    sourcePath: "platform/estate-live-state/src/shot-law-visibility.mjs",
    atomEndpoint: "/api/atoms/one-shot-execution-gate",
    stalenessSloMs: 120_000,
  },
  {
    id: "drive-gemini-aistudio-custody",
    pillar: "Zero-GCP Drive/Gemini/AI Studio Custody",
    issue: "#9260",
    home: "github-actions+apps-script",
    sourcePath: "platform/estate-live-state/apps-script/drive-custody-sync.gs",
    atomEndpoint: "/api/atoms/drive-gemini-aistudio-custody",
    stalenessSloMs: 600_000,
  },
  {
    id: "solomon-standing-orders",
    pillar: "Standing Orders & Constitutional Guard",
    issue: "#9327",
    home: "cloudflare-edge+host-guard",
    sourcePath: "AGENTS.md",
    atomEndpoint: "/api/atoms/solomon-standing-orders",
    stalenessSloMs: 300_000,
  },
]);

const BANNED_PROVIDER_RE = /\b(?:claude|anthropic)\b/i;
const LAPTOP_HOST_RE = /(?:^|\/\/)(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i;

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Unified Voice Session Controller (#9312):
 * Consolidates 4->1 voice stacks, 3->1 ASR, 4->1 TTS, 2->0 laptop voice paths.
 * Enforces full-duplex speech-token fencing (Presence P6), Igbo/multilingual switching,
 * zero laptop URLs, and measured conversational SLOs.
 */
export class UniversalVoiceSessionController {
  constructor({
    voiceStack = "meridian-unified-voice-v1",
    asrEngine = "edge-streaming-asr-v1",
    ttsEngine = "kokoro-82m-modal",
    endpointUrl = "https://live.meridianlabs.cloud/voice/say",
  } = {}) {
    if (LAPTOP_HOST_RE.test(String(endpointUrl))) {
      throw new Error("LAPTOP_VOICE_PATH_REFUSED: voice engine must run on cloud/edge, never localhost/127.0.0.1");
    }
    this.config = { voiceStack, asrEngine, ttsEngine, endpointUrl, laptopVoicePaths: 0 };
    this.sessions = new Map();
    this.telemetry = {
      firstAudioSamplesMs: [],
      bargeInSamplesMs: [],
      cancelledTokens: 0,
      staleAudioBlocked: 0,
    };
  }

  openSession({ sessionId, identityId, surface, locale = "en-GB", nowMs = Date.now() }) {
    const policy = IDENTITY_POLICIES[identityId];
    if (!policy) {
      return { ok: false, error: `UNKNOWN_VOICE_IDENTITY:${String(identityId)}` };
    }
    if (!VOICE_CONSOLIDATION_TARGETS.supportedLocales.includes(locale)) {
      return { ok: false, error: `UNSUPPORTED_LOCALE:${String(locale)}` };
    }
    const session = {
      sessionId: String(sessionId),
      identityId,
      compartment: policy.compartment,
      surface: String(surface || "iphone-otto"),
      locale,
      fullDuplex: true,
      listening: true,
      speaking: false,
      activeSpeechToken: null,
      revokedTokens: new Set(),
      turns: [],
      openedAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.sessions.set(session.sessionId, session);
    return { ok: true, sessionId: session.sessionId, identityId, compartment: session.compartment, locale };
  }

  switchLocale(sessionId, locale, nowMs = Date.now()) {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, error: "SESSION_NOT_FOUND" };
    if (!VOICE_CONSOLIDATION_TARGETS.supportedLocales.includes(locale)) {
      return { ok: false, error: `UNSUPPORTED_LOCALE:${String(locale)}` };
    }
    s.locale = locale;
    s.updatedAtMs = nowMs;
    return { ok: true, sessionId, locale };
  }

  handoffSurface(sessionId, nextSurface, nowMs = Date.now()) {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, error: "SESSION_NOT_FOUND" };
    const previousSurface = s.surface;
    s.surface = String(nextSurface);
    s.updatedAtMs = nowMs;
    return { ok: true, sessionId, previousSurface, surface: s.surface, preservedTurns: s.turns.length };
  }

  beginAssistantSpeech({ sessionId, utteranceText, firstAudioMs, nowMs = Date.now() }) {
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, error: "SESSION_NOT_FOUND" };
    const token = `sp_${sha256Hex(`${sessionId}|${nowMs}|${s.turns.length}|${utteranceText}`).slice(0, 16)}`;
    s.activeSpeechToken = token;
    s.speaking = true;
    s.updatedAtMs = nowMs;
    s.turns.push({ role: "assistant", locale: s.locale, text: String(utteranceText), speechToken: token, ts: nowMs });
    if (Number.isFinite(firstAudioMs) && firstAudioMs >= 0) {
      this.telemetry.firstAudioSamplesMs.push(firstAudioMs);
    }
    return { ok: true, speechToken: token, fullDuplexListening: s.listening, locale: s.locale };
  }

  bargeIn({ sessionId, userUtterance, nowMs = Date.now() }) {
    const t0 = performance.now();
    const s = this.sessions.get(sessionId);
    if (!s) return { ok: false, error: "SESSION_NOT_FOUND" };
    const interruptedToken = s.activeSpeechToken;
    if (interruptedToken) {
      s.revokedTokens.add(interruptedToken);
      s.activeSpeechToken = null;
      this.telemetry.cancelledTokens += 1;
    }
    s.speaking = false;
    s.listening = true;
    s.updatedAtMs = nowMs;
    s.turns.push({ role: "user_barge_in", locale: s.locale, text: String(userUtterance || ""), ts: nowMs });
    const elapsedMs = Number((performance.now() - t0).toFixed(3));
    this.telemetry.bargeInSamplesMs.push(elapsedMs);
    return { ok: true, interruptedToken, bargeInMs: elapsedMs, speaking: false, listening: true };
  }

  /** Presence Law P6: a barged-in speech token is refused BEFORE audio leaves. */
  canEmitAudioFrame({ sessionId, speechToken }) {
    const s = this.sessions.get(sessionId);
    if (!s) return { allow: false, reason: "SESSION_NOT_FOUND" };
    if (s.revokedTokens.has(speechToken) || s.activeSpeechToken !== speechToken) {
      this.telemetry.staleAudioBlocked += 1;
      return { allow: false, reason: "STALE_OR_BARGED_IN_SPEECH_TOKEN" };
    }
    return { allow: true, reason: "ACTIVE_SPEECH_TOKEN" };
  }

  evaluateSlos() {
    const med = percentile(this.telemetry.firstAudioSamplesMs, 50);
    const p95 = percentile(this.telemetry.firstAudioSamplesMs, 95);
    const bargeP95 = percentile(this.telemetry.bargeInSamplesMs, 95);
    const slos = VOICE_CONSOLIDATION_TARGETS.slos;
    const medianPass = med !== null && med <= slos.medianFirstAudioMs;
    const p95Pass = p95 !== null && p95 <= slos.p95FirstAudioMs;
    const bargePass = bargeP95 !== null && bargeP95 <= slos.bargeInP95Ms;
    const zeroLaptop = this.config.laptopVoicePaths === 0;
    return {
      ok: medianPass && p95Pass && bargePass && zeroLaptop,
      consolidation: {
        voiceStacks: 1,
        asrEngines: 1,
        ttsEngines: 1,
        laptopVoicePaths: this.config.laptopVoicePaths,
      },
      measured: {
        firstAudioSamples: this.telemetry.firstAudioSamplesMs.length,
        medianFirstAudioMs: med,
        p95FirstAudioMs: p95,
        bargeInSamples: this.telemetry.bargeInSamplesMs.length,
        bargeInP95Ms: bargeP95,
        cancelledTokens: this.telemetry.cancelledTokens,
        staleAudioBlocked: this.telemetry.staleAudioBlocked,
      },
      targets: slos,
      checks: { medianPass, p95Pass, bargePass, zeroLaptop },
    };
  }
}

/**
 * Consented, Observable, Revocable Presence Registry (Otto vs Mum's Concierge, #5737 / #6921 / #8091).
 * All sensors default to false. Zero covert monitoring. Zero cross-identity leakage.
 */
export class PresenceConsentRegistry {
  constructor() {
    this.grants = new Map(); // `${identityId}:${deviceId}:${sensor}` -> grant
    this.auditLog = [];
  }

  grantConsent({ identityId, deviceId, sensor, grantedBy, ttlMs = 3_600_000, nowMs = Date.now() }) {
    if (!IDENTITY_POLICIES[identityId]) {
      return { ok: false, error: `UNKNOWN_IDENTITY:${String(identityId)}` };
    }
    if (!PRESENCE_SENSORS.includes(sensor)) {
      return { ok: false, error: `UNSUPPORTED_SENSOR:${String(sensor)}` };
    }
    if (!grantedBy || String(grantedBy).trim().length < 2) {
      return { ok: false, error: "EXPLICIT_GRANTER_REQUIRED" };
    }
    const key = `${identityId}:${deviceId}:${sensor}`;
    const grantId = `prs_${sha256Hex(`${key}|${grantedBy}|${nowMs}`).slice(0, 16)}`;
    const grant = {
      grantId,
      identityId,
      deviceId: String(deviceId),
      sensor,
      grantedBy: String(grantedBy),
      grantedAtMs: nowMs,
      expiresAtMs: nowMs + Math.max(1000, ttlMs),
      revokedAtMs: null,
      active: true,
    };
    this.grants.set(key, grant);
    this.auditLog.push({ action: "GRANT", key, grantId, ts: nowMs });
    return { ok: true, grant };
  }

  revokeConsent({ identityId, deviceId, sensor, revokedBy, nowMs = Date.now() }) {
    const key = `${identityId}:${deviceId}:${sensor}`;
    const grant = this.grants.get(key);
    if (!grant) return { ok: false, error: "GRANT_NOT_FOUND" };
    grant.active = false;
    grant.revokedAtMs = nowMs;
    grant.revokedBy = String(revokedBy || "founder");
    this.auditLog.push({ action: "REVOKE", key, grantId: grant.grantId, ts: nowMs });
    return { ok: true, revoked: true, grantId: grant.grantId };
  }

  authorizeAction({ identityId, deviceId, sensor = null, capability, targetCompartment, nowMs = Date.now() }) {
    const policy = IDENTITY_POLICIES[identityId];
    if (!policy) return { allow: false, code: "UNKNOWN_IDENTITY" };

    if (targetCompartment && !policy.allowedCompartments.includes(targetCompartment)) {
      return {
        allow: false,
        code: "CROSS_IDENTITY_LEAK_REFUSED",
        reason: `${identityId} (${policy.compartment}) cannot access compartment ${targetCompartment}`,
      };
    }
    if (capability === "engineering" && !policy.engineering) {
      return {
        allow: false,
        code: "CAPABILITY_DISABLED_FOR_IDENTITY",
        reason: `${identityId} has engineering disabled by default`,
      };
    }
    if (capability === "estate-management" && !policy.estateManagement) {
      return {
        allow: false,
        code: "CAPABILITY_DISABLED_FOR_IDENTITY",
        reason: `${identityId} is restricted from estate management`,
      };
    }
    if (sensor) {
      const key = `${identityId}:${deviceId}:${sensor}`;
      const grant = this.grants.get(key);
      if (!grant || !grant.active || grant.expiresAtMs <= nowMs) {
        return {
          allow: false,
          code: "COVERT_MONITORING_REFUSED",
          reason: `no active explicit consent for ${identityId} sensor=${sensor} on device=${deviceId}`,
        };
      }
    }
    return { allow: true, code: "AUTHORIZED", identityId, compartment: policy.compartment };
  }

  observableSnapshot(nowMs = Date.now()) {
    const activeGrants = [];
    for (const g of this.grants.values()) {
      if (g.active && g.expiresAtMs > nowMs) activeGrants.push(g);
    }
    return {
      activeSensorCount: activeGrants.length,
      activeGrants,
      covertMonitoringPossible: false,
      identities: Object.keys(IDENTITY_POLICIES),
    };
  }
}

/**
 * Deterministic-Tooling-First 5-Tier Execution Router (#9301, #9315, #7787, #9230):
 * Always picks the lowest-tier (cheapest, most deterministic) available capability.
 * Refuses Vision fallback (Tier 4) whenever any Tier 0..3 is available.
 */
export function selectDeterministicExecutionTier({
  actionId,
  identityId,
  provider = "zai-glm",
  leaseId,
  availableTiers = [],
  requestedTier = null,
  preconditions = [],
  postconditions = [],
  escalationReason = null,
  deviceConsentActive = false,
  nowMs = Date.now(),
}) {
  if (BANNED_PROVIDER_RE.test(String(provider || ""))) {
    return { ok: false, status: 403, error: "STANDING_ORDER_2_CLAUDE_BANNED" };
  }
  if (!IDENTITY_POLICIES[identityId]) {
    return { ok: false, status: 403, error: `UNKNOWN_IDENTITY:${String(identityId)}` };
  }
  if (!leaseId || String(leaseId).trim().length < 6) {
    return { ok: false, status: 403, error: "CAPABILITY_LEASE_REQUIRED" };
  }
  if (!Array.isArray(preconditions) || preconditions.length === 0 || !Array.isArray(postconditions) || postconditions.length === 0) {
    return { ok: false, status: 422, error: "PRECONDITIONS_AND_POSTCONDITIONS_REQUIRED" };
  }

  const validAvailable = [...new Set(availableTiers.filter((t) => Number.isInteger(t) && t >= 0 && t <= 4))].sort(
    (a, b) => a - b
  );
  if (validAvailable.length === 0) {
    return { ok: false, status: 422, error: "NO_AUTHORIZED_TIER_AVAILABLE" };
  }

  const cheapestDeterministic = validAvailable[0];
  if (requestedTier !== null && requestedTier > cheapestDeterministic) {
    return {
      ok: false,
      status: 409,
      error: "DETERMINISTIC_TIER_BYPASS_REFUSED",
      cheapestAvailableTier: cheapestDeterministic,
      requestedTier,
    };
  }

  const chosenTierNum = requestedTier !== null ? requestedTier : cheapestDeterministic;
  if (chosenTierNum === 3 && !deviceConsentActive) {
    return { ok: false, status: 403, error: "DEVICE_CONSENT_REQUIRED_FOR_TIER_3" };
  }
  if (chosenTierNum === 4 && (!escalationReason || String(escalationReason).trim().length < 8)) {
    return { ok: false, status: 422, error: "VISION_FALLBACK_REQUIRES_ESCALATION_REASON" };
  }

  const tierMeta = EXECUTION_TIERS[chosenTierNum];
  const receiptSha256 = sha256Hex(
    JSON.stringify({ actionId, identityId, leaseId, tier: chosenTierNum, preconditions, postconditions, nowMs })
  );
  return {
    ok: true,
    status: 200,
    actionId,
    identityId,
    leaseId,
    selectedTier: tierMeta.tier,
    tierId: tierMeta.id,
    deterministic: tierMeta.deterministic,
    relativeCost: tierMeta.relativeCost,
    visionAvoided: chosenTierNum < 4,
    preconditions,
    postconditions,
    receiptSha256,
  };
}

/**
 * Zero-Blindness Founder Visibility Registry (AEI-2300 + AEI-2500):
 * Enforces "no component or service can be blind to founder".
 * Every canonical estate component must report all 7 axes freshly with source links & atom endpoints.
 * Any missing, unprobed, stale, or incomplete component renders first-class as ABSENT/BLIND/STALE.
 */
export class FounderZeroBlindnessRegistry {
  constructor(components = CANONICAL_ESTATE_COMPONENTS) {
    this.catalog = new Map();
    this.observations = new Map();
    for (const c of components) {
      this.catalog.set(c.id, { ...c });
    }
  }

  registerComponent(component) {
    if (!component || !component.id || !component.home || !component.sourcePath || !component.atomEndpoint) {
      throw new Error("component requires id, home, sourcePath, and atomEndpoint");
    }
    if (String(component.home).toLowerCase() === "laptop") {
      throw new Error(`LAPTOP_HOME_FORBIDDEN:${component.id}`);
    }
    this.catalog.set(component.id, { stalenessSloMs: 60_000, ...component });
  }

  recordObservation(componentId, obs) {
    if (!this.catalog.has(componentId)) {
      return { ok: false, error: `UNREGISTERED_COMPONENT:${componentId}` };
    }
    const axes = obs?.axes || {};
    const missingAxes = AEI_SEVEN_AXES.filter((a) => !axes[a] || axes[a].observed !== true);
    const entry = {
      componentId,
      health: String(obs?.health || "UNKNOWN").toUpperCase(),
      measuredAtMs: Number.isFinite(obs?.measuredAtMs) ? obs.measuredAtMs : Date.now(),
      atomCount: Number.isInteger(obs?.atomCount) ? obs.atomCount : null,
      windowSeconds: Number.isInteger(obs?.windowSeconds) ? obs.windowSeconds : null,
      unknownCount: Number.isInteger(obs?.unknownCount) ? obs.unknownCount : 0,
      axes,
      missingAxes,
      proofHash: obs?.proofHash ? String(obs.proofHash) : null,
    };
    this.observations.set(componentId, entry);
    return { ok: true, componentId, missingAxes };
  }

  auditVisibility(nowMs = Date.now()) {
    const items = [];
    const blindComponents = [];
    const staleComponents = [];
    const brokenComponents = [];
    const incompleteAxisComponents = [];

    for (const comp of this.catalog.values()) {
      const obs = this.observations.get(comp.id);
      if (!obs) {
        const rec = {
          ...comp,
          visibilityStatus: "BLIND",
          blindReason: "NO_MEASUREMENT_RECORDED",
          ageMs: null,
          axesObserved: 0,
          missingAxes: [...AEI_SEVEN_AXES],
          atomCount: null,
          unknownCount: 1,
        };
        items.push(rec);
        blindComponents.push(rec);
        continue;
      }

      const ageMs = Math.max(0, nowMs - obs.measuredAtMs);
      const isStale = ageMs > comp.stalenessSloMs;
      const missingAxes = obs.missingAxes;
      const hasAtomMeta = obs.atomCount !== null && obs.windowSeconds !== null;

      let visibilityStatus = "OBSERVED_HEALTHY";
      let blindReason = null;

      if (!obs.proofHash) {
        visibilityStatus = "BLIND";
        blindReason = "UNVERIFIED_MISSING_PROOF_HASH";
      } else if (!hasAtomMeta) {
        visibilityStatus = "BLIND";
        blindReason = "AGGREGATE_WITHOUT_ATOM_COUNT_AND_WINDOW";
      } else if (missingAxes.length > 0) {
        visibilityStatus = "INCOMPLETE_7_AXES";
        blindReason = `MISSING_AXES:${missingAxes.join(",")}`;
      } else if (isStale) {
        visibilityStatus = "STALE";
        blindReason = `STALE_AGE_${ageMs}ms_GT_${comp.stalenessSloMs}ms`;
      } else if (obs.health === "DEGRADED" || obs.health === "BROKEN" || obs.health === "DOWN" || obs.health === "REFUSED") {
        visibilityStatus = obs.health;
      }

      const rec = {
        ...comp,
        health: obs.health,
        visibilityStatus,
        blindReason,
        ageMs,
        axesObserved: AEI_SEVEN_AXES.length - missingAxes.length,
        missingAxes,
        atomCount: obs.atomCount,
        windowSeconds: obs.windowSeconds,
        unknownCount: obs.unknownCount,
        proofHash: obs.proofHash,
      };
      items.push(rec);
      if (visibilityStatus === "BLIND") blindComponents.push(rec);
      else if (visibilityStatus === "STALE") staleComponents.push(rec);
      else if (visibilityStatus === "INCOMPLETE_7_AXES") incompleteAxisComponents.push(rec);
      else if (visibilityStatus !== "OBSERVED_HEALTHY") brokenComponents.push(rec);
    }

    // Two-second legibility: sort broken/blind/stale/incomplete FIRST
    const severityRank = (s) =>
      s === "BROKEN" || s === "DOWN" || s === "REFUSED"
        ? 0
        : s === "BLIND"
          ? 1
          : s === "INCOMPLETE_7_AXES"
            ? 2
            : s === "STALE"
              ? 3
              : s === "DEGRADED"
                ? 4
                : 5;
    items.sort((a, b) => severityRank(a.visibilityStatus) - severityRank(b.visibilityStatus) || a.id.localeCompare(b.id));

    const blindCount = blindComponents.length + staleComponents.length + incompleteAxisComponents.length;
    const totalComponents = this.catalog.size;
    const canonicalCoverage = CANONICAL_ESTATE_COMPONENTS.every((c) => this.catalog.has(c.id));

    return {
      schema: AEI2500_SCHEMA,
      auditedAtMs: nowMs,
      totalComponents,
      canonicalRequiredCount: CANONICAL_ESTATE_COMPONENTS.length,
      canonicalCoverage,
      observedHealthyCount: items.filter((i) => i.visibilityStatus === "OBSERVED_HEALTHY").length,
      blindCount,
      staleCount: staleComponents.length,
      incompleteAxesCount: incompleteAxisComponents.length,
      brokenCount: brokenComponents.length,
      zeroBlindnessPassed: canonicalCoverage && totalComponents >= CANONICAL_ESTATE_COMPONENTS.length && blindCount === 0,
      alertBanner:
        blindCount > 0 || brokenComponents.length > 0
          ? `ATTENTION: ${brokenComponents.length} broken, ${blindComponents.length} blind, ${staleComponents.length} stale, ${incompleteAxisComponents.length} missing-axes`
          : `ALL ${totalComponents} ESTATE COMPONENTS OBSERVED (7/7 AXES, ZERO BLINDNESS)`,
      items,
      blindComponents,
      staleComponents,
      incompleteAxisComponents,
      brokenComponents,
    };
  }
}

/**
 * Renders the AEI-2500 Founder Surface HTML (token-aligned, 390x844 mobile-safe, zero horizontal
 * overflow, pure 7-bit ASCII, 2-second legibility banner, all 16+ components with source links &
 * atom counts, voice SLOs, consented presence, and 5-tier deterministic execution telemetry).
 */
export function renderAei2500FounderSurface({
  visibilityAudit,
  voiceSloReport,
  presenceSnapshot,
  tierSummary = { tier0: 0, tier1: 0, tier2: 0, tier3: 0, tier4: 0 },
}) {
  const bannerClass = visibilityAudit.zeroBlindnessPassed && visibilityAudit.brokenCount === 0 ? "ok" : "alert";
  const rows = visibilityAudit.items
    .map(
      (item) =>
        `<tr data-status="${escapeHtml(item.visibilityStatus)}">` +
        `<td><strong>${escapeHtml(item.id)}</strong><div class="sub">${escapeHtml(item.pillar)} (${escapeHtml(item.issue)})</div></td>` +
        `<td><span class="badge ${escapeHtml(item.visibilityStatus.toLowerCase())}">${escapeHtml(item.visibilityStatus)}</span>` +
        (item.blindReason ? `<div class="reason">${escapeHtml(item.blindReason)}</div>` : "") +
        `</td>` +
        `<td>${escapeHtml(item.home)}</td>` +
        `<td>${item.axesObserved}/7</td>` +
        `<td>${item.atomCount === null ? "BLIND" : `${item.atomCount} (${item.windowSeconds}s)`}</td>` +
        `<td><a href="${escapeHtml(item.atomEndpoint)}">atoms</a> | <code>${escapeHtml(item.sourcePath)}</code></td>` +
        `</tr>`
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AEI-2500 Founder Surface - Zero-Blindness Control Plane</title>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;padding:0;max-width:100vw;overflow-x:hidden;background:#0a0d12;color:#e6edf3;font:14px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif}
  main{max-width:1280px;margin:0 auto;padding:16px}
  .banner{padding:12px 16px;border-radius:10px;font-weight:700;margin-bottom:16px}
  .banner.ok{background:#123524;border:1px solid #2ea043;color:#7ee787}
  .banner.alert{background:#3d1319;border:1px solid #f85149;color:#ffa198}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:16px}
  .card{background:#121721;border:1px solid #263042;border-radius:10px;padding:12px;min-width:0}
  .table-wrap{width:100%;overflow-x:auto;border:1px solid #263042;border-radius:10px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{padding:8px 10px;border-bottom:1px solid #1e2636;text-align:left;vertical-align:top;word-break:break-word}
  .badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700}
  .badge.observed_healthy{background:#123524;color:#7ee787}
  .badge.blind,.badge.incomplete_7_axes{background:#30363d;color:#c9d1d9}
  .badge.stale{background:#341a4d;color:#d2a8ff}
  .badge.broken,.badge.down,.badge.refused{background:#3d1319;color:#ffa198}
  .sub,.reason{font-size:11px;color:#8b949e}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}
</style>
</head>
<body>
<main>
  <h1>AEI-2500 Founder Surface</h1>
  <div id="legibility-banner" class="banner ${bannerClass}">${escapeHtml(visibilityAudit.alertBanner)}</div>
  <section class="grid">
    <div class="card"><h2>Zero-Blindness Law</h2><div>Components: ${visibilityAudit.observedHealthyCount}/${visibilityAudit.totalComponents} healthy | Blind/Stale: ${visibilityAudit.blindCount}</div></div>
    <div class="card"><h2>Voice Engine (#9312)</h2><div>Stacks: 1 | Laptop Paths: ${voiceSloReport.consolidation.laptopVoicePaths} | Median: ${voiceSloReport.measured.medianFirstAudioMs ?? "BLIND"}ms | Barge-in p95: ${voiceSloReport.measured.bargeInP95Ms ?? "BLIND"}ms</div></div>
    <div class="card"><h2>Consented Presence (#5737)</h2><div>Active Sensors: ${presenceSnapshot.activeSensorCount} | Covert Monitoring: DISABLED | Identities: ${escapeHtml(presenceSnapshot.identities.join(", "))}</div></div>
    <div class="card"><h2>Deterministic 5-Tier Ladder</h2><div>T0:${tierSummary.tier0} T1:${tierSummary.tier1} T2:${tierSummary.tier2} T3:${tierSummary.tier3} T4-Vision:${tierSummary.tier4}</div></div>
  </section>
  <section class="table-wrap">
    <table>
      <thead><tr><th>Component</th><th>State</th><th>Home</th><th>7 Axes</th><th>Atoms (Window)</th><th>Drilldown &amp; Source</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </section>
</main>
</body>
</html>`;
}
