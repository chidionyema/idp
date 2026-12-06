// The capability registry as live-state events: one event per record, plus one summary event that
// carries the committed file's sha256 and counts.
//
// Source: catalog/estate-capability-registry.json on main, written by bin/capability-index. The
// sweep re-sends every record each run, so a registry the sweep stops publishing goes BLIND
// (stale) in the live state instead of being shown as current.
//
// Every-iota preservation: core 6 fields stay identical for minimal records; rich atomic fields
// (contract, proof, depends_on, consumers, mirrors, also_declared_in, blind, known_issues,
// metrics, cost, rung, writer, health source/observed_at) are carried whenever present so the
// founder surface never loses a single iota of registry truth.
import { createHash } from "node:crypto";

export const SOURCE = "capability-registry";
export const KIND = "capability";
export const SUMMARY_KIND = "capability-registry";
export const SUMMARY_MAX = 240;

const isStr = (v) => typeof v === "string" && v.length > 0;
const strList = (v, limit = 24) =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length > 0).slice(0, limit) : null;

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

function buildRecordValue(r) {
  const value = {
    kind: r.kind,
    plane: r.plane ?? null,
    health: r.health?.state ?? null,
    owner: r.owner ?? null,
    path: r.path ?? null,
    summary: clip(r.summary),
  };
  if (isStr(r.writer)) value.writer = r.writer;
  if (r.rung !== undefined && r.rung !== null) value.rung = r.rung;
  if (r.health && typeof r.health === "object") {
    if (isStr(r.health.source)) value.health_source = r.health.source;
    if (r.health.observed_at !== undefined && r.health.observed_at !== null) {
      value.health_observed_at = r.health.observed_at;
    }
  }
  if (r.contract && typeof r.contract === "object") {
    value.contract = {
      inputs: strList(r.contract.inputs, 16) ?? [],
      outputs: strList(r.contract.outputs, 16) ?? [],
      errors: strList(r.contract.errors, 16) ?? [],
      cost_class: isStr(r.contract.cost_class) ? r.contract.cost_class : null,
      latency_class: isStr(r.contract.latency_class) ? r.contract.latency_class : null,
    };
  }
  if (r.proof && typeof r.proof === "object") {
    value.proof = {
      receipt: r.proof.receipt ?? null,
      proven_at: r.proof.proven_at ?? null,
      window_s: typeof r.proof.window_s === "number" ? r.proof.window_s : null,
    };
  }
  if (r.cost && typeof r.cost === "object") {
    value.cost = {
      estimate: r.cost.estimate ?? null,
      unit: isStr(r.cost.unit) ? r.cost.unit : "usd",
    };
  }
  for (const field of ["depends_on", "consumers", "mirrors", "also_declared_in", "blind", "known_issues", "metrics"]) {
    const arr = strList(r[field], 32);
    if (arr !== null) value[field] = arr;
  }
  return value;
}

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
    value: buildRecordValue(r),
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
