// The estate's trace spine: one append-only, bitemporal record of every consequential event, and a
// pure fold that turns it into the living graph (#8415, founder 2026-12-05 07:50: "Millisecond-
// resolution, causal, continuously evolving intelligence").
//
// Pure: no storage, no network, no clock. The caller passes `now`, so the same log and the same now
// always give the same view, and any past view is a replay (as-of transaction time) of the same log.
//
// Laws this file enforces:
//   - Every event carries its causal identity (`id`) and five millisecond timestamps: occurred,
//     observed, ingested, committed, projected. A missing timestamp makes that hop BLIND for that
//     event; it is never filled with 0 or with another hop's value.
//   - Time resolution is not delivery speed: propagation delay is measured per source and per hop,
//     as p50/p95/p99/max over the events that carry both ends.
//   - Bitemporal: valid time is `t.occurred` (when it was true), transaction time is `t.committed`
//     (when the estate learned it). Views can be cut on either axis.
//   - Reachability is dependency, not causation. Lineage answers "what depends on what"; nothing
//     here attributes a cause.
//   - The ultimate invariant is measured, not asserted: every consequential event either has an
//     evaluation linked to it or is counted, with the age of the oldest one.

export const TRACE_SCHEMA = "estate-trace-spine.v1";

// The stage ladder of one piece of work, from the founder's words to proven yield.
export const STAGES = Object.freeze([
  "captured", "compiled", "specified", "admitted", "claimed", "gated", "sealed", "merged", "deployed", "yielded",
]);
export const STAGE_INDEX = Object.freeze(Object.fromEntries(STAGES.map((s, i) => [s, i])));

// EPCIS / W3C PROV in four words: transformation (derived_from), aggregation (part_of),
// observation (observes) and evaluation (evaluates, which points at an event id, not an entity).
export const RELS = Object.freeze(["derived_from", "part_of", "observes", "evaluates", "supersedes"]);
export const TIMES = Object.freeze(["occurred", "observed", "ingested", "committed", "projected"]);
export const HOPS = Object.freeze([
  ["occurred", "observed"],
  ["observed", "ingested"],
  ["ingested", "committed"],
  ["committed", "projected"],
  ["occurred", "projected"],
]);

// Parcels: the units the founder tracks (an instruction, a submitted change, a derived obligation).
export const PARCEL_PREFIXES = Object.freeze(["inst:", "pr:", "obl:"]);
// Event kinds that close a parcel without reaching its target.
export const CLOSING_KINDS = Object.freeze(["pr.closed", "obligation.failed", "obligation.superseded"]);
export const EVAL_GRACE_MS = 60_000;

// Conscience, the spine's epistemic admission (founder 2026-12-05 07:54: "Conscience governs
// epistemic admission"). Every event is one typed claim. An observation states what was seen; a
// hypothesis is kept apart and can never move work; an evaluation names what it evaluates; a
// retraction supersedes, and a source may retract only its own claims.
export const CLAIMS = Object.freeze(["observation", "hypothesis", "evaluation", "retraction"]);
export const CONTRADICTION_TOLERANCE_MS = 60_000;
export const FUTURE_SKEW_MS = 60_000;
export const MAX_LINKS = 16;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@#-]{1,159}$/;
const isMs = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Why an incoming event cannot be admitted, or null. The server stamps ingested/committed itself. */
export function traceEventProblem(e) {
  if (e === null || typeof e !== "object" || Array.isArray(e)) return "not an object";
  if (typeof e.id !== "string" || !ID_RE.test(e.id)) return "id missing or malformed";
  if (typeof e.source !== "string" || !ID_RE.test(e.source)) return "source missing or malformed";
  if (typeof e.kind !== "string" || !/^[a-z][a-z0-9_.-]{1,63}$/.test(e.kind)) return "kind missing or malformed";
  if (typeof e.entity !== "string" || !ID_RE.test(e.entity)) return "entity missing or malformed";
  if (e.stage !== undefined && !(e.stage in STAGE_INDEX)) return `stage '${String(e.stage)}' is not on the ladder`;
  if (!e.t || typeof e.t !== "object") return "t missing";
  if (!isMs(e.t.occurred)) return "t.occurred missing";
  if (!isMs(e.t.observed)) return "t.observed missing";
  if (e.t.observed < e.t.occurred) return "observed before it occurred";
  if (e.links !== undefined) {
    if (!Array.isArray(e.links) || e.links.length > MAX_LINKS) return `links must be an array of at most ${MAX_LINKS}`;
    for (const l of e.links) {
      if (!l || !RELS.includes(l.rel)) return "link rel unknown";
      if (typeof l.to !== "string" || !ID_RE.test(l.to)) return "link target malformed";
    }
  }
  if (e.claim !== undefined && !CLAIMS.includes(e.claim)) return `claim '${String(e.claim)}' is not one of ${CLAIMS.join(", ")}`;
  const claim = e.claim ?? "observation";
  if (claim === "hypothesis" && e.stage !== undefined) return "a hypothesis cannot move work (no stage)";
  if (claim === "evaluation" && !(e.links ?? []).some((l) => l.rel === "evaluates")) return "an evaluation names what it evaluates";
  if (claim === "retraction" && !(e.links ?? []).some((l) => l.rel === "supersedes")) return "a retraction names what it supersedes";
  if (e.consequential !== undefined && typeof e.consequential !== "boolean") return "consequential must be boolean";
  if (e.consequential === true && (typeof e.evidence !== "string" || e.evidence.length === 0)) {
    return "a consequential event carries its evidence";
  }
  return null;
}

/** The record as stored: the client's fields plus the server's own ingested/committed stamps. */
export function stampEvent(e, ingestedMs, committedMs, batch) {
  const t = {};
  for (const k of TIMES) if (isMs(e.t?.[k])) t[k] = e.t[k];
  t.ingested = ingestedMs;
  t.committed = committedMs;
  delete t.projected; // projection is stamped per batch, when the view actually received it
  const out = { id: e.id, source: e.source, kind: e.kind, entity: e.entity, t, batch };
  if (e.stage !== undefined) out.stage = e.stage;
  if (e.links !== undefined) out.links = e.links.map((l) => ({ rel: l.rel, to: l.to }));
  if (e.claim !== undefined) out.claim = e.claim;
  if (e.consequential !== undefined) out.consequential = e.consequential;
  if (e.evidence !== undefined) out.evidence = String(e.evidence).slice(0, 400);
  if (e.value !== undefined) out.value = e.value;
  return out;
}

/** Conscience at the door, for checks that need the record: a source retracts only its own claims. */
export function conscienceProblem(e, superseded) {
  if ((e.claim ?? "observation") !== "retraction" && !(e.links ?? []).some((l) => l.rel === "supersedes")) return null;
  for (const l of e.links ?? []) {
    if (l.rel !== "supersedes") continue;
    const target = superseded?.[l.to];
    if (!target) return `supersedes '${l.to}', which is not in the record`;
    if (target.source !== e.source) return `'${e.source}' cannot retract a claim made by '${target.source}'`;
  }
  return null;
}

/** Same entity, same kind, different sources that disagree on when it happened: kept, and shown. */
export function contradictions(g) {
  const out = [];
  for (const [ent, evs] of g.byEntity) {
    const byKind = new Map();
    for (const e of evs) {
      if ((e.claim ?? "observation") !== "observation") continue;
      if (!byKind.has(e.kind)) byKind.set(e.kind, []);
      byKind.get(e.kind).push(e);
    }
    for (const [kind, list] of byKind) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i];
          const b = list[j];
          if (a.source !== b.source && Math.abs(a.t.occurred - b.t.occurred) > CONTRADICTION_TOLERANCE_MS) {
            out.push({ entity: ent, kind, a: a.id, b: b.id, delta_ms: Math.abs(a.t.occurred - b.t.occurred) });
          }
        }
      }
    }
  }
  return out.slice(0, 30);
}

/** Latency measured by an independent clock (the watchdog's own), kept as events and summarised. */
export function independentLatency(g) {
  const pick = (k) => g.events.filter((e) => e.kind === "watchdog.latency").map((e) => (typeof e.value?.[k] === "number" ? e.value[k] : NaN));
  return { source: "watchdog-gha", ack_ms: summarise(pick("ack_ms")), push_ms: summarise(pick("push_ms")), visible_ms: summarise(pick("visible_ms")) };
}

/** Canonical bytes of a view for comparison across homes (the clock-dependent field removed). */
export function canonicalView(view) {
  const strip = (v) => (Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => k !== "now").map((k) => [k, strip(v[k])])) : v);
  return JSON.stringify(strip(view));
}

/** The fields that define an event's meaning; two writes of one id must agree on these. */
export function meaningOf(e) {
  return JSON.stringify([e.source, e.kind, e.entity, e.stage ?? null, e.claim ?? null, e.t?.occurred, e.links ?? [], e.value ?? null]);
}

// ------------------------------------------------------------------------------------ statistics

/** Nearest-rank quantile of an ascending array, or null when empty. */
export function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1];
}

export function summarise(values) {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (s.length === 0) return { n: 0, status: "BLIND" };
  return { n: s.length, p50: quantile(s, 0.5), p95: quantile(s, 0.95), p99: quantile(s, 0.99), max: s[s.length - 1] };
}

// ------------------------------------------------------------------------------------ the fold

function asOfFilter(events, { asOfTx, asOfValid } = {}) {
  return events.filter(
    (e) => (asOfTx === undefined || e.t.committed <= asOfTx) && (asOfValid === undefined || e.t.occurred <= asOfValid),
  );
}

/**
 * Build the graph. Returns { events (deduped, ordered), byEntity, parents, children, superseded }.
 * Edges point from the event's entity to the link target (child -> parent).
 */
export function buildGraph(rawEvents, opts = {}) {
  const seen = new Map();
  for (const e of asOfFilter(rawEvents, opts)) {
    const prev = seen.get(e.id);
    if (!prev || e.t.committed < prev.t.committed) seen.set(e.id, e);
  }
  const superseded = new Set();
  for (const e of seen.values()) for (const l of e.links ?? []) if (l.rel === "supersedes") superseded.add(l.to);
  const events = [...seen.values()]
    .filter((e) => !superseded.has(e.id))
    .sort((a, b) => a.t.occurred - b.t.occurred || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byEntity = new Map();
  const parents = new Map();
  const children = new Map();
  const add = (m, k, v) => {
    if (!m.has(k)) m.set(k, new Set());
    m.get(k).add(v);
  };
  for (const e of events) {
    if (!byEntity.has(e.entity)) byEntity.set(e.entity, []);
    byEntity.get(e.entity).push(e);
    for (const l of e.links ?? []) {
      if (l.rel === "evaluates" || l.rel === "supersedes") continue;
      add(parents, e.entity, l.to);
      add(children, l.to, e.entity);
    }
  }
  return { events, byEntity, parents, children, superseded };
}

function closure(start, edges) {
  const out = new Set([start]);
  const queue = [start];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const next of edges.get(cur) ?? []) {
      if (!out.has(next)) {
        out.add(next);
        queue.push(next);
      }
    }
  }
  return out;
}

/** Everything that depends on `entity` (forward: its work, commits, runs, deploys, yield). */
export const traceForward = (g, entity) => closure(entity, g.children);
/** Everything `entity` depends on (backward: towards the founder's words). */
export const traceBackward = (g, entity) => closure(entity, g.parents);

/** First time each stage was reached across a set of entities. */
export function stageTimes(g, entities) {
  const out = {};
  for (const ent of entities) {
    for (const e of g.byEntity.get(ent) ?? []) {
      if (e.stage === undefined) continue;
      if (out[e.stage] === undefined || e.t.occurred < out[e.stage]) out[e.stage] = e.t.occurred;
    }
  }
  return out;
}

const furthest = (times) => {
  let best = -1;
  for (const s of Object.keys(times)) best = Math.max(best, STAGE_INDEX[s]);
  return best;
};

/** Per parcel: its forward lineage, stage times, current stage and whether it closed short. */
export function rootsOf(g) {
  const roots = [];
  for (const ent of g.byEntity.keys()) {
    if (!PARCEL_PREFIXES.some((p) => ent.startsWith(p))) continue;
    const reach = traceForward(g, ent);
    const times = stageTimes(g, reach);
    const idx = furthest(times);
    const closer = (g.byEntity.get(ent) ?? []).find((e) => CLOSING_KINDS.includes(e.kind));
    const titled = (g.byEntity.get(ent) ?? []).find((e) => typeof e.value?.title === "string");
    roots.push({ entity: ent, reach, times, stage: idx >= 0 ? STAGES[idx] : null, stage_index: idx, closed: closer ? closer.kind : null, title: titled ? titled.value.title : null });
  }
  return roots;
}

/**
 * Residual-time distributions. For a stage s and target T, the sample set is every root that
 * reached both: t_T - t_s. "Next" is the time from s to the next stage that root reached.
 */
export function stageModel(roots, target = "merged") {
  const toTarget = {};
  const toNext = {};
  for (const r of roots) {
    if (r.closed !== null && r.times[target] === undefined) continue; // abandoned work is not a duration sample
    const reached = Object.entries(r.times).sort((a, b) => STAGE_INDEX[a[0]] - STAGE_INDEX[b[0]]);
    for (let i = 0; i < reached.length; i++) {
      const [s, ts] = reached[i];
      if (i + 1 < reached.length) (toNext[s] ??= []).push(Math.max(0, reached[i + 1][1] - ts));
      if (r.times[target] !== undefined && STAGE_INDEX[s] < STAGE_INDEX[target]) {
        (toTarget[s] ??= []).push(Math.max(0, r.times[target] - ts));
      }
    }
  }
  for (const m of [toTarget, toNext]) for (const k of Object.keys(m)) m[k].sort((a, b) => a - b);
  return { target, toTarget, toNext };
}

/**
 * ETA of a root sitting at stage s for `elapsed` ms: the conditional residual time
 * quantile(X - e | X > e) over the history. BLIND when no history outlived the elapsed time.
 */
export function eta(model, stage, elapsedMs) {
  const xs = model.toTarget[stage] ?? [];
  const alive = xs.filter((x) => x > elapsedMs).map((x) => x - elapsedMs);
  if (alive.length === 0) {
    return { status: "BLIND", reason: xs.length === 0 ? `no history from '${stage}' to '${model.target}'` : "older than every past case", n: xs.length };
  }
  return { status: "ESTIMATED", n: alive.length, p50_ms: quantile(alive, 0.5), p90_ms: quantile(alive, 0.9) };
}

/**
 * Calibration, leave-one-out: for each past case, would the p50/p90 made from the OTHER cases have
 * contained it? A calibrated forecast lands near 0.5 and 0.9.
 */
export function calibration(model) {
  let n = 0;
  let in50 = 0;
  let in90 = 0;
  for (const xs of Object.values(model.toTarget)) {
    if (xs.length < 5) continue;
    for (let i = 0; i < xs.length; i++) {
      const others = xs.slice(0, i).concat(xs.slice(i + 1));
      n += 1;
      if (xs[i] <= quantile(others, 0.5)) in50 += 1;
      if (xs[i] <= quantile(others, 0.9)) in90 += 1;
    }
  }
  if (n === 0) return { status: "BLIND", reason: "fewer than 5 closed cases at every stage", n };
  return { status: "DIRECT", n, inside_p50: in50 / n, inside_p90: in90 / n };
}

/** Consequential events with no evaluation after the grace period: the ultimate invariant. */
export function unevaluated(g, now) {
  const evaluated = new Set();
  for (const e of g.events) for (const l of e.links ?? []) if (l.rel === "evaluates") evaluated.add(l.to);
  const open = g.events.filter((e) => e.consequential === true && !evaluated.has(e.id) && now - e.t.committed > EVAL_GRACE_MS);
  const oldest = open.reduce((m, e) => Math.min(m, e.t.committed), Infinity);
  return { count: open.length, oldest_age_ms: open.length ? now - oldest : 0, ids: open.slice(0, 20).map((e) => e.id) };
}

/** Propagation delay per source and hop, from events that carry both ends. */
export function latency(g, projections = {}) {
  const per = {};
  for (const e of g.events) {
    const t = { ...e.t };
    if (!isMs(t.projected) && isMs(projections[e.batch])) t.projected = projections[e.batch];
    const src = (per[e.source] ??= {});
    for (const [a, b] of HOPS) {
      const key = `${a}->${b}`;
      (src[key] ??= []).push(isMs(t[a]) && isMs(t[b]) ? t[b] - t[a] : NaN);
    }
  }
  const out = {};
  for (const [src, hops] of Object.entries(per)) {
    out[src] = {};
    for (const [hop, xs] of Object.entries(hops)) out[src][hop] = summarise(xs);
  }
  return out;
}

/** Share of deployed things that trace back to an obligation, and to the founder's own words. */
export function completeness(g) {
  const deployed = [...g.byEntity.keys()].filter((ent) => (g.byEntity.get(ent) ?? []).some((e) => e.stage === "deployed"));
  if (deployed.length === 0) return { status: "BLIND", reason: "no deploy observed yet", deployed: 0 };
  let toObligation = 0;
  let toInstruction = 0;
  const orphans = [];
  for (const d of deployed) {
    const back = [...traceBackward(g, d)];
    const ob = back.some((x) => x.startsWith("issue:"));
    const ins = back.some((x) => x.startsWith("inst:"));
    if (ob) toObligation += 1;
    if (ins) toInstruction += 1;
    if (!ob && !ins && orphans.length < 20) orphans.push(d);
  }
  return {
    status: "DIRECT",
    deployed: deployed.length,
    to_obligation: toObligation / deployed.length,
    to_instruction: toInstruction / deployed.length,
    orphans,
  };
}

/**
 * The whole view: graph, open work with ETA and exceptions, invariant, latency, completeness,
 * calibration. `projections` maps batch -> projected ms.
 */
export function foldTrace(events, now, { asOfTx, asOfValid, projections = {}, target = "merged", limit = 60 } = {}) {
  const g = buildGraph(events, { asOfTx, asOfValid });
  const roots = rootsOf(g);
  const model = stageModel(roots, target);
  const open = [];
  const exceptions = [];
  for (const r of roots) {
    if (r.stage_index < 0) continue;
    const done = r.times[target] !== undefined || r.times.yielded !== undefined || r.closed !== null;
    const since = r.times[r.stage];
    const elapsed = Math.max(0, now - since);
    const row = {
      entity: r.entity,
      title: r.title,
      stage: r.stage,
      stage_index: r.stage_index,
      since_ms: since,
      elapsed_ms: elapsed,
      reach: r.reach.size,
      times: r.times,
      done,
      closed: r.closed,
    };
    if (!done) {
      row.eta = eta(model, r.stage, elapsed);
      const next = model.toNext[r.stage] ?? [];
      const p90 = quantile(next, 0.9);
      if (p90 !== null && next.length >= 5 && elapsed > p90) {
        exceptions.push({ entity: r.entity, stage: r.stage, elapsed_ms: elapsed, p90_ms: p90, n: next.length });
      }
    }
    open.push(row);
  }
  open.sort((a, b) => Number(a.done) - Number(b.done) || b.since_ms - a.since_ms);
  return {
    schema: TRACE_SCHEMA,
    now,
    as_of: { tx: asOfTx ?? null, valid: asOfValid ?? null },
    events: g.events.length,
    entities: g.byEntity.size,
    roots: roots.length,
    delivered: open.filter((r) => r.done && r.closed === null).length,
    closed_short: open.filter((r) => r.closed !== null && r.times[target] === undefined).length,
    in_flight: open.filter((r) => !r.done).length,
    work: open.slice(0, limit),
    exceptions: exceptions.sort((a, b) => b.elapsed_ms - a.elapsed_ms).slice(0, 30),
    invariant: unevaluated(g, now),
    contradictions: contradictions(g),
    independent_latency: independentLatency(g),
    latency: latency(g, projections),
    completeness: completeness(g),
    calibration: calibration(model),
    model: Object.fromEntries(Object.entries(model.toTarget).map(([s, xs]) => [s, summarise(xs)])),
  };
}

/** One entity's lineage both ways with its events, for the waterfall. */
export function lineage(events, entity, now, opts = {}) {
  const g = buildGraph(events, opts);
  if (!g.byEntity.has(entity) && !g.children.has(entity)) return null;
  const forward = [...traceForward(g, entity)];
  const backward = [...traceBackward(g, entity)];
  const steps = [];
  for (const ent of new Set([...backward, ...forward])) {
    for (const e of g.byEntity.get(ent) ?? []) steps.push(e);
  }
  steps.sort((a, b) => a.t.occurred - b.t.occurred || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { entity, now, forward, backward, times: stageTimes(g, new Set(forward)), steps: steps.slice(-200) };
}
