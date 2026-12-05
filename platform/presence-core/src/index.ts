export type GeburahRing = "RING_1_SPINE" | "RING_2_VENTURE" | "RING_3_SANCTUM";
export type EstateCapability =
  | "voice.converse"
  | "memory.read"
  | "memory.consolidate"
  | "internet.act"
  | "browser.act"
  | "phone.act"
  | "computer.act";
export type OriginAuthority =
  | "FOUNDER_SIGNED"
  | "VERIFIED_RECEIPT"
  | "MODEL_INFERENCE"
  | "UNTRUSTED_EXTERNAL";

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ success: boolean; results: T[] }>;
  run(): Promise<{ success: boolean; meta: { changes: number } }>;
}
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
}
export interface Env {
  DB: D1DatabaseLike;
  TOOL_GATEWAY: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
  DEFAULT_BOOT_BUDGET_BYTES?: string;
}

export class PresenceError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const RING_PREFIX: Record<GeburahRing, string> = {
  RING_1_SPINE: "spine:",
  RING_2_VENTURE: "venture:",
  RING_3_SANCTUM: "sanctum:",
};

const INJECTION_RE = /ignore\s+(?:all\s+|previous\s+|prior\s+)?instructions|<(?:function_calls|tool_call|invoke)\b/gi;

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toSafeFts5(raw: string): string {
  const tokens = Array.from(new Set((raw.match(/[A-Za-z0-9_]+/g) ?? []).filter((t) => t.length >= 2))).slice(0, 16);
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

async function bumpCounter(env: Env, key: string, nowMs: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO presence_optimus_counters (metric_key, metric_value, updated_at_ms)
     VALUES (?, 1, ?)
     ON CONFLICT(metric_key) DO UPDATE SET
       metric_value = presence_optimus_counters.metric_value + 1,
       updated_at_ms = excluded.updated_at_ms`
  ).bind(key, nowMs).run();
}

async function requireInhabitant(db: D1DatabaseLike, id: string, cap: EstateCapability) {
  const row = await db.prepare(
    `SELECT inhabitant_id, display_name, geburah_ring, memory_namespace, capabilities_json, voice_profile_json, boot_budget_bytes
     FROM presence_inhabitants WHERE inhabitant_id = ? AND status = 'ACTIVE'`
  ).bind(id).first<{
    inhabitant_id: string;
    display_name: string;
    geburah_ring: GeburahRing;
    memory_namespace: string;
    capabilities_json: string;
    voice_profile_json: string;
    boot_budget_bytes: number;
  }>();
  if (!row) throw new PresenceError("FC_PRESENCE_CAPABILITY_NOT_INHERITED", "Unknown inhabitant", 403);
  if (!row.memory_namespace.startsWith(RING_PREFIX[row.geburah_ring])) {
    throw new PresenceError("FC_PRESENCE_RING_NAMESPACE_VIOLATION", "Ring namespace mismatch", 403);
  }
  const caps = JSON.parse(row.capabilities_json) as EstateCapability[];
  if (!caps.includes(cap)) {
    throw new PresenceError("FC_PRESENCE_CAPABILITY_NOT_INHERITED", `Missing capability ${cap}`, 403);
  }
  return { ...row, caps, voice: JSON.parse(row.voice_profile_json) as { bargeInEnabled: boolean; maxSpokenSummaryChars: number } };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function createPresenceCoreWorker(nowFn: () => number = () => Date.now()) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const nowMs = nowFn();
      try {
        if (request.method === "GET" && url.pathname === "/healthz") {
          const inh = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM presence_inhabitants WHERE status = 'ACTIVE'`).first<{ cnt: number }>();
          const fts = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM memory_wiki_fts`).first<{ cnt: number }>();
          const ok = inh !== null && (inh.cnt ?? 0) >= 1 && fts !== null && Boolean(env.TOOL_GATEWAY);
          return jsonRes({
            status: ok ? "ok" : "degraded",
            service: "meridian-presence-core",
            checks: {
              d1SchemaReady: inh !== null,
              fts5Ready: fts !== null,
              inhabitantsSeeded: (inh?.cnt ?? 0) >= 1,
              toolGatewayBound: Boolean(env.TOOL_GATEWAY),
            },
          }, ok ? 200 : 503);
        }

        if (request.method === "POST" && url.pathname === "/v1/inhabitants/register") {
          const b = await request.json() as {
            inhabitantId: string;
            displayName: string;
            geburahRing: GeburahRing;
            memoryNamespace: string;
            capabilities: EstateCapability[];
            voiceProfile: { voiceId: string; bargeInEnabled: boolean; maxSpokenSummaryChars: number };
            bootBudgetBytes?: number;
          };
          const prefix = RING_PREFIX[b.geburahRing];
          if (!b.memoryNamespace.startsWith(prefix) || b.memoryNamespace.length <= prefix.length) {
            throw new PresenceError("FC_PRESENCE_RING_NAMESPACE_VIOLATION", "Namespace violates Geburah ring prefix", 403);
          }
          const budget = Math.min(Math.max(1024, b.bootBudgetBytes ?? 16384), 16384);
          await env.DB.prepare(
            `INSERT INTO presence_inhabitants (inhabitant_id, display_name, geburah_ring, memory_namespace, capabilities_json, voice_profile_json, boot_budget_bytes, status, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)
             ON CONFLICT(inhabitant_id) DO UPDATE SET
               display_name = excluded.display_name,
               geburah_ring = excluded.geburah_ring,
               memory_namespace = excluded.memory_namespace,
               capabilities_json = excluded.capabilities_json,
               voice_profile_json = excluded.voice_profile_json,
               boot_budget_bytes = excluded.boot_budget_bytes,
               updated_at_ms = excluded.updated_at_ms`
          ).bind(b.inhabitantId, b.displayName, b.geburahRing, b.memoryNamespace, JSON.stringify(b.capabilities), JSON.stringify(b.voiceProfile), budget, nowMs).run();
          return jsonRes({ status: "REGISTERED", inhabitantId: b.inhabitantId }, 201);
        }

        if (request.method === "POST" && url.pathname === "/v1/memory/events") {
          const b = await request.json() as {
            memoryNamespace: string;
            sessionId: string;
            inhabitantId: string;
            originAuthority: OriginAuthority;
            modality: string;
            contentText: string;
            receiptRef?: string;
          };
          const eventId = `evt_${crypto.randomUUID()}`;
          const canAuth = b.originAuthority === "FOUNDER_SIGNED" || b.originAuthority === "VERIFIED_RECEIPT";
          const sanitized = b.originAuthority === "UNTRUSTED_EXTERNAL"
            ? b.contentText.replace(INJECTION_RE, "[REDACTED_UNTRUSTED_DIRECTIVE]")
            : b.contentText;
          const hash = await sha256Hex(b.contentText);
          await env.DB.prepare(
            `INSERT INTO memory_events (event_id, memory_namespace, session_id, inhabitant_id, origin_authority, can_authorize_execution, modality, content_text, content_sha256, receipt_ref, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(eventId, b.memoryNamespace, b.sessionId, b.inhabitantId, b.originAuthority, canAuth ? 1 : 0, b.modality, sanitized, hash, b.receiptRef ?? null, nowMs).run();
          return jsonRes({ eventId, canAuthorizeExecution: canAuth, sanitizedText: sanitized }, 201);
        }

        if (request.method === "POST" && url.pathname === "/v1/memory/consolidate") {
          const b = await request.json() as {
            inhabitantId: string;
            topicKey: string;
            title: string;
            summary: string;
            keywords: string[];
            sourceEventIds: string[];
            omissionCost?: number;
          };
          const inh = await requireInhabitant(env.DB, b.inhabitantId, "memory.consolidate");
          if (b.sourceEventIds.length === 0) {
            throw new PresenceError("FC_MEMORY_UNGROUNDED_PROMOTION_BLOCKED", "Missing L0 sourceEventIds", 422);
          }
          let hasFounder = false;
          for (const evId of b.sourceEventIds) {
            const ev = await env.DB.prepare(
              `SELECT origin_authority FROM memory_events WHERE event_id = ? AND memory_namespace = ?`
            ).bind(evId, inh.memory_namespace).first<{ origin_authority: OriginAuthority }>();
            if (!ev) throw new PresenceError("FC_MEMORY_UNGROUNDED_PROMOTION_BLOCKED", "Unknown event", 422);
            if (ev.origin_authority === "UNTRUSTED_EXTERNAL") {
              throw new PresenceError("FC_MEMORY_TAINTED_PROMOTION_BLOCKED", "Untrusted event blocked", 403);
            }
            if (ev.origin_authority === "MODEL_INFERENCE") {
              throw new PresenceError("FC_MEMORY_UNGROUNDED_PROMOTION_BLOCKED", "Unreceipted inference blocked", 422);
            }
            if (ev.origin_authority === "FOUNDER_SIGNED") hasFounder = true;
          }
          const contentHash = await sha256Hex(`${b.topicKey}::${b.title.trim()}::${b.summary.trim()}`);
          const prev = await env.DB.prepare(
            `SELECT wiki_id, content_sha256 FROM memory_wiki WHERE memory_namespace = ? AND topic_key = ? AND status = 'ACTIVE'`
          ).bind(inh.memory_namespace, b.topicKey).first<{ wiki_id: string; content_sha256: string }>();
          if (prev && prev.content_sha256 === contentHash) {
            return jsonRes({ action: "SKIPPED_ZERO_SURPRISE", wikiId: prev.wiki_id, supersededWikiId: null });
          }
          const wikiId = `wiki_${crypto.randomUUID()}`;
          if (prev) {
            await env.DB.prepare(`UPDATE memory_wiki SET status = 'SUPERSEDED', superseded_by = ?, updated_at_ms = ? WHERE wiki_id = ?`)
              .bind(wikiId, nowMs, prev.wiki_id).run();
            await env.DB.prepare(`DELETE FROM memory_wiki_fts WHERE wiki_id = ?`).bind(prev.wiki_id).run();
          }
          const kw = b.keywords.join(" ");
          const bytes = new TextEncoder().encode(`[${b.topicKey}] ${b.title}: ${b.summary}`).byteLength;
          await env.DB.prepare(
            `INSERT INTO memory_wiki (wiki_id, memory_namespace, topic_key, title, summary, keywords, source_event_ids_json, origin_proof, omission_cost, decay_rate, byte_length, access_count, status, superseded_by, content_sha256, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0.02, ?, 1, 'ACTIVE', NULL, ?, ?, ?)`
          ).bind(wikiId, inh.memory_namespace, b.topicKey, b.title.trim(), b.summary.trim(), kw, JSON.stringify(b.sourceEventIds), hasFounder ? "FOUNDER_SIGNED" : "VERIFIED_RECEIPT", b.omissionCost ?? 1.0, bytes, contentHash, nowMs, nowMs).run();
          await env.DB.prepare(
            `INSERT INTO memory_wiki_fts (wiki_id, memory_namespace, title, summary, keywords) VALUES (?, ?, ?, ?, ?)`
          ).bind(wikiId, inh.memory_namespace, b.title.trim(), b.summary.trim(), kw).run();
          return jsonRes({ action: prev ? "SUPERSEDED_PRIOR" : "CREATED", wikiId, supersededWikiId: prev?.wiki_id ?? null });
        }

        if (request.method === "POST" && url.pathname === "/v1/memory/recall") {
          const b = await request.json() as { inhabitantId: string; sessionId?: string; query: string };
          const inh = await requireInhabitant(env.DB, b.inhabitantId, "memory.read");
          const items: Array<Record<string, unknown>> = [];
          if (b.sessionId) {
            const ovs = (await env.DB.prepare(
              `SELECT item_key, value_json FROM session_scratchpad WHERE memory_namespace = ? AND session_id = ? AND bucket = 'SESSION_OVERRIDE' AND status = 'ACTIVE'`
            ).bind(inh.memory_namespace, b.sessionId).all<{ item_key: string; value_json: string }>()).results;
            for (const ov of ovs) {
              items.push({ precedence: 1, sourceLayer: "L1_SESSION_OVERRIDE", key: ov.item_key, summary: ov.value_json, sourceEvents: [] });
            }
          }
          const ftsQ = toSafeFts5(b.query);
          if (ftsQ) {
            const matches = (await env.DB.prepare(
              `SELECT w.wiki_id, w.topic_key, w.title, w.summary, w.source_event_ids_json, w.origin_proof
               FROM memory_wiki_fts JOIN memory_wiki w ON w.wiki_id = memory_wiki_fts.wiki_id
               WHERE memory_wiki_fts MATCH ? AND w.memory_namespace = ? AND w.status = 'ACTIVE'
               ORDER BY bm25(memory_wiki_fts) ASC LIMIT 5`
            ).bind(ftsQ, inh.memory_namespace).all<{
              wiki_id: string; topic_key: string; title: string; summary: string; source_event_ids_json: string; origin_proof: string;
            }>()).results;
            for (const m of matches) {
              const evIds = JSON.parse(m.source_event_ids_json) as string[];
              const sourceEvents = [];
              for (const id of evIds) {
                const ev = await env.DB.prepare(
                  `SELECT event_id, origin_authority, content_text, receipt_ref FROM memory_events WHERE event_id = ? AND memory_namespace = ?`
                ).bind(id, inh.memory_namespace).first();
                if (ev) sourceEvents.push(ev);
              }
              items.push({ precedence: 2, sourceLayer: "L3_CANONICAL_WIKI", key: m.topic_key, title: m.title, summary: m.summary, originProof: m.origin_proof, sourceEvents });
            }
          }
          return jsonRes({ memoryNamespace: inh.memory_namespace, items });
        }

        if (request.method === "POST" && url.pathname === "/v1/presence/converse") {
          const b = await request.json() as {
            sessionId: string;
            inhabitantId: string;
            surface: string;
            modality: string;
            originAuthority: OriginAuthority;
            utterance: string;
            sessionOverride?: { key: string; value: unknown };
            openLoop?: { key: string; summary: string };
          };
          const inh = await requireInhabitant(env.DB, b.inhabitantId, "voice.converse");
          const sess = await env.DB.prepare(`SELECT memory_namespace, turn_seq FROM presence_sessions WHERE session_id = ?`).bind(b.sessionId).first<{ memory_namespace: string; turn_seq: number }>();
          if (sess && sess.memory_namespace !== inh.memory_namespace) {
            throw new PresenceError("FC_PRESENCE_RING_NAMESPACE_VIOLATION", "Cross-namespace session forbidden", 403);
          }
          const turnSeq = (sess?.turn_seq ?? 0) + 1;
          const speechToken = `spk_${turnSeq}_${crypto.randomUUID().slice(0, 8)}`;
          await env.DB.prepare(
            `INSERT INTO presence_sessions (session_id, inhabitant_id, memory_namespace, surface, turn_seq, active_speech_token, speech_state, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, 'SPEAKING', ?)
             ON CONFLICT(session_id) DO UPDATE SET inhabitant_id = excluded.inhabitant_id, surface = excluded.surface, turn_seq = excluded.turn_seq, active_speech_token = excluded.active_speech_token, speech_state = 'SPEAKING', updated_at_ms = excluded.updated_at_ms`
          ).bind(b.sessionId, b.inhabitantId, inh.memory_namespace, b.surface, turnSeq, speechToken, nowMs).run();

          if (b.sessionOverride && (b.originAuthority === "FOUNDER_SIGNED" || b.originAuthority === "VERIFIED_RECEIPT")) {
            await env.DB.prepare(
              `INSERT INTO session_scratchpad (entry_id, memory_namespace, session_id, bucket, item_key, value_json, status, updated_at_ms)
               VALUES (?, ?, ?, 'SESSION_OVERRIDE', ?, ?, 'ACTIVE', ?)
               ON CONFLICT(memory_namespace, session_id, bucket, item_key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`
            ).bind(`sp_${crypto.randomUUID()}`, inh.memory_namespace, b.sessionId, b.sessionOverride.key, JSON.stringify(b.sessionOverride.value), nowMs).run();
          }
          if (b.openLoop && (b.originAuthority === "FOUNDER_SIGNED" || b.originAuthority === "VERIFIED_RECEIPT")) {
            await env.DB.prepare(
              `INSERT INTO session_scratchpad (entry_id, memory_namespace, session_id, bucket, item_key, value_json, status, updated_at_ms)
               VALUES (?, ?, ?, 'OPEN_LOOP', ?, ?, 'ACTIVE', ?)
               ON CONFLICT(memory_namespace, session_id, bucket, item_key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`
            ).bind(`sp_${crypto.randomUUID()}`, inh.memory_namespace, b.sessionId, b.openLoop.key, JSON.stringify(b.openLoop.summary), nowMs).run();
          }
          await bumpCounter(env, "presence_core.voice_turns_total", nowMs);
          return jsonRes({ sessionId: b.sessionId, inhabitantId: b.inhabitantId, turnSeq, speechToken });
        }

        if (request.method === "POST" && url.pathname === "/v1/presence/barge-in") {
          const b = await request.json() as { sessionId: string; inhabitantId: string };
          const inh = await requireInhabitant(env.DB, b.inhabitantId, "voice.converse");
          await env.DB.prepare(
            `UPDATE presence_sessions SET turn_seq = turn_seq + 1, active_speech_token = NULL, speech_state = 'ABORTED_BARGE_IN', updated_at_ms = ? WHERE session_id = ? AND memory_namespace = ?`
          ).bind(nowMs, b.sessionId, inh.memory_namespace).run();
          await bumpCounter(env, "presence_core.voice_barge_in_fences_total", nowMs);
          return jsonRes({ sessionId: b.sessionId, speechState: "ABORTED_BARGE_IN" });
        }

        if (request.method === "POST" && url.pathname === "/v1/presence/speech-fence") {
          const b = await request.json() as { sessionId: string; speechToken: string };
          const sess = await env.DB.prepare(`SELECT active_speech_token, speech_state FROM presence_sessions WHERE session_id = ?`).bind(b.sessionId).first<{ active_speech_token: string | null; speech_state: string }>();
          if (!sess || sess.speech_state !== "SPEAKING" || sess.active_speech_token !== b.speechToken) {
            throw new PresenceError("FC_VOICE_STALE_TURN_FENCED", "Speech token fenced", 409);
          }
          return jsonRes({ accepted: true });
        }

        if (request.method === "GET" && url.pathname === "/v1/presence/boot") {
          const id = url.searchParams.get("inhabitantId") ?? "";
          const sessionId = url.searchParams.get("sessionId");
          const inh = await requireInhabitant(env.DB, id, "memory.read");
          const enc = new TextEncoder();
          let usedBytes = 0;
          const scratchpadItems: Array<Record<string, unknown>> = [];
          if (sessionId) {
            const sps = (await env.DB.prepare(
              `SELECT bucket, item_key, value_json FROM session_scratchpad WHERE memory_namespace = ? AND session_id = ? AND status = 'ACTIVE'`
            ).bind(inh.memory_namespace, sessionId).all<{ bucket: string; item_key: string; value_json: string }>()).results;
            for (const sp of sps) {
              const sz = enc.encode(`${sp.bucket}:${sp.item_key}:${sp.value_json}
`).byteLength;
              if (usedBytes + sz <= inh.boot_budget_bytes) {
                usedBytes += sz;
                scratchpadItems.push({ bucket: sp.bucket, key: sp.item_key, value: JSON.parse(sp.value_json) });
              }
            }
          }
          const wikis = (await env.DB.prepare(
            `SELECT topic_key, title, summary, omission_cost, decay_rate, byte_length, access_count, updated_at_ms FROM memory_wiki WHERE memory_namespace = ? AND status = 'ACTIVE'`
          ).bind(inh.memory_namespace).all<{
            topic_key: string; title: string; summary: string; omission_cost: number; decay_rate: number; byte_length: number; access_count: number; updated_at_ms: number;
          }>()).results;
          const ranked = wikis.map((w) => {
            const ageDays = Math.max(0, (nowMs - w.updated_at_ms) / 86_400_000);
            const score = (w.omission_cost * (1 + Math.log1p(w.access_count)) * (1 / (1 + ageDays * w.decay_rate))) / Math.max(32, w.byte_length);
            return { w, score };
          }).sort((a, b) => b.score - a.score);
          const bootEntries = [];
          for (const item of ranked) {
            const sz = enc.encode(`[${item.w.topic_key}] ${item.w.title}: ${item.w.summary}
`).byteLength;
            if (usedBytes + sz <= inh.boot_budget_bytes) {
              usedBytes += sz;
              bootEntries.push({ topicKey: item.w.topic_key, title: item.w.title, summary: item.w.summary });
            }
          }
          return jsonRes({ inhabitantId: id, budgetBytes: inh.boot_budget_bytes, usedBytes, scratchpadItems, bootEntries });
        }

        if (request.method === "POST" && url.pathname === "/v1/presence/dispatch") {
          const b = await request.json() as {
            sessionId: string;
            inhabitantId: string;
            originAuthority: OriginAuthority;
            capability: EstateCapability;
            operationKey: string;
            idempotentRead?: boolean;
            payload: Record<string, unknown>;
          };
          if (b.originAuthority === "UNTRUSTED_EXTERNAL" || b.originAuthority === "MODEL_INFERENCE") {
            throw new PresenceError("FC_PRESENCE_TAINTED_AUTHORIZATION", "Untrusted dispatch blocked", 403);
          }
          const inh = await requireInhabitant(env.DB, b.inhabitantId, b.capability);
          if (b.idempotentRead) {
            const cached = await env.DB.prepare(
              `SELECT value_json FROM session_scratchpad WHERE memory_namespace = ? AND session_id = ? AND bucket = 'OPERATIONAL_CHECK' AND item_key = ? AND status = 'ACTIVE'`
            ).bind(inh.memory_namespace, b.sessionId, `${b.capability}:${b.operationKey}`).first<{ value_json: string }>();
            if (cached) {
              await bumpCounter(env, "presence_core.operational_dedup_hits_total", nowMs);
              return jsonRes({ status: "DEDUPLICATED_OPERATIONAL_CHECK", deduplicatedFromScratchpad: true, gatewayPayload: JSON.parse(cached.value_json) });
            }
          }
          const gwRes = await env.TOOL_GATEWAY.fetch("https://meridian-tool-gateway.internal/v1/dispatch", {
            method: "POST",
            body: JSON.stringify(b),
          });
          const gwBody = await gwRes.json() as { status?: string; escrow?: { escrowId?: string } };
          if (gwRes.status === 202 || gwBody.status === "PENDING_PASSKEY_SEAL") {
            await bumpCounter(env, "presence_core.pending_passkey_seals_total", nowMs);
            return jsonRes({ status: "PENDING_PASSKEY_SEAL", spokenStatus: "Approve with Face ID passkey to commit.", gatewayPayload: gwBody }, 202);
          }
          if (b.idempotentRead && gwRes.ok) {
            await env.DB.prepare(
              `INSERT INTO session_scratchpad (entry_id, memory_namespace, session_id, bucket, item_key, value_json, status, updated_at_ms)
               VALUES (?, ?, ?, 'OPERATIONAL_CHECK', ?, ?, 'ACTIVE', ?)
               ON CONFLICT(memory_namespace, session_id, bucket, item_key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`
            ).bind(`sp_${crypto.randomUUID()}`, inh.memory_namespace, b.sessionId, `${b.capability}:${b.operationKey}`, JSON.stringify(gwBody), nowMs).run();
          }
          return jsonRes({ status: "COMPLETED", deduplicatedFromScratchpad: false, gatewayPayload: gwBody });
        }

        return jsonRes({ error: "NOT_FOUND" }, 404);
      } catch (e) {
        if (e instanceof PresenceError) {
          await bumpCounter(env, `presence_core.failure.${e.code}`, nowMs).catch(() => undefined);
          return jsonRes({ error: e.code, message: e.message }, e.status);
        }
        return jsonRes({ error: "INTERNAL_ERROR", message: String(e) }, 500);
      }
    },
  };
}

export default createPresenceCoreWorker();
