// The browser door for AI Studio and Gemini Web turns (idp#9260, I-8096-REV2 channel 1).
//
// Why this file exists: the userscript posts from https://aistudio.google.com with a JSON body
// and a token header, so the browser sends a CORS pre-flight first. Nothing answered OPTIONS on
// /api/ingest/stream, every pre-flight failed (405), and no turn ever left the page.
//
// What it does, in this order:
//   1. pre-flight   answer OPTIONS for an exact allowlist of origins -- aistudio.google.com and
//                   gemini.google.com, never "*" -- and refuse every other origin
//   2. custody      relay EVERY turn, unconditionally, as MERIDIAN-TURN-V1 to the live state's
//                   turn custody, which writes it into the PRIVATE gemini-sync repository. The
//                   browser hears success only once custody has the turn durably; otherwise
//                   503, and the userscript keeps it and retries (zero loss).
//   3. public       only when a server-held, reviewed release manifest exists does the existing
//                   fenced path (aistudio.js ingest) propose source to idp's submit gate.
//                   Without one, the public path is reported HELD and nothing touches idp.

import { INTAKE_PATH, ingest, IngestError } from "./aistudio.js";
import { DEFAULT_LIVE_STATE } from "./replies.js";

export const TURN_SCHEMA = "MERIDIAN-TURN-V1";
export const ORIGIN_SURFACE = Object.freeze({
  "https://aistudio.google.com": "aistudio",
  "https://gemini.google.com": "gemini-web",
});
const ALLOW_HEADERS = "Authorization, Content-Type, X-Meridian-Surface, X-Meridian-Idempotency-Key, X-Genesis-Ingest-Token";
const MAX_BODY_BYTES = 2_000_000;

export function corsFor(origin) {
  if (!origin || !ORIGIN_SURFACE[origin]) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": ALLOW_HEADERS,
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...corsFor(origin) },
  });
}

export function turnOptions(request) {
  const origin = request.headers.get("origin") || "";
  if (!ORIGIN_SURFACE[origin]) return new Response("origin not admitted", { status: 403 });
  return new Response(null, { status: 204, headers: corsFor(origin) });
}

function presentedToken(request) {
  const h = request.headers.get("authorization") || "";
  return request.headers.get("x-genesis-ingest-token") || (h.startsWith("Bearer ") ? h.slice(7) : "");
}

/** The envelope custody keeps. A legacy payload (files only) still becomes a turn. */
export function buildTurn(payload, surface, request) {
  const t = payload?.turn && typeof payload.turn === "object" ? payload.turn : {};
  const turn = {
    schema: TURN_SCHEMA,
    surface,
    thread_id: t.thread_id ?? "unthreaded",
    turn_idx: t.turn_idx ?? 0,
    part: t.part ?? 0,
    parts: t.parts ?? 1,
    captured_at: t.captured_at,
    page_url: t.page_url,
    text: typeof t.text === "string" ? t.text : "",
    files: Array.isArray(payload?.files) ? payload.files : [],
  };
  if (t.payload_sha !== undefined) turn.payload_sha = t.payload_sha;
  const idem = request.headers.get("x-meridian-idempotency-key");
  if (idem) turn.idempotency_key = idem;
  return turn;
}

async function relayToCustody(turn, env, fetchImpl) {
  const token = env.LIVE_STATE_INGEST_TOKEN || "";
  if (!token) return { ok: false, status: 503, error: "CUSTODY_TOKEN_ABSENT" };
  const base = (env.LIVE_STATE_URL || DEFAULT_LIVE_STATE).replace(/\/+$/, "");
  let res;
  try {
    res = await fetchImpl(`${base}/api/custody/turn`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(turn),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { ok: false, status: 503, error: "CUSTODY_UNREACHABLE" };
  }
  let body = {};
  try { body = await res.json(); } catch { /* status speaks */ }
  if (res.status === 422) return { ok: false, status: 422, error: body.error || "TURN_REFUSED" };
  if (res.status !== 200 && res.status !== 202) return { ok: false, status: 503, error: `CUSTODY_HTTP_${res.status}` };
  return { ok: true, status: res.status, receipt: body };
}

export async function handleTurnIngest(request, env = {}, fetchImpl = fetch) {
  const origin = request.headers.get("origin") || "";
  if (origin && !ORIGIN_SURFACE[origin]) return json({ ok: false, error: "ORIGIN_NOT_ADMITTED" }, 403, "");
  if (request.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, origin);

  const secret = env.AI_STUDIO_INGEST_SECRET || "";
  if (!secret) return json({ ok: false, error: "INGEST_SECRET_ABSENT" }, 503, origin);
  if (presentedToken(request) !== secret) return json({ ok: false, error: "UNAUTHORIZED" }, 401, origin);

  // The surface is the origin's, when there is one; a header can name it only for originless callers.
  const claimed = request.headers.get("x-meridian-surface") || "";
  const surface = ORIGIN_SURFACE[origin] || claimed;
  if (origin && claimed && claimed !== surface) return json({ ok: false, error: "SURFACE_ORIGIN_MISMATCH" }, 422, origin);
  if (!Object.values(ORIGIN_SURFACE).includes(surface)) return json({ ok: false, error: "SURFACE_UNKNOWN" }, 422, origin);

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ ok: false, error: "TURN_TOO_LARGE" }, 413, origin);
  let payload;
  try { payload = JSON.parse(raw); } catch { return json({ ok: false, error: "BAD_JSON" }, 400, origin); }

  const custody = await relayToCustody(buildTurn(payload, surface, request), env, fetchImpl);
  if (!custody.ok) return json({ ok: false, error: custody.error, retry: custody.status === 503 }, custody.status, origin);

  let publicPath = { state: "HELD", reason: "PUBLIC_SOURCE_RELEASE_NOT_CONFIGURED" };
  if (env.AI_STUDIO_PUBLIC_RELEASE_MANIFEST_JSON && Array.isArray(payload.files) && payload.files.length > 0) {
    try {
      const receipt = await ingest({ source: "stream", files: payload.files }, env, fetchImpl);
      publicPath = { state: "PROPOSED", commit: receipt.commit, lane: receipt.lane };
    } catch (error) {
      publicPath = { state: "HELD", reason: error instanceof IngestError ? error.code : "INTERNAL" };
    }
  }
  return json({ ok: true, path: INTAKE_PATH, custody: custody.receipt, public: publicPath }, custody.status, origin);
}
