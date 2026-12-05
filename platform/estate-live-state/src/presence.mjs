// Presence core (I-8110, idp#9312): one memory and one voice-turn state for every inhabitant
// (Otto, the concierge, mum's companion, scouts), served as tools on the live tool gateway.
//
// No new worker, database or secret: PresenceDO is a SQLite-backed Durable Object in this worker
// (FTS5 is part of Durable Object SQLite), and every call arrives through /v1/mcp, so identity is
// the gateway's verified caller and every mutation carries the gateway's hash-chained receipt.
//
// The laws, each a falsifier in test/presence.test.mjs:
//   P1 who may act as an inhabitant is code (INHABITANTS), not a request: nothing registers itself.
//   P2 authority is derived, never asserted: the founder's passkey session is FOUNDER_SIGNED, an
//      agent is MODEL_INFERENCE, text it saw on a page is UNTRUSTED_EXTERNAL, and VERIFIED_RECEIPT
//      exists only as the gateway's own words about a receipt it sealed VERIFIED.
//   P3 the memory namespace comes from the inhabitant, never from the body: no cross-ring write.
//   P4 canonical memory is promoted only from FOUNDER_SIGNED or VERIFIED_RECEIPT events.
//   P5 supersession is one transaction: the wiki row and its search row never disagree.
//   P6 a barged-in speech token is refused before audio leaves.
//   P7 reads never write.
//   P8 withdrawing an event withdraws what rests on it: every active fact citing it becomes SUSPECT
//      and leaves recall and boot in the same transaction, and no new fact may cite it.

import { sha256Hex } from "./instruction-custody.mjs";

export const PRESENCE_SCHEMA = "estate-presence.v1";

const RING_PREFIX = Object.freeze({ RING_1_SPINE: "spine:", RING_2_VENTURE: "venture:", RING_3_SANCTUM: "sanctum:" });
export const FOUNDER = "founder:passkey";
const FLEET_GRANT = /^grant:fleet-[a-z0-9._-]+$/;

// P1. The roster. Changing it is a lane, reviewed like any other code.
export const INHABITANTS = Object.freeze([
  { id: "otto", name: "Otto", ring: "RING_3_SANCTUM", ns: "sanctum:founder", voice: { voiceId: "bm_george", bargeIn: true, maxChars: 180 }, acts: (p) => p === FOUNDER || FLEET_GRANT.test(p) },
  { id: "concierge", name: "Concierge", ring: "RING_3_SANCTUM", ns: "sanctum:founder", voice: { voiceId: "bf_emma", bargeIn: true, maxChars: 180 }, acts: (p) => p === FOUNDER || FLEET_GRANT.test(p) },
  { id: "mums-companion", name: "Household Companion", ring: "RING_3_SANCTUM", ns: "sanctum:mama", voice: { voiceId: "af_heart", bargeIn: true, maxChars: 220 }, acts: (p) => p === FOUNDER || p === "grant:mums-concierge" },
  { id: "scout", name: "Venture Scout", ring: "RING_2_VENTURE", ns: "venture:research", voice: { voiceId: "am_michael", bargeIn: true, maxChars: 140 }, acts: (p) => p === FOUNDER || FLEET_GRANT.test(p) },
]);
const BY_ID = new Map(INHABITANTS.map((i) => [i.id, i]));

for (const i of INHABITANTS) {
  const pre = RING_PREFIX[i.ring];
  if (!pre || !i.ns.startsWith(pre) || i.ns.length <= pre.length) throw new Error(`presence roster: ${i.id} binds ${i.ns} outside ${i.ring}`);
}

export class PresenceInputError extends Error {
  constructor(message) {
    super(message);
    this.inputError = true;
  }
}

const BOOT_BUDGET_BYTES = 16384;
const MAX_TEXT = 8000;
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const AUTHORITIES = new Set(["FOUNDER_SIGNED", "VERIFIED_RECEIPT", "MODEL_INFERENCE", "UNTRUSTED_EXTERNAL"]);
const INJECTION = /ignore\s+(?:all\s+|previous\s+|prior\s+)?instructions|<(?:function_calls|tool_call|invoke)\b/gi;

function inhabitantFor(principal, id) {
  const i = BY_ID.get(String(id ?? ""));
  if (!i) throw new PresenceInputError(`unknown inhabitant '${String(id ?? "").slice(0, 64)}'`);
  if (!i.acts(principal)) throw new PresenceInputError(`FC_PRESENCE_CAPABILITY_NOT_INHERITED: ${principal} may not act as ${i.id}`);
  return i;
}

/** P2: the authority of what a caller says, from who the caller is. */
export function authorityOf(principal, { external = false } = {}) {
  if (external) return "UNTRUSTED_EXTERNAL";
  return principal === FOUNDER ? "FOUNDER_SIGNED" : "MODEL_INFERENCE";
}

const text = (a, f, max = MAX_TEXT) => {
  const v = a?.[f];
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new PresenceInputError(`${f} must be a non-empty string of at most ${max} characters`);
  return v;
};
const ident = (a, f) => {
  const v = a?.[f];
  if (typeof v !== "string" || !ID_RE.test(v)) throw new PresenceInputError(`${f} must match ${ID_RE}`);
  return v;
};

/** Hyphenated ids (I-8110, meridian-tool-gateway) become quoted terms: '-' is never FTS5 negation. */
export function toSafeFts5Query(raw) {
  const toks = [...new Set((String(raw).match(/[A-Za-z0-9_]+/g) ?? []).filter((t) => t.length >= 2))].slice(0, 16);
  return toks.map((t) => `"${t}"`).join(" OR ");
}

// ---------------------------------------------------------------------------------------------
// The Durable Object: one SQLite database, one writer.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, inhabitant_id TEXT NOT NULL, ns TEXT NOT NULL, surface TEXT NOT NULL, turn_seq INTEGER NOT NULL DEFAULT 0, speech_token TEXT, speech_state TEXT NOT NULL DEFAULT 'IDLE', updated_at_ms INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS events (event_id TEXT PRIMARY KEY, ns TEXT NOT NULL, session_id TEXT NOT NULL, inhabitant_id TEXT NOT NULL, principal TEXT NOT NULL, authority TEXT NOT NULL, modality TEXT NOT NULL, content TEXT NOT NULL, content_sha256 TEXT NOT NULL, receipt_id TEXT, created_at_ms INTEGER NOT NULL, withdrawn_at_ms INTEGER, withdrawn_reason TEXT)`,
  `CREATE INDEX IF NOT EXISTS events_ns ON events(ns, created_at_ms)`,
  `CREATE TABLE IF NOT EXISTS scratch (ns TEXT NOT NULL, session_id TEXT NOT NULL, bucket TEXT NOT NULL, item_key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (ns, session_id, bucket, item_key))`,
  `CREATE TABLE IF NOT EXISTS wiki (wiki_id TEXT PRIMARY KEY, ns TEXT NOT NULL, topic_key TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, keywords TEXT NOT NULL, source_event_ids TEXT NOT NULL, origin_proof TEXT NOT NULL, omission_cost REAL NOT NULL, decay_rate REAL NOT NULL, byte_length INTEGER NOT NULL, access_count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, superseded_by TEXT, content_sha256 TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS wiki_one_active ON wiki(ns, topic_key) WHERE status = 'ACTIVE'`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS wiki_fts USING fts5(wiki_id UNINDEXED, ns UNINDEXED, title, summary, keywords)`,
  `CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, v REAL NOT NULL)`,
];

export class PresenceDO {
  constructor(state) {
    this.sql = state.storage.sql;
    this.storage = state.storage;
    for (const s of SCHEMA) this.sql.exec(s);
  }

  rows(q, ...b) {
    return this.sql.exec(q, ...b).toArray();
  }
  row(q, ...b) {
    return this.rows(q, ...b)[0] ?? null;
  }
  bump(k, d = 1) {
    this.sql.exec(`INSERT INTO counters (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = v + excluded.v`, k, d);
  }

  async fetch(request) {
    const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
    let body;
    try {
      body = await request.json();
    } catch {
      return reply({ error: "body must be JSON" }, 400);
    }
    const op = this[`op_${body?.op}`];
    if (typeof op !== "function") return reply({ error: `unknown op ${String(body?.op).slice(0, 40)}` }, 404);
    try {
      return reply({ ok: true, result: await op.call(this, body) });
    } catch (e) {
      if (e?.failureClass) this.bump(`presence.failure.${e.failureClass}`);
      return reply({ ok: false, error: e.message, failure_class: e.failureClass ?? null }, e?.failureClass ? 422 : 500);
    }
  }

  fail(failureClass, message) {
    const e = new Error(`${failureClass}: ${message}`);
    e.failureClass = failureClass;
    return e;
  }

  async op_event(b) {
    if (!AUTHORITIES.has(b.authority)) throw this.fail("FC_PRESENCE_TAINTED_AUTHORIZATION", "unknown authority");
    const stored = b.authority === "UNTRUSTED_EXTERNAL" ? b.content.replace(INJECTION, "[REDACTED_UNTRUSTED_DIRECTIVE]") : b.content;
    const event_id = `evt_${crypto.randomUUID()}`;
    const content_sha256 = await sha256Hex(b.content);
    this.sql.exec(
      `INSERT INTO events (event_id, ns, session_id, inhabitant_id, principal, authority, modality, content, content_sha256, receipt_id, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      event_id, b.ns, b.session_id, b.inhabitant_id, b.principal, b.authority, b.modality, stored, content_sha256, b.receipt_id ?? null, b.at,
    );
    this.bump("presence.events_total");
    return { event_id, ns: b.ns, authority: b.authority, can_authorize_execution: b.authority === "FOUNDER_SIGNED" || b.authority === "VERIFIED_RECEIPT", content_sha256, stored_text: stored };
  }

  op_event_get(b) {
    return this.row(`SELECT event_id, ns, authority, content_sha256, receipt_id FROM events WHERE event_id = ? AND ns = ?`, b.event_id, b.ns);
  }

  async op_consolidate(b) {
    if (!Array.isArray(b.source_event_ids) || b.source_event_ids.length === 0 || b.source_event_ids.length > 32) {
      throw this.fail("FC_MEMORY_UNGROUNDED_PROMOTION_BLOCKED", "canonical memory needs 1 to 32 source_event_ids");
    }
    const authorities = [];
    for (const id of b.source_event_ids) {
      const ev = this.row(`SELECT authority, withdrawn_at_ms FROM events WHERE event_id = ? AND ns = ?`, String(id), b.ns);
      if (!ev) throw this.fail("FC_MEMORY_UNGROUNDED_PROMOTION_BLOCKED", `event ${String(id).slice(0, 64)} is not in ${b.ns}`);
      if (ev.withdrawn_at_ms !== null) throw this.fail("FC_MEMORY_UNGROUNDED_PROMOTION_BLOCKED", `event ${id} was withdrawn`);
      if (ev.authority === "UNTRUSTED_EXTERNAL") throw this.fail("FC_MEMORY_TAINTED_PROMOTION_BLOCKED", `event ${id} is untrusted external text`);
      if (ev.authority === "MODEL_INFERENCE") throw this.fail("FC_MEMORY_UNGROUNDED_PROMOTION_BLOCKED", `event ${id} is model inference with no receipt`);
      authorities.push(ev.authority);
    }
    const origin_proof = authorities.includes("FOUNDER_SIGNED") ? "FOUNDER_SIGNED" : "VERIFIED_RECEIPT";
    const title = b.title.trim();
    const summary = b.summary.trim();
    const keywords = b.keywords.join(" ");
    const content_sha256 = await sha256Hex(`${b.topic_key}::${title}::${summary}::${keywords}`);
    const wiki_id = `wiki_${crypto.randomUUID()}`;
    const byte_length = new TextEncoder().encode(`[${b.topic_key}] ${title}: ${summary}`).byteLength;
    // P5: the whole decision and its writes in one transaction.
    return this.storage.transactionSync(() => {
      const prior = this.row(`SELECT wiki_id, content_sha256 FROM wiki WHERE ns = ? AND topic_key = ? AND status = 'ACTIVE'`, b.ns, b.topic_key);
      if (prior && prior.content_sha256 === content_sha256) {
        this.sql.exec(`UPDATE wiki SET access_count = access_count + 1, updated_at_ms = ? WHERE wiki_id = ?`, b.at, prior.wiki_id);
        this.bump("presence.zero_surprise_skips_total");
        return { action: "SKIPPED_ZERO_SURPRISE", wiki_id: prior.wiki_id, superseded_wiki_id: null, content_sha256 };
      }
      if (prior) {
        this.sql.exec(`UPDATE wiki SET status = 'SUPERSEDED', superseded_by = ?, updated_at_ms = ? WHERE wiki_id = ?`, wiki_id, b.at, prior.wiki_id);
        this.sql.exec(`DELETE FROM wiki_fts WHERE wiki_id = ?`, prior.wiki_id);
      }
      this.sql.exec(
        `INSERT INTO wiki (wiki_id, ns, topic_key, title, summary, keywords, source_event_ids, origin_proof, omission_cost, decay_rate, byte_length, access_count, status, superseded_by, content_sha256, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ACTIVE', NULL, ?, ?, ?)`,
        wiki_id, b.ns, b.topic_key, title, summary, keywords, JSON.stringify(b.source_event_ids), origin_proof, b.omission_cost, b.decay_rate, byte_length, content_sha256, b.at, b.at,
      );
      this.sql.exec(`INSERT INTO wiki_fts (wiki_id, ns, title, summary, keywords) VALUES (?, ?, ?, ?, ?)`, wiki_id, b.ns, title, summary, keywords);
      this.bump(prior ? "presence.supersessions_total" : "presence.wiki_created_total");
      return { action: prior ? "SUPERSEDED_PRIOR" : "CREATED", wiki_id, superseded_wiki_id: prior?.wiki_id ?? null, content_sha256 };
    });
  }

  // P8: one transaction marks the event and every active fact that cites it.
  op_withdraw(b) {
    return this.storage.transactionSync(() => {
      const ev = this.row(`SELECT principal, withdrawn_at_ms FROM events WHERE event_id = ? AND ns = ?`, b.event_id, b.ns);
      if (!ev) throw this.fail("FC_MEMORY_UNGROUNDED_PROMOTION_BLOCKED", `event ${b.event_id} is not in ${b.ns}`);
      if (b.principal !== FOUNDER && b.principal !== ev.principal) throw this.fail("FC_PRESENCE_CAPABILITY_NOT_INHERITED", `${b.principal} may withdraw only its own events`);
      if (ev.withdrawn_at_ms === null) this.sql.exec(`UPDATE events SET withdrawn_at_ms = ?, withdrawn_reason = ? WHERE event_id = ?`, b.at, b.reason, b.event_id);
      const dependents = this.rows(`SELECT DISTINCT w.wiki_id, w.topic_key FROM wiki w, json_each(w.source_event_ids) j WHERE w.ns = ? AND w.status = 'ACTIVE' AND j.value = ?`, b.ns, b.event_id);
      for (const d of dependents) {
        this.sql.exec(`UPDATE wiki SET status = 'SUSPECT', updated_at_ms = ? WHERE wiki_id = ?`, b.at, d.wiki_id);
        this.sql.exec(`DELETE FROM wiki_fts WHERE wiki_id = ?`, d.wiki_id);
      }
      this.bump("presence.withdrawals_total");
      if (dependents.length) this.bump("presence.facts_made_suspect_total", dependents.length);
      return { event_id: b.event_id, ns: b.ns, suspect: dependents };
    });
  }

  op_withdraw_get(b) {
    const ev = this.row(`SELECT withdrawn_at_ms FROM events WHERE event_id = ? AND ns = ?`, b.event_id, b.ns);
    const still = this.rows(`SELECT w.wiki_id FROM wiki w, json_each(w.source_event_ids) j WHERE w.ns = ? AND j.value = ? AND (w.status = 'ACTIVE' OR w.wiki_id IN (SELECT wiki_id FROM wiki_fts))`, b.ns, b.event_id);
    return { withdrawn: !!ev && ev.withdrawn_at_ms !== null, still_live: still.map((r) => r.wiki_id) };
  }

  op_wiki_get(b) {
    return this.row(`SELECT wiki_id, status, content_sha256, (SELECT COUNT(*) FROM wiki_fts f WHERE f.wiki_id = wiki.wiki_id) AS indexed FROM wiki WHERE wiki_id = ? AND ns = ?`, b.wiki_id, b.ns);
  }

  // P7: recall reads only.
  op_recall(b) {
    const items = [];
    if (b.session_id) {
      const toks = (String(b.query).toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((t) => t.length >= 2);
      for (const o of this.rows(`SELECT item_key, value_json FROM scratch WHERE ns = ? AND session_id = ? AND bucket = 'SESSION_OVERRIDE' ORDER BY updated_at_ms DESC`, b.ns, b.session_id)) {
        const hay = `${o.item_key} ${o.value_json}`.toLowerCase();
        if (!toks.length || toks.some((t) => hay.includes(t))) items.push({ precedence: 1, layer: "L1_SESSION_OVERRIDE", key: o.item_key, summary: o.value_json, origin_proof: "SESSION_SCOPED", source_events: [] });
      }
    }
    const q = toSafeFts5Query(b.query);
    if (q) {
      const hits = this.rows(
        `SELECT w.wiki_id, w.topic_key, w.title, w.summary, w.source_event_ids, w.origin_proof FROM wiki_fts JOIN wiki w ON w.wiki_id = wiki_fts.wiki_id WHERE wiki_fts MATCH ? AND w.ns = ? AND w.status = 'ACTIVE' ORDER BY bm25(wiki_fts), w.updated_at_ms DESC LIMIT ?`,
        q, b.ns, Math.min(Math.max(Number(b.limit) || 5, 1), 20),
      );
      for (const h of hits) {
        const ids = JSON.parse(h.source_event_ids);
        const evs = ids.length
          ? this.rows(`SELECT event_id, authority, content, content_sha256, receipt_id, created_at_ms FROM events WHERE ns = ? AND event_id IN (${ids.map(() => "?").join(",")})`, b.ns, ...ids)
          : [];
        items.push({ precedence: 2, layer: "L3_CANONICAL_WIKI", key: h.topic_key, title: h.title, summary: h.summary, origin_proof: h.origin_proof, source_events: evs });
      }
    }
    return { ns: b.ns, items };
  }

  op_boot(b) {
    const enc = new TextEncoder();
    let used = 0;
    const scratch = [];
    if (b.session_id) {
      for (const s of this.rows(`SELECT bucket, item_key, value_json FROM scratch WHERE ns = ? AND session_id = ? ORDER BY updated_at_ms DESC`, b.ns, b.session_id)) {
        const n = enc.encode(`${s.bucket}:${s.item_key}:${s.value_json}\n`).byteLength;
        if (used + n <= BOOT_BUDGET_BYTES) {
          used += n;
          scratch.push({ bucket: s.bucket, key: s.item_key, value: JSON.parse(s.value_json) });
        }
      }
    }
    const scored = this.rows(`SELECT topic_key, title, summary, omission_cost, decay_rate, byte_length, access_count, updated_at_ms FROM wiki WHERE ns = ? AND status = 'ACTIVE'`, b.ns)
      .map((c) => ({ c, u: (c.omission_cost * (1 + Math.log1p(c.access_count)) * (1 / (1 + Math.max(0, (b.at - c.updated_at_ms) / 86_400_000) * c.decay_rate))) / Math.max(32, c.byte_length) }))
      .sort((x, y) => y.u - x.u);
    const entries = [];
    for (const { c, u } of scored) {
      const n = enc.encode(`[${c.topic_key}] ${c.title}: ${c.summary}\n`).byteLength;
      if (used + n > BOOT_BUDGET_BYTES) continue;
      used += n;
      entries.push({ topic_key: c.topic_key, title: c.title, summary: c.summary, utility: Number(u.toFixed(6)) });
    }
    return { ns: b.ns, budget_bytes: BOOT_BUDGET_BYTES, used_bytes: used, scratch, entries };
  }

  async op_turn(b) {
    const token = `spk_${crypto.randomUUID()}`;
    const r = this.storage.transactionSync(() => {
      const s = this.row(`SELECT ns, turn_seq FROM sessions WHERE session_id = ?`, b.session_id);
      if (s && s.ns !== b.ns) throw this.fail("FC_PRESENCE_RING_NAMESPACE_VIOLATION", `session ${b.session_id} belongs to another namespace`);
      const seq = (s?.turn_seq ?? 0) + 1;
      this.sql.exec(
        `INSERT INTO sessions (session_id, inhabitant_id, ns, surface, turn_seq, speech_token, speech_state, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 'SPEAKING', ?) ON CONFLICT(session_id) DO UPDATE SET inhabitant_id = excluded.inhabitant_id, surface = excluded.surface, turn_seq = excluded.turn_seq, speech_token = excluded.speech_token, speech_state = 'SPEAKING', updated_at_ms = excluded.updated_at_ms`,
        b.session_id, b.inhabitant_id, b.ns, b.surface, seq, token, b.at,
      );
      if (b.authority === "FOUNDER_SIGNED") {
        for (const [bucket, item] of [["SESSION_OVERRIDE", b.session_override], ["OPEN_LOOP", b.open_loop]]) {
          if (item) this.sql.exec(`INSERT INTO scratch (ns, session_id, bucket, item_key, value_json, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(ns, session_id, bucket, item_key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`, b.ns, b.session_id, bucket, item.key, JSON.stringify(item.value), b.at);
        }
      }
      this.bump("presence.voice_turns_total");
      return { turn_seq: seq };
    });
    const ev = await this.op_event({ ...b, content: b.utterance });
    return { ...r, speech_token: token, event_id: ev.event_id, authority: ev.authority, can_authorize_execution: ev.can_authorize_execution };
  }

  op_session_get(b) {
    return this.row(`SELECT session_id, ns, turn_seq, speech_token, speech_state FROM sessions WHERE session_id = ? AND ns = ?`, b.session_id, b.ns);
  }

  op_barge_in(b) {
    return this.storage.transactionSync(() => {
      const s = this.row(`SELECT turn_seq FROM sessions WHERE session_id = ? AND ns = ?`, b.session_id, b.ns);
      if (!s) throw this.fail("FC_VOICE_STALE_TURN_FENCED", `no session ${b.session_id} in ${b.ns}`);
      this.sql.exec(`UPDATE sessions SET turn_seq = ?, speech_token = NULL, speech_state = 'ABORTED_BARGE_IN', updated_at_ms = ? WHERE session_id = ?`, s.turn_seq + 1, b.at, b.session_id);
      this.bump("presence.barge_in_fences_total");
      return { fenced_turn_seq: s.turn_seq + 1, speech_state: "ABORTED_BARGE_IN" };
    });
  }

  // P6.
  op_speech_fence(b) {
    const s = this.row(`SELECT turn_seq, speech_token, speech_state FROM sessions WHERE session_id = ? AND ns = ?`, b.session_id, b.ns);
    if (!s || s.speech_state !== "SPEAKING" || s.speech_token !== b.speech_token) {
      this.bump("presence.stale_chunks_fenced_total");
      throw this.fail("FC_VOICE_STALE_TURN_FENCED", "superseded or barged-in speech token refused before audio egress");
    }
    return { accepted: true, turn_seq: s.turn_seq };
  }

  op_stats() {
    const c = Object.fromEntries(this.rows(`SELECT k, v FROM counters`).map((r) => [r.k, r.v]));
    let fts5 = false;
    try {
      this.rows(`SELECT COUNT(*) AS n FROM wiki_fts WHERE wiki_fts MATCH '"presence"'`);
      fts5 = true;
    } catch {
      fts5 = false;
    }
    return {
      schema: PRESENCE_SCHEMA,
      fts5,
      inhabitants: INHABITANTS.map((i) => ({ id: i.id, ring: i.ring, ns: i.ns })),
      events: this.row(`SELECT COUNT(*) AS n FROM events`).n,
      wiki_active: this.row(`SELECT COUNT(*) AS n FROM wiki WHERE status = 'ACTIVE'`).n,
      sessions: this.row(`SELECT COUNT(*) AS n FROM sessions`).n,
      counters: c,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Gateway tools. ctx: { principal, env, journal }.

async function presence(env, op, body) {
  if (!env.PRESENCE) throw new Error("PRESENCE binding not provisioned");
  const stub = env.PRESENCE.get(env.PRESENCE.idFromName("presence"));
  const r = await (await stub.fetch(new Request("https://presence/op", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op, ...body }) }))).json();
  if (!r.ok) throw r.failure_class ? new PresenceInputError(r.error) : new Error(r.error);
  return r.result;
}

export async function presenceStats(env) {
  if (!env.PRESENCE) return "BLIND";
  try {
    return await presence(env, "stats", {});
  } catch (e) {
    return { error: String(e.message).slice(0, 200) };
  }
}

const now = (ctx) => (ctx.env?.__now ? ctx.env.__now() : Date.now());
const SURFACES = new Set(["VOICE", "WEB_PWA", "PHONE", "TELEGRAM", "WHATSAPP"]);
const MODALITIES = new Set(["VOICE", "TEXT"]);

async function authorityFor(a, ctx) {
  // P2: VERIFIED_RECEIPT is the gateway's own sentence about its own VERIFIED receipt.
  if (a.receipt_id !== undefined) {
    const r = await ctx.journal("GET", `/receipt?id=${encodeURIComponent(ident(a, "receipt_id"))}`);
    const rc = r?.receipt;
    if (!rc || rc.status !== "VERIFIED") throw new PresenceInputError(`receipt ${a.receipt_id} is not a VERIFIED gateway receipt`);
    return { authority: "VERIFIED_RECEIPT", content: `${rc.tool} on ${rc.resource_target}: ${String(rc.readback?.summary ?? "").slice(0, 400)}`, receipt_id: rc.receipt_id };
  }
  return { authority: authorityOf(ctx.principal, { external: a.external === true }), content: text(a, "content"), receipt_id: null };
}

const target = () => "presence";
const inhab = { type: "string", enum: INHABITANTS.map((i) => i.id) };

export const PRESENCE_TOOLS = Object.freeze([
  {
    name: "memory.event.append",
    tier: 1,
    description: "Append an L0 event to the inhabitant's memory. Authority is derived from who you are: founder session = FOUNDER_SIGNED, an agent = MODEL_INFERENCE, external=true = UNTRUSTED_EXTERNAL; pass receipt_id (a VERIFIED gateway receipt) instead of content for VERIFIED_RECEIPT.",
    inputSchema: { type: "object", required: ["inhabitant_id", "session_id", "idempotency_key"], properties: { inhabitant_id: inhab, session_id: { type: "string" }, content: { type: "string" }, receipt_id: { type: "string" }, external: { type: "boolean" }, idempotency_key: { type: "string" } }, additionalProperties: false },
    target,
    async execute(a, ctx) {
      const i = inhabitantFor(ctx.principal, a.inhabitant_id);
      const au = await authorityFor(a, ctx);
      const out = await presence(ctx.env, "event", { ns: i.ns, session_id: ident(a, "session_id"), inhabitant_id: i.id, principal: ctx.principal, authority: au.authority, modality: au.receipt_id ? "TOOL_RECEIPT" : a.external === true ? "EXTERNAL_OBS" : "TEXT", content: au.content, receipt_id: au.receipt_id, at: now(ctx) });
      return { output: out };
    },
    async readback(a, out, ctx) {
      const r = await presence(ctx.env, "event_get", { event_id: out.event_id, ns: out.ns });
      const ok = !!r && r.content_sha256 === out.content_sha256 && r.authority === out.authority;
      return { verified: ok, state: r, summary: `event ${out.event_id} ${ok ? "read back" : "missing or differs"} as ${r?.authority ?? "?"}` };
    },
  },
  {
    name: "memory.consolidate",
    tier: 1,
    description: "Promote a fact into the inhabitant's canonical memory. Every source event must be FOUNDER_SIGNED or VERIFIED_RECEIPT in the same namespace; a changed fact supersedes the old one in one transaction; an identical one is skipped.",
    inputSchema: { type: "object", required: ["inhabitant_id", "topic_key", "title", "summary", "keywords", "source_event_ids", "idempotency_key"], properties: { inhabitant_id: inhab, topic_key: { type: "string" }, title: { type: "string" }, summary: { type: "string" }, keywords: { type: "array", items: { type: "string" } }, source_event_ids: { type: "array", items: { type: "string" } }, omission_cost: { type: "number" }, decay_rate: { type: "number" }, idempotency_key: { type: "string" } }, additionalProperties: false },
    target,
    async execute(a, ctx) {
      const i = inhabitantFor(ctx.principal, a.inhabitant_id);
      if (!Array.isArray(a.keywords) || a.keywords.some((k) => typeof k !== "string" || k.length > 64) || a.keywords.length > 32) throw new PresenceInputError("keywords must be at most 32 strings of at most 64 characters");
      const oc = Number(a.omission_cost ?? 1);
      const dr = Number(a.decay_rate ?? 0.02);
      if (!(oc > 0 && oc <= 100) || !(dr >= 0 && dr <= 1)) throw new PresenceInputError("omission_cost in (0,100], decay_rate in [0,1]");
      const out = await presence(ctx.env, "consolidate", { ns: i.ns, topic_key: ident(a, "topic_key"), title: text(a, "title", 200), summary: text(a, "summary", 2000), keywords: a.keywords, source_event_ids: a.source_event_ids, omission_cost: oc, decay_rate: dr, at: now(ctx) });
      return { output: { ...out, ns: i.ns } };
    },
    async readback(_a, out, ctx) {
      const r = await presence(ctx.env, "wiki_get", { wiki_id: out.wiki_id, ns: out.ns });
      const ok = !!r && r.status === "ACTIVE" && r.content_sha256 === out.content_sha256 && r.indexed === 1;
      return { verified: ok, state: r, summary: `wiki ${out.wiki_id} ${ok ? "active and indexed" : "not active or not indexed"}` };
    },
  },
  {
    name: "memory.recall",
    tier: 0,
    journal: false,
    description: "Recall for an inhabitant: active session overrides first, then canonical facts by full-text rank, each with its verbatim source events.",
    inputSchema: { type: "object", required: ["inhabitant_id", "query"], properties: { inhabitant_id: inhab, session_id: { type: "string" }, query: { type: "string" }, limit: { type: "integer" } }, additionalProperties: false },
    target,
    async execute(a, ctx) {
      const i = inhabitantFor(ctx.principal, a.inhabitant_id);
      return { output: await presence(ctx.env, "recall", { ns: i.ns, session_id: a.session_id === undefined ? null : ident(a, "session_id"), query: text(a, "query", 1000), limit: a.limit }) };
    },
  },
  {
    name: "presence.boot",
    tier: 0,
    journal: false,
    description: "The inhabitant's boot context: open session items, then canonical facts ranked by omission cost, use and age, within 16 KiB.",
    inputSchema: { type: "object", required: ["inhabitant_id"], properties: { inhabitant_id: inhab, session_id: { type: "string" } }, additionalProperties: false },
    target,
    async execute(a, ctx) {
      const i = inhabitantFor(ctx.principal, a.inhabitant_id);
      return { output: { inhabitant_id: i.id, ring: i.ring, voice: i.voice, ...(await presence(ctx.env, "boot", { ns: i.ns, session_id: a.session_id === undefined ? null : ident(a, "session_id"), at: now(ctx) })) } };
    },
  },
  {
    name: "memory.event.withdraw",
    tier: 1,
    description: "Withdraw an event that turned out false. Every active fact that cites it becomes SUSPECT and leaves recall and boot in the same transaction; it can no longer ground a new fact. The founder may withdraw any event; an agent only its own.",
    inputSchema: { type: "object", required: ["inhabitant_id", "event_id", "reason", "idempotency_key"], properties: { inhabitant_id: inhab, event_id: { type: "string" }, reason: { type: "string" }, idempotency_key: { type: "string" } }, additionalProperties: false },
    target,
    async execute(a, ctx) {
      const i = inhabitantFor(ctx.principal, a.inhabitant_id);
      return { output: await presence(ctx.env, "withdraw", { ns: i.ns, event_id: ident(a, "event_id"), reason: text(a, "reason", 500), principal: ctx.principal, at: now(ctx) }) };
    },
    async readback(_a, out, ctx) {
      const r = await presence(ctx.env, "withdraw_get", { event_id: out.event_id, ns: out.ns });
      const ok = r.withdrawn && r.still_live.length === 0;
      return { verified: ok, state: r, summary: `event ${out.event_id} ${r.withdrawn ? "withdrawn" : "NOT withdrawn"}; ${r.still_live.length} dependent fact(s) still live` };
    },
  },
  {
    name: "voice.turn",
    tier: 1,
    description: "One conversational turn on any surface: records the utterance with derived authority, issues the speech token the reply's audio must carry, and recalls up to three grounded items. Overrides and open loops are kept only from the founder's own session.",
    inputSchema: { type: "object", required: ["inhabitant_id", "session_id", "surface", "utterance", "idempotency_key"], properties: { inhabitant_id: inhab, session_id: { type: "string" }, surface: { type: "string", enum: [...SURFACES] }, modality: { type: "string", enum: [...MODALITIES] }, utterance: { type: "string" }, session_override: { type: "object" }, open_loop: { type: "object" }, idempotency_key: { type: "string" } }, additionalProperties: false },
    target,
    async execute(a, ctx) {
      const i = inhabitantFor(ctx.principal, a.inhabitant_id);
      if (!SURFACES.has(a.surface)) throw new PresenceInputError(`surface must be one of ${[...SURFACES].join(", ")}`);
      const item = (o, f) => {
        if (o === undefined) return null;
        if (!o || typeof o !== "object") throw new PresenceInputError(`${f} must be {key, value}`);
        return { key: ident(o, "key"), value: o.value ?? null };
      };
      const session_id = ident(a, "session_id");
      const utterance = text(a, "utterance", 4000);
      const at = now(ctx);
      const t = await presence(ctx.env, "turn", { ns: i.ns, session_id, inhabitant_id: i.id, surface: a.surface, principal: ctx.principal, authority: authorityOf(ctx.principal), modality: MODALITIES.has(a.modality) ? a.modality : "VOICE", utterance, session_override: item(a.session_override, "session_override"), open_loop: item(a.open_loop, "open_loop"), at });
      const recalled = await presence(ctx.env, "recall", { ns: i.ns, session_id, query: utterance, limit: 3 });
      return { output: { inhabitant_id: i.id, ns: i.ns, session_id, voice: i.voice, ...t, recalled: recalled.items } };
    },
    async readback(_a, out, ctx) {
      const s = await presence(ctx.env, "session_get", { session_id: out.session_id, ns: out.ns });
      const ok = !!s && s.speech_token === out.speech_token && s.turn_seq === out.turn_seq && s.speech_state === "SPEAKING";
      return { verified: ok, state: { turn_seq: s?.turn_seq, speech_state: s?.speech_state }, summary: `session ${out.session_id} turn ${out.turn_seq} ${ok ? "is the live speaker" : "was superseded"}` };
    },
  },
  {
    name: "voice.barge_in",
    tier: 1,
    description: "The listener spoke: fence the current reply so none of its remaining audio is sent.",
    inputSchema: { type: "object", required: ["inhabitant_id", "session_id", "idempotency_key"], properties: { inhabitant_id: inhab, session_id: { type: "string" }, idempotency_key: { type: "string" } }, additionalProperties: false },
    target,
    async execute(a, ctx) {
      const i = inhabitantFor(ctx.principal, a.inhabitant_id);
      if (!i.voice.bargeIn) throw new PresenceInputError(`${i.id} does not take barge-in`);
      const session_id = ident(a, "session_id");
      return { output: { ns: i.ns, session_id, ...(await presence(ctx.env, "barge_in", { ns: i.ns, session_id, at: now(ctx) })) } };
    },
    async readback(_a, out, ctx) {
      const s = await presence(ctx.env, "session_get", { session_id: out.session_id, ns: out.ns });
      const ok = !!s && s.speech_state === "ABORTED_BARGE_IN" && s.speech_token === null;
      return { verified: ok, state: { speech_state: s?.speech_state }, summary: `session ${out.session_id} ${ok ? "fenced" : "still speaking"}` };
    },
  },
  {
    name: "voice.speech_fence",
    tier: 0,
    journal: false,
    description: "Before sending an audio chunk: is this speech token still the live speaker? Refused after a barge-in or a newer turn.",
    inputSchema: { type: "object", required: ["inhabitant_id", "session_id", "speech_token"], properties: { inhabitant_id: inhab, session_id: { type: "string" }, speech_token: { type: "string" } }, additionalProperties: false },
    target,
    async execute(a, ctx) {
      const i = inhabitantFor(ctx.principal, a.inhabitant_id);
      return { output: await presence(ctx.env, "speech_fence", { ns: i.ns, session_id: ident(a, "session_id"), speech_token: ident(a, "speech_token") }) };
    },
  },
]);
