// The founder surface speaks with Kokoro, never the browser's robot voice (founder, 2026-12-04:
// "I want kokoro voice not this crappy robot voice").
//
// WHY A SERVER VOICE. Kokoro in the browser cannot be the founder's voice: on WebKit (his iPhone)
// the 86MB model runs out of memory (measured 2026-10-14, backstage browserKokoro.ts
// deviceRunsKokoro), and the page's CSP admits no third-party script. So Kokoro-82M runs as one
// scale-to-zero Modal app (platform/kokoro-voice, deployed by kokoro-voice-release.yml) and this
// worker is its only door: same origin for the page (connect-src 'self' unchanged), the founder's
// passkey session required, the Modal token never leaves the edge.
//
// THE TOKEN IS DERIVED, NOT SEEDED (R52). token = HMAC-SHA256(LIVE_STATE_READ_TOKEN,
// "estate-kokoro-voice:say:v1"). The release workflow derives the read token from the one
// Cloudflare root and this same label, so both ends hold the same value and nothing new is stored.

export const KOKORO_VOICE_URL_DEFAULT = "https://chidionyema--estate-kokoro-voice.modal.run";
export const KOKORO_LABEL = "estate-kokoro-voice:say:v1";
export const KOKORO_VOICES = ["af_heart", "af_bella", "bf_emma", "bf_isabella", "bm_george", "bm_lewis", "am_michael"];
export const KOKORO_DEFAULT_VOICE = "af_heart";
export const MAX_SAY_CHARS = 600;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export async function kokoroToken(readToken) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(readToken),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(KOKORO_LABEL));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** One clause the founder will hear: plain, bounded, a voice Kokoro has. Null when there is nothing to say. */
export function sayRequest(body) {
  const text = String(body?.text ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SAY_CHARS);
  if (!text) return null;
  const voice = KOKORO_VOICES.includes(body?.voice) ? body.voice : KOKORO_DEFAULT_VOICE;
  const raw = Number(body?.speed);
  const speed = Number.isFinite(raw) ? Math.min(1.3, Math.max(0.8, raw)) : 1.0;
  return { text, voice, speed };
}

/**
 * POST /voice/say {text, voice?, speed?} -> audio/wav from Kokoro. GET /voice/health -> the engine's
 * own answer (warms a cold container). `authorized` is the caller's passkey-session check.
 */
export async function handleVoice(request, env, { authorized, fetchImpl = fetch } = {}) {
  const url = new URL(request.url);
  if (!authorized) return json({ error: "unauthorized" }, 401);
  if (!env.LIVE_STATE_READ_TOKEN) return json({ error: "voice not provisioned: no read token" }, 503);
  const base = String(env.KOKORO_VOICE_URL || KOKORO_VOICE_URL_DEFAULT).replace(/\/$/, "");
  const token = await kokoroToken(env.LIVE_STATE_READ_TOKEN);
  if (url.pathname === "/voice/health" && request.method === "GET") {
    try {
      const r = await fetchImpl(`${base}/health`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(25_000),
      });
      const body = await r.json().catch(() => ({}));
      return json({ ok: r.ok, engine: body.engine ?? null, status: r.status }, r.ok ? 200 : 502);
    } catch (err) {
      return json({ ok: false, error: String(err?.message || err) }, 502);
    }
  }
  if (url.pathname === "/voice/say" && request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const say = sayRequest(body);
    if (!say) return json({ error: "nothing to say" }, 422);
    let r;
    try {
      r = await fetchImpl(`${base}/say`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(say),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      return json({ error: `kokoro unreachable: ${String(err?.message || err)}` }, 502);
    }
    if (!r.ok) return json({ error: `kokoro answered ${r.status}` }, 502);
    return new Response(r.body, {
      status: 200,
      headers: {
        "content-type": "audio/wav",
        "cache-control": "no-store",
        "x-voice-engine": "kokoro-82m",
        "x-voice": say.voice,
      },
    });
  }
  return json({ error: "not found" }, 404);
}
