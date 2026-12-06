// Governed Zero-Deploy Public Website Content Management Engine (meridian.cms.v1).
// Stores versioned, SHA-256 hash-chained, guardrail-validated content slots per public website
// inside EstateLiveStateDO so public copy updates go live in <1s with zero git deploy and
// instant 1-click append-only rollback.

export const CMS_SCHEMA = "meridian.cms.v1";
export const CMS_REVISION_SCHEMA = "meridian.cms.revision.v1";
export const CMS_PREFIX = "cms:";
export const CMS_GENESIS_SHA = "0".repeat(64);
export const MAX_CMS_HISTORY = 50;

export const CMS_SITES = Object.freeze({
  meridian: Object.freeze({
    id: "meridian",
    name: "Meridian Intelligence",
    description: "Corporate laboratory, consultancy, and ventures public site.",
    slots: Object.freeze({
      announcement_banner: { label: "Announcement Banner", kind: "text", maxLength: 180, requiredMarker: null, defaultValue: "" },
      hero_kicker: { label: "Hero Kicker", kind: "text", maxLength: 120, requiredMarker: "MERIDIAN INTELLIGENCE", defaultValue: "MERIDIAN INTELLIGENCE · AUTONOMOUS LEARNING SYSTEMS" },
      hero_overline: { label: "Hero Overline", kind: "text", maxLength: 80, requiredMarker: null, defaultValue: "RESEARCH · ENGINEERING · VENTURES" },
      hero_intro: { label: "Hero Introduction", kind: "text", maxLength: 420, requiredMarker: null, defaultValue: "We investigate the foundations of intelligence and engineer autonomous learning systems that turn human intent into verified outcomes and lasting organisational knowledge." },
      hero_preview_note: { label: "Developer Preview Note", kind: "text", maxLength: 240, requiredMarker: "BYOK developer preview", defaultValue: "BYOK developer preview. Bring your own model credentials and request early access." },
      manifesto_lead: { label: "Manifesto Lead", kind: "text", maxLength: 420, requiredMarker: null, defaultValue: "Meridian works where deep research meets commercial engineering. We test ideas under real constraints and build companies from what holds up." },
      consultancy_lead: { label: "Consultancy Lead", kind: "text", maxLength: 420, requiredMarker: null, defaultValue: "From executive decisions to production systems. We set clear acceptance criteria before writing code." },
      laboratory_lead: { label: "Laboratory Lead", kind: "text", maxLength: 420, requiredMarker: null, defaultValue: "Our laboratory investigates multidimensional reasoning, collective learning, behavioural simulation, and the mathematics of dependable autonomy." },
      ventures_lead: { label: "Ventures Lead", kind: "text", maxLength: 420, requiredMarker: null, defaultValue: "Meridian connects research, client delivery, and venture building under one evaluate, engineer, and verify discipline." },
      closing_cta_copy: { label: "Closing CTA Copy", kind: "text", maxLength: 280, requiredMarker: null, defaultValue: "Have an AI problem worth solving, a platform worth building, or an idea worth testing? Bring it to Meridian." },
      closing_cta_label: { label: "Closing CTA Label", kind: "text", maxLength: 60, requiredMarker: null, defaultValue: "Start a conversation" },
    }),
  }),
  mumchimp: Object.freeze({
    id: "mumchimp",
    name: "Mumchimp Storefront",
    description: "Research-backed commercial storefront and opportunity catalogue.",
    slots: Object.freeze({
      announcement_banner: { label: "Storefront Announcement", kind: "text", maxLength: 180, requiredMarker: null, defaultValue: "" },
      hero_headline: { label: "Hero Headline", kind: "text", maxLength: 140, requiredMarker: null, defaultValue: "Research-backed business opportunities, built to launch." },
      hero_subtitle: { label: "Hero Subtitle", kind: "text", maxLength: 360, requiredMarker: null, defaultValue: "Validated market dossiers, playbooks, and launch kits engineered for builders ready to act." },
      featured_drop_note: { label: "Featured Drop Note", kind: "text", maxLength: 280, requiredMarker: null, defaultValue: "Fresh evidence-backed opportunities published directly from our research engine." },
      cta_label: { label: "Primary CTA Label", kind: "text", maxLength: 60, requiredMarker: null, defaultValue: "Explore catalogue" },
      cta_url: { label: "Primary CTA URL", kind: "https_url", maxLength: 240, requiredMarker: null, defaultValue: "https://mumchimp.com" },
    }),
  }),
});

const FORBIDDEN_MARKUP_RE = /<\s*\/?\s*[a-z!]|javascript:|data:text\/html|on[a-z]+\s*=/i;
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const FORBIDDEN_BRAND_STRINGS = Object.freeze([
  "Merdian",
  "MERDIAN",
  "Blabka",
  "meridian.ai",
  "http://localhost",
  "127.0.0.1",
  ".vercel.app",
]);
const BANNED_VOICE_TELLS = Object.freeze([
  "delve",
  "leverage",
  "robust",
  "seamless",
  "cutting-edge",
  "ever-evolving",
  "game-changer",
  "supercharge",
  "world-class",
  "next-generation",
  "state-of-the-art",
  "holistic",
  "synergy",
  "revolutionize",
]);

function isSafeHttpsUrl(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".invalid") || /^\d+(?:\.\d+){3}$/.test(h)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function normalizeSiteId(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(CMS_SITES, s) ? s : null;
}

export function defaultSlotsForSite(siteId) {
  const site = CMS_SITES[siteId];
  if (!site) return {};
  const out = {};
  for (const [key, spec] of Object.entries(site.slots)) {
    out[key] = spec.defaultValue;
  }
  return out;
}

export function validateCmsPublish(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["body must be a JSON object"] };
  }
  const siteId = normalizeSiteId(input.site);
  if (!siteId) {
    return { ok: false, errors: [`unknown site: expected one of ${Object.keys(CMS_SITES).join(", ")}`] };
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 3 || reason.length > 240) {
    return { ok: false, errors: ["reason is required (3..240 chars) for audit custody"] };
  }
  if (!input.slots || typeof input.slots !== "object" || Array.isArray(input.slots)) {
    return { ok: false, errors: ["slots must be an object"] };
  }

  const specMap = CMS_SITES[siteId].slots;
  const errors = [];
  const normalized = {};
  const entries = Object.entries(input.slots);
  if (entries.length === 0) {
    errors.push("at least one slot must be supplied");
  }

  for (const [slotKey, rawVal] of entries) {
    const spec = specMap[slotKey];
    if (!spec) {
      errors.push(`unknown slot "${slotKey}" for site "${siteId}"`);
      continue;
    }
    if (typeof rawVal !== "string") {
      errors.push(`slot "${slotKey}" must be a string`);
      continue;
    }
    const val = rawVal.trim();
    if (val.length > spec.maxLength) {
      errors.push(`slot "${slotKey}" exceeds max length ${spec.maxLength}`);
      continue;
    }
    if (CONTROL_CHAR_RE.test(val)) {
      errors.push(`slot "${slotKey}" contains illegal control characters`);
      continue;
    }
    if (FORBIDDEN_MARKUP_RE.test(val)) {
      errors.push(`slot "${slotKey}" rejected: raw HTML or script syntax forbidden`);
      continue;
    }
    for (const bad of FORBIDDEN_BRAND_STRINGS) {
      if (val.includes(bad)) {
        errors.push(`slot "${slotKey}" rejected: forbidden public string "${bad}"`);
      }
    }
    const lower = val.toLowerCase();
    for (const tell of BANNED_VOICE_TELLS) {
      const re = new RegExp(`\\b${tell.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
      if (re.test(lower)) {
        errors.push(`slot "${slotKey}" rejected by VOICE.md guardrail: "${tell}"`);
      }
    }
    if (spec.kind === "https_url" && val.length > 0 && !isSafeHttpsUrl(val)) {
      errors.push(`slot "${slotKey}" must be a public https:// URL`);
      continue;
    }
    if (spec.requiredMarker && val.length > 0 && !val.includes(spec.requiredMarker)) {
      errors.push(`slot "${slotKey}" must retain required contract marker "${spec.requiredMarker}"`);
      continue;
    }
    normalized[slotKey] = val;
  }

  if (errors.length > 0) return { ok: false, errors };
  const actor = typeof input.actor === "string" && input.actor.trim()
    ? input.actor.trim().slice(0, 80)
    : "founder";
  return { ok: true, site: siteId, reason, actor, slots: normalized };
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function canonicalRevisionPayload({ site, rev, prev_sha256, slots, actor, reason, ts, action, rolled_back_to }) {
  const sortedSlots = Object.fromEntries(Object.entries(slots).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return JSON.stringify({
    schema: CMS_REVISION_SCHEMA,
    site,
    rev,
    prev_sha256,
    action,
    rolled_back_to: rolled_back_to ?? null,
    actor,
    reason,
    ts,
    slots: sortedSlots,
  });
}

export async function readCmsState(storage, siteId) {
  const site = normalizeSiteId(siteId);
  if (!site) return null;
  const head = Number((await storage.get(`${CMS_PREFIX}head:${site}`)) ?? 0);
  const history = [];
  const start = Math.max(1, head - MAX_CMS_HISTORY + 1);
  for (let r = head; r >= start; r -= 1) {
    const rec = await storage.get(`${CMS_PREFIX}rev:${site}:${r}`);
    if (rec) history.push(rec);
  }
  const latest = history[0] ?? null;
  const effectiveSlots = {
    ...defaultSlotsForSite(site),
    ...(latest?.slots ?? {}),
  };
  return {
    schema: CMS_SCHEMA,
    site,
    site_meta: {
      id: CMS_SITES[site].id,
      name: CMS_SITES[site].name,
      description: CMS_SITES[site].description,
    },
    rev: latest ? latest.rev : 0,
    sha256: latest ? latest.sha256 : CMS_GENESIS_SHA,
    updated_at: latest ? latest.ts : null,
    slots: effectiveSlots,
    slot_schema: CMS_SITES[site].slots,
    history,
  };
}

export async function readPublicCms(storage, siteId) {
  const full = await readCmsState(storage, siteId);
  if (!full) return null;
  // Public visitors receive ONLY published slots and revision hash — zero actor/reason/history metadata.
  return {
    schema: CMS_SCHEMA,
    site: full.site,
    rev: full.rev,
    sha256: full.sha256,
    updated_at: full.updated_at,
    slots: full.slots,
  };
}

export async function publishCmsRevision(storage, input, now = Date.now()) {
  const check = validateCmsPublish(input);
  if (!check.ok) return { ok: false, status: 422, errors: check.errors };
  const { site, reason, actor, slots: patch } = check;
  const current = await readCmsState(storage, site);
  const merged = { ...current.slots, ...patch };
  const rev = current.rev + 1;
  const prev_sha256 = current.sha256;
  const ts = now;
  const record = {
    schema: CMS_REVISION_SCHEMA,
    site,
    rev,
    ts,
    actor,
    reason,
    action: "publish",
    rolled_back_to: null,
    prev_sha256,
    slots: merged,
    changed_keys: Object.keys(patch).sort(),
  };
  record.sha256 = await sha256Hex(canonicalRevisionPayload(record));
  await storage.transaction(async (txn) => {
    await txn.put(`${CMS_PREFIX}rev:${site}:${rev}`, record);
    await txn.put(`${CMS_PREFIX}head:${site}`, rev);
  });
  return { ok: true, status: 200, revision: record };
}

export async function rollbackCmsRevision(storage, input, now = Date.now()) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, status: 400, errors: ["body must be a JSON object"] };
  }
  const site = normalizeSiteId(input.site);
  if (!site) return { ok: false, status: 422, errors: ["unknown site"] };
  const targetRev = Number(input.target_rev);
  if (!Number.isInteger(targetRev) || targetRev < 0) {
    return { ok: false, status: 422, errors: ["target_rev must be a non-negative integer"] };
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 3 || reason.length > 240) {
    return { ok: false, status: 422, errors: ["reason is required (3..240 chars)"] };
  }
  const actor = typeof input.actor === "string" && input.actor.trim()
    ? input.actor.trim().slice(0, 80)
    : "founder";

  const current = await readCmsState(storage, site);
  let targetSlots;
  if (targetRev === 0) {
    targetSlots = defaultSlotsForSite(site);
  } else {
    const found = await storage.get(`${CMS_PREFIX}rev:${site}:${targetRev}`);
    if (!found) return { ok: false, status: 404, errors: [`revision ${targetRev} not found`] };
    targetSlots = { ...defaultSlotsForSite(site), ...(found.slots ?? {}) };
  }

  const rev = current.rev + 1;
  const record = {
    schema: CMS_REVISION_SCHEMA,
    site,
    rev,
    ts: now,
    actor,
    reason,
    action: "rollback",
    rolled_back_to: targetRev,
    prev_sha256: current.sha256,
    slots: targetSlots,
    changed_keys: Object.keys(targetSlots).sort(),
  };
  record.sha256 = await sha256Hex(canonicalRevisionPayload(record));
  await storage.transaction(async (txn) => {
    await txn.put(`${CMS_PREFIX}rev:${site}:${rev}`, record);
    await txn.put(`${CMS_PREFIX}head:${site}`, rev);
  });
  return { ok: true, status: 200, revision: record };
}
