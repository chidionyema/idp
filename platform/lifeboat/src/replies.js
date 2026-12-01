// The founder's replies: the half of Telegram that went missing (idp#8914).
//
// Measured 2026-11-30: agents told the founder things through estate-notify-done (the
// notification bot, not Otto's bot), and nothing read what he sent back. That bot had no
// webhook (getWebhookInfo url=""), and its only reader, the laptop's otto-concierge getUpdates
// loop, had been switched off since 2026-11-19 05:20Z. He was handed "FOUNDER ACTION" messages
// he could not answer.
//
// This is that bot's door, at the edge: /webhook/notify. It is not Otto's door
// (/webhook/telegram, one bot, one owner, platform/otto-gateway/OWNER.yaml) and never touches it.
//
// Who may speak through it: one chat, NOTIFY_CHAT_ID, and nobody else. A reply resumes an
// agent session with the text as the founder's words, so a stranger who found the bot must
// not be able to write one. Unset chat id = every message refused (fail closed).
//
// How it is authenticated: Telegram presents the webhook secret on every delivery. The secret
// is derived from the bot token (HMAC, below), so the worker holds one value, not two, and
// the registration and the door can never disagree.
//
// Where a reply goes: the estate's live state (live.meridianlabs.cloud), one event per update,
// keyed by the update id, so a redelivered update overwrites itself instead of landing twice.
// bin/estate-founder-replies reads them and resumes the session the ref names. The edge is the
// home; the laptop is a client that can be off.

export const NOTIFY_PATH = "/webhook/notify";
// Where the laptop client reads them back. Its bearer is derived from the same bot token the
// laptop already holds to send, so no new secret travels to the laptop.
export const REPLIES_PATH = "/replies";
export const REPLY_KIND = "founder.reply";
// Kept live for thirty days before the fold calls it stale: an answer, not a heartbeat. The
// default 15-minute interval would mark every reply BLIND within the half hour.
export const REPLY_INTERVAL_S = 30 * 24 * 3600;
// estate-notify-done ends every message with `ref: <key>`.
export const REF_RE = /(?:^|\n)ref: ([A-Za-z0-9][A-Za-z0-9._:/-]{2,119})\s*$/;
const DEFAULT_LIVE_STATE = "https://live.meridianlabs.cloud";
const SECRET_LABEL = "estate-notify-reply:webhook:v1";
const READ_LABEL = "estate-notify-reply:read:v1";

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

/** The founder's message inside an update, or null when there is no text to keep. */
export function founderMessage(update) {
  const msg = update?.message;
  if (!msg || typeof msg.text !== "string" || !msg.text.trim()) return null;
  const parent = msg.reply_to_message;
  const fromAgent = parent?.from?.is_bot === true && typeof parent.text === "string";
  const m = fromAgent ? REF_RE.exec(parent.text) : null;
  return {
    ref: m ? m[1] : null,
    text: msg.text,
    chat_id: msg.chat?.id ?? null,
    message_id: msg.message_id ?? null,
    reply_to_message_id: parent?.message_id ?? null,
    update_id: update.update_id ?? null,
    sent_at: typeof msg.date === "number" ? msg.date : null,
  };
}

/** Store one message at the live-state spine. True only when the spine accepted it. */
export async function storeReply(env, reply, fetchImpl = fetch, now = Date.now()) {
  const token = env.LIVE_STATE_INGEST_TOKEN;
  if (!token || reply.update_id === null) return false;
  const base = env.LIVE_STATE_URL || DEFAULT_LIVE_STATE;
  try {
    const res = await fetchImpl(`${base}/append`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        source: "lifeboat",
        kind: REPLY_KIND,
        subject: String(reply.update_id),
        status: "DIRECT",
        value: reply,
        interval_s: REPLY_INTERVAL_S,
        ts: now,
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
    const res = await fetchImpl(`https://api.telegram.org/bot${env.NOTIFY_BOT_TOKEN}/sendMessage`, {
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
  const reply = founderMessage(update);
  if (!reply) return json({ ok: true, note: "no text" });
  if (!env.NOTIFY_CHAT_ID || String(reply.chat_id) !== String(env.NOTIFY_CHAT_ID)) {
    return json({ ok: true, note: "not the founder's chat; ignored" });
  }

  const stored = await storeReply(env, reply, fetchImpl);
  const to = reply.ref ?? "the inbox (no ref: reply to a message to route it to its agent)";
  await ack(
    env,
    reply.chat_id,
    stored ? `✓ delivered to ${to}` : `✗ NOT delivered to ${to}: the edge could not store it. Send it again.`,
    reply.message_id,
    fetchImpl,
  );
  return json({ ok: true, stored, ref: reply.ref });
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
  const base = env.LIVE_STATE_URL || DEFAULT_LIVE_STATE;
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
