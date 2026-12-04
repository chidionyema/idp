// The founder surface speaks with Kokoro through the edge, never the browser's robot voice (2026-12-04).
import test from "node:test";
import assert from "node:assert/strict";
import { handleVoice, kokoroToken, sayRequest, KOKORO_DEFAULT_VOICE, MAX_SAY_CHARS } from "../src/kokoro-voice.mjs";
import { AEI_PAGE } from "../src/aei-page.mjs";

const env = { LIVE_STATE_READ_TOKEN: "read-token", KOKORO_VOICE_URL: "https://kokoro.example" };
const req = (path, init) => new Request(`https://live.meridianlabs.cloud${path}`, init);

test("the page has no robot voice: speechSynthesis is gone, Kokoro speaks via /voice/say", () => {
  assert.doesNotMatch(AEI_PAGE, /speechSynthesis|SpeechSynthesisUtterance/);
  assert.match(AEI_PAGE, /fetch\('\/voice\/say'/);
  assert.match(AEI_PAGE, /fetch\('\/voice\/health'/);
});

test("no session, no voice", async () => {
  const r = await handleVoice(req("/voice/say", { method: "POST", body: "{}" }), env, { authorized: false });
  assert.equal(r.status, 401);
});

test("the clause is bounded and the voice is one Kokoro has", () => {
  assert.equal(sayRequest({ text: "  " }), null);
  const s = sayRequest({ text: "x".repeat(2000), voice: "robot", speed: 9 });
  assert.equal(s.text.length, MAX_SAY_CHARS);
  assert.equal(s.voice, KOKORO_DEFAULT_VOICE);
  assert.equal(s.speed, 1.3);
});

test("the edge forwards to Kokoro with the derived token and returns its wav", async () => {
  const token = await kokoroToken("read-token");
  assert.match(token, /^[0-9a-f]{64}$/);
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, auth: init.headers.authorization, body: JSON.parse(init.body) };
    return new Response(new Uint8Array([82, 73, 70, 70]), { status: 200 });
  };
  const r = await handleVoice(
    req("/voice/say", { method: "POST", body: JSON.stringify({ text: "Brief me.", voice: "bf_emma" }) }),
    env,
    { authorized: true, fetchImpl },
  );
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "audio/wav");
  assert.equal(seen.url, "https://kokoro.example/say");
  assert.equal(seen.auth, `Bearer ${token}`);
  assert.deepEqual(seen.body, { text: "Brief me.", voice: "bf_emma", speed: 1 });
});

test("Kokoro down is a 502 the page shows as 'Kokoro offline', never a robot fallback", async () => {
  const r = await handleVoice(req("/voice/say", { method: "POST", body: JSON.stringify({ text: "hi" }) }), env, {
    authorized: true,
    fetchImpl: async () => new Response("no", { status: 503 }),
  });
  assert.equal(r.status, 502);
  assert.match(AEI_PAGE, /Kokoro offline/);
});

test("the token matches the release workflow's derivation (HMAC-SHA256 of the label under the read token)", async () => {
  const { createHmac } = await import("node:crypto");
  const expected = createHmac("sha256", "read-token").update("estate-kokoro-voice:say:v1").digest("hex");
  assert.equal(await kokoroToken("read-token"), expected);
});

test("worker routes /voice/* through the passkey session: no session is 401, a read token reaches Kokoro", async () => {
  const { default: worker } = await import("../src/index.mjs");
  const ns = { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("{}") }) };
  const env = { LIVE_STATE: ns, LIVE_STATE_READ_TOKEN: "r-secret", KOKORO_VOICE_URL: "https://kokoro.invalid" };
  const anon = await worker.fetch(new Request("https://x/voice/health"), env);
  assert.equal(anon.status, 401);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const ok = await worker.fetch(new Request("https://x/voice/health", { headers: { authorization: "Bearer r-secret" } }), env);
    assert.notEqual(ok.status, 401);
  } finally {
    globalThis.fetch = realFetch;
  }
});
