// The founder's replies and 1-tap Telegram approvals: model- and harness-agnostic
// session continuation directly through the Cloudflare Edge (idp#8914, #8068).
//
// Handles BOTH:
//   1. Text replies (`update.message`) replying to an agent message (`ref: <key>`, `session: <id>`, or `dec-<hex>`).
//   2. 1-tap inline keyboard button taps (`update.callback_query`) — immediately answers
//      Telegram's callback query, records durable `founder.reply` + `founder.approval` events on
//      the live-state spine, and steers + resumes the live cloud `AgentSessionDO`
//      (`/sessions/:id/steer` + `/sessions/:id/resume`) over the already-wired live-state spine.
//
// Security (fail closed):
//   - Requires valid `x-telegram-bot-api-secret-token` derived via HMAC from `NOTIFY_BOT_TOKEN`.
//   - Only `NOTIFY_CHAT_ID` may approve or steer any session; unset chat ID refuses all updates.
//   - Idempotent on `update_id` / `decision_id`.

import { telegramMethodUrl } from "./telegram.js";

export const NOTIFY_PATH = "/webhook/notify";
// Where laptop/local clients read replies back. Its bearer is derived from the same bot token.
export const REPLIES_PATH = "/replies";
export const REPLY_KIND = "founder.reply";
export const APPROVAL_KIND = "founder.approval";
// Kept live for thirty days before the fold calls it stale: an answer, not a heartbeat.
export const REPLY_INTERVAL_S = 30 * 24 * 3600;
// estate-notify-done ends every message with `ref: <key>`.
export const REF_RE = /(?:^|\n)ref: ([A-Za-z0-9][A-Za-z0-9._:/-]{2,119})\s*(?:\n|$)/;
export const SESSION_RE = /(?:^|\n)session: ([A-Za-z0-9][A-Za-z0-9._:-]{2,119})\s*(?:\n|$)/;
export const DECISION_RE = /(?:^|\n)(dec-[0-9a-f]{6,32})(?:\s|\n|$)/;
export const DEFAULT_LIVE_STATE = "https://live.meridianlabs.cloud";
const SECRET_LABEL = "estate-notify-reply:webhook:v1";
const READ_LABEL = "estate-notify-reply:read:v1";

function trimTrailingSlashes(raw) {
  let out = String(raw || "");
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/** The webhook secret for a bot token: hex HMAC-SHA256, inside Telegram's [A-Za-z0-9_-]{1,256}. */
export async function webhookSecret(botToken) {
  return hmacHex(botToken, SECRET_LABEL);
}

/** The read bearer for /replies: the same derivation, another label. */
export async function readBearer(botToken) {
  return hmacHex(botToken, READ_LABEL);
}

async function hmacHex(keyText, label) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(keyText), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(label));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function extractSessionId(parentText, ref) {
  if (typeof parentText === "string") {
    const sm = SESSION_RE.exec(parentText);
    if (sm) return sm[1];
  }
  if (typeof ref === "string") {
    if (ref.startsWith("session:")) return ref.slice("session:".length);
    if (ref.startsWith("sess-")) return ref;
  }
  return null;
}

/** Parse structured 1-tap callback_data (`dec:<id>:<opt>` or `<opt>:<ref>` or `<opt>`). */
export function parseCallbackData(raw) {
  const data = String(raw || "").trim();
  if (!data || data.length > 64) return null;
  const parts = data.split(":");
  if (parts.length >= 3 && parts[0] === "dec") {
    return {
      decision_id: parts[1],
      option: parts.slice(2).join(":"),
      ref_from_data: parts[1],
    };
  }
  if (parts.length >= 2) {
    return {
      decision_id: parts[1],
      option: parts[0],
      ref_from_data: parts.slice(1).join(":"),
    };
  }
  return {
    decision_id: null,
    option: data,
    ref_from_data: null,
  };
}

/** The founder's text message inside an update, or null when there is no text to keep. */
export function founderMessage(update) {
  const msg = update?.message;
  if (!msg || typeof msg.text !== "string" || !msg.text.trim()) return null;
  const parent = msg.reply_to_message;
  const fromAgent = parent?.from?.is_bot === true && typeof parent.text === "string";
  const m = fromAgent ? REF_RE.exec(parent.text) : null;
  const dm = fromAgent ? DECISION_RE.exec(parent.text) : null;
  const ref = (m ? m[1] : null) || (dm ? dm[1] : null);
  const session_id = fromAgent ? extractSessionId(parent.text, ref) : null;
  return {
    kind: "message",
    ref,
    session_id,
    decision_id: dm ? dm[1] : null,
    option: null,
    callback_query_id: null,
    callback_data: null,
    text: msg.text,
    chat_id: msg.chat?.id ?? null,
    message_id: msg.message_id ?? null,
    reply_to_message_id: parent?.message_id ?? null,
    update_id: update.update_id ?? null,
    sent_at: typeof msg.date === "number" ? msg.date : null,
  };
}

/** The founder's 1-tap Telegram inline button tap (`callback_query`), or null if absent/invalid. */
export function founderCallback(update) {
  const cq = update?.callback_query;
  if (!cq || !cq.id || typeof cq.data !== "string") return null;
  const parsed = parseCallbackData(cq.data);
  if (!parsed) return null;
  const parentText = typeof cq.message?.text === "string" ? cq.message.text : "";
  const refMatch = parentText ? REF_RE.exec(parentText) : null;
  const decMatch = parentText ? DECISION_RE.exec(parentText) : null;
  const ref = (refMatch ? refMatch[1] : null) || parsed.ref_from_data || (decMatch ? decMatch[1] : null) || null;
  const session_id = extractSessionId(parentText, ref);
  const fromId = cq.from?.id ?? null;
  const msgChatId = cq.message?.chat?.id ?? null;
  // Fail closed if actor and chat disagree (e.g. forged button tap inside a shared group).
  const chat_id =
    fromId !== null && msgChatId !== null && String(fromId) !== String(msgChatId)
      ? null
      : (fromId ?? msgChatId);
  return {
    kind: "callback",
    ref,
    session_id,
    decision_id: parsed.decision_id || (decMatch ? decMatch[1] : null) || ref,
    option: parsed.option,
    callback_query_id: String(cq.id),
    callback_data: cq.data.trim(),
    text: `FOUNDER_DECISION option=${parsed.option}${parsed.decision_id ? ` decision_id=${parsed.decision_id}` : ""}`,
    chat_id,
    message_id: cq.message?.message_id ?? null,
    reply_to_message_id: cq.message?.message_id ?? null,
    update_id: update.update_id ?? null,
    sent_at: typeof cq.message?.date === "number" ? cq.message.date : Math.floor(Date.now() / 1000),
  };
}

/** Store one founder reply (and durable approval record for 1-tap callbacks) at the live-state spine. */
export async function storeReply(env, reply, fetchImpl = fetch, now = Date.now()) {
  const token = env.LIVE_STATE_INGEST_TOKEN;
  if (!token || reply.update_id === null) return false;
  const base = trimTrailingSlashes(env.LIVE_STATE_URL || DEFAULT_LIVE_STATE);
  const events = [
    {
      source: "lifeboat",
      kind: REPLY_KIND,
      subject: String(reply.update_id),
      status: "DIRECT",
      value: reply,
      interval_s: REPLY_INTERVAL_S,
      ts: now,
    },
  ];
  if (reply.kind === "callback") {
    events.push({
      source: "lifeboat",
      kind: APPROVAL_KIND,
      subject: String(reply.decision_id || reply.update_id),
      status: "DIRECT",
      value: {
        decision_id: reply.decision_id,
        option: reply.option,
        ref: reply.ref,
        session_id: reply.session_id,
        callback_data: reply.callback_data,
        update_id: reply.update_id,
        source: "telegram-one-tap",
      },
      interval_s: REPLY_INTERVAL_S,
      ts: now,
    });
  }
  try {
    const res = await fetchImpl(`${base}/append`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(events.length === 1 ? events[0] : events),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Model- and harness-agnostic continuation:
 * Steers (`POST /sessions/:id/steer` with `{ message, actor }`) and resumes
 * (`POST /sessions/:id/resume`) any live cloud AgentSessionDO directly from the edge,
 * using the existing `LIVE_STATE_INGEST_TOKEN` (zero new secrets).
 * Local/offline harnesses consume the same durable `founder.reply` + `founder.approval`
 * records via `GET /replies` or `GET /snapshot`.
 */
export async function continueAgentSession(env, reply, fetchImpl = fetch) {
  const result = { steered: false, resumed: false, steer_status: null };
  const base = trimTrailingSlashes(env.LIVE_STATE_URL || DEFAULT_LIVE_STATE);

  if (reply.session_id && env.LIVE_STATE_INGEST_TOKEN) {
    const encodedId = encodeURIComponent(reply.session_id);
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${env.LIVE_STATE_INGEST_TOKEN}`,
    };
    try {
      const steerRes = await fetchImpl(`${base}/sessions/${encodedId}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          message: reply.text,
          actor: "founder",
          source: reply.kind === "callback" ? "telegram-one-tap" : "telegram-reply",
          decision_id: reply.decision_id,
          option: reply.option,
          update_id: reply.update_id,
        }),
        signal: AbortSignal.timeout(5000),
      });
      result.steer_status = steerRes.status;
      result.steered = steerRes.ok;
      if (steerRes.ok) {
        try {
          const resumeRes = await fetchImpl(`${base}/sessions/${encodedId}/resume`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              reason: reply.kind === "callback" ? `founder-approval:${reply.option}` : "founder-telegram-reply",
            }),
            signal: AbortSignal.timeout(5000),
          });
          result.resumed = resumeRes.ok;
        } catch {
          result.resumed = false;
        }
      }
    } catch {
      result.steer_status = 0;
    }
  }

  return result;
}

async function answerCallback(env, callbackQueryId, text, fetchImpl) {
  try {
    const res = await fetchImpl(telegramMethodUrl(env.NOTIFY_BOT_TOKEN, "answerCallbackQuery"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text: text.slice(0, 180),
        show_alert: false,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ack(env, chatId, text, replyTo, fetchImpl) {
  try {
    const res = await fetchImpl(telegramMethodUrl(env.NOTIFY_BOT_TOKEN, "sendMessage"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
        ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export async function handleNotify(request, env, rawBody, fetchImpl = fetch) {
  if (!env.NOTIFY_BOT_TOKEN) return json({ ok: false, error: "door not configured" }, 503);
  const presented = request.headers.get("x-telegram-bot-api-secret-token") || "";
  const expected = await webhookSecret(env.NOTIFY_BOT_TOKEN);
  if (!timingSafeEqual(presented, expected)) return json({ ok: false, error: "bad webhook secret" }, 401);

  let update;
  try {
    update = JSON.parse(rawBody);
  } catch {
    return json({ ok: false, error: "body is not JSON" }, 400);
  }

  // From here on every answer is 200: anything else makes Telegram redeliver, forever.
  const reply = founderCallback(update) || founderMessage(update);
  if (!reply) return json({ ok: true, note: "no text" });
  if (!env.NOTIFY_CHAT_ID || String(reply.chat_id) !== String(env.NOTIFY_CHAT_ID)) {
    return json({ ok: true, note: "not the founder's chat; ignored" });
  }

  const stored = await storeReply(env, reply, fetchImpl);
  const cont = stored
    ? await continueAgentSession(env, reply, fetchImpl)
    : { steered: false, resumed: false, steer_status: null };

  const to = reply.session_id || reply.ref || "the inbox (no ref: reply to a message to route it to its agent)";
  if (reply.kind === "callback") {
    const badge = stored
      ? (cont.steered ? `✓ ${reply.option} — resumed ${to}` : `✓ ${reply.option} — recorded for ${to}`)
      : `✗ NOT delivered to ${to}`;
    await answerCallback(env, reply.callback_query_id, badge, fetchImpl);
    await ack(env, reply.chat_id, badge, reply.message_id, fetchImpl);
    return json({
      ok: true,
      kind: "callback",
      stored,
      steered: cont.steered,
      resumed: cont.resumed,
      ref: reply.ref,
      session_id: reply.session_id,
      decision_id: reply.decision_id,
      option: reply.option,
    });
  }

  await ack(
    env,
    reply.chat_id,
    stored
      ? (cont.steered ? `✓ delivered and resumed ${to}` : `✓ delivered to ${to}`)
      : `✗ NOT delivered to ${to}: the edge could not store it. Send it again.`,
    reply.message_id,
    fetchImpl,
  );
  return json({
    ok: true,
    stored,
    steered: cont.steered,
    resumed: cont.resumed,
    ref: reply.ref,
    session_id: reply.session_id,
  });
}

/** Every stored reply newer than ?after=<seq>, oldest first. The spine is the store; this is a view. */
export async function handleReplies(request, env, fetchImpl = fetch) {
  if (!env.NOTIFY_BOT_TOKEN || !env.LIVE_STATE_READ_TOKEN) return json({ ok: false, error: "door not configured" }, 503);
  const h = request.headers.get("authorization") || "";
  const presented = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!timingSafeEqual(presented, await readBearer(env.NOTIFY_BOT_TOKEN))) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const after = Number(new URL(request.url).searchParams.get("after") || 0);
  const base = trimTrailingSlashes(env.LIVE_STATE_URL || DEFAULT_LIVE_STATE);
  let snap;
  try {
    const res = await fetchImpl(`${base}/snapshot`, {
      headers: { authorization: `Bearer ${env.LIVE_STATE_READ_TOKEN}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return json({ ok: false, error: `spine answered ${res.status}` }, 502);
    snap = await res.json();
  } catch {
    return json({ ok: false, error: "spine unreachable" }, 502);
  }
  const replies = Object.entries(snap.subjects || {})
    .filter(([k, v]) => k.startsWith(`${REPLY_KIND}:`) && v.status === "DIRECT" && v.seq > after)
    .map(([, v]) => ({ seq: v.seq, ts: v.ts, ...v.value }))
    .sort((a, b) => a.seq - b.seq);
  return json({ ok: true, seq: snap.seq ?? null, replies });
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || !b) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
