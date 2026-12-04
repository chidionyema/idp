// The capability registry as live-state events: one event per record, plus one summary event that
// carries the committed file's sha256 and counts.
//
// Source: catalog/estate-capability-registry.json on main, written by bin/capability-index. The
// sweep re-sends every record each run, so a registry the sweep stops publishing goes BLIND
// (stale) in the live state instead of being shown as current.
import { createHash } from "node:crypto";

export const SOURCE = "capability-registry";
export const KIND = "capability";
export const SUMMARY_KIND = "capability-registry";
export const SUMMARY_MAX = 240;

const isStr = (v) => typeof v === "string" && v.length > 0;

/** The records of a parsed registry document, or throws with a reason. An unreadable registry is not an empty one. */
export function recordsOf(doc) {
  if (doc === null || typeof doc !== "object" || !Array.isArray(doc.records) || doc.records.length === 0) {
    throw new Error("registry has no records list");
  }
  const seen = new Set();
  for (const r of doc.records) {
    if (!isStr(r?.id) || !isStr(r?.kind)) throw new Error(`record ${JSON.stringify(r?.id)} has no id or kind`);
    if (seen.has(r.id)) throw new Error(`record ${r.id} is listed twice`);
    seen.add(r.id);
  }
  return doc.records;
}

const clip = (s) => (typeof s !== "string" ? null : s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX - 1)}…` : s);

/** The registry file's bytes as events. Throws (via recordsOf) when the bytes are not a registry. */
export function registryEvents(bytes, { now, intervalS = 3600, path = "catalog/estate-capability-registry.json" }) {
  const doc = JSON.parse(bytes.toString("utf8"));
  const records = recordsOf(doc);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const base = { source: SOURCE, ts: now, interval_s: intervalS };
  const events = records.map((r) => ({
    ...base,
    kind: KIND,
    subject: r.id,
    status: "DIRECT",
    value: {
      kind: r.kind,
      plane: r.plane ?? null,
      health: r.health?.state ?? null,
      owner: r.owner ?? null,
      path: r.path ?? null,
      summary: clip(r.summary),
    },
    evidence: { file: path, sha256 },
  }));
  events.push({
    ...base,
    kind: SUMMARY_KIND,
    subject: "main",
    status: "DIRECT",
    value: { records: records.length, counts: doc.counts ?? countKinds(records), generator: doc.generator ?? null },
    evidence: { file: path, sha256 },
  });
  return events;
}

/** When the registry cannot be read, the summary says so as BLIND, with the reason. Never an empty registry. */
export function registryBlind(reason, { now, intervalS = 3600 }) {
  return { source: SOURCE, kind: SUMMARY_KIND, subject: "main", ts: now, interval_s: intervalS, status: "BLIND", reason };
}

/**
 * BLIND subjects in a /registry.json body, plus 1 when the registry summary is absent (nothing was
 * ever published). null when the body is not a registry view at all, so the caller says BLIND.
 */
export function registryBlindCount(body) {
  if (body === null || typeof body !== "object" || body.schema !== "estate-live-state.v1") return null;
  if (body.subjects === null || typeof body.subjects !== "object" || !Array.isArray(body.blind)) return null;
  return body.blind.length + (`${SUMMARY_KIND}:main` in body.subjects ? 0 : 1);
}

// idp#9164: the witness no longer commits `counts` (a derived header two lanes rewrote on the same
// line); the summary derives it from the records, sorted by kind like the old header.
export function countKinds(records) {
  const counts = {};
  for (const r of records) {
    const kind = r?.kind ?? "unknown";
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}
