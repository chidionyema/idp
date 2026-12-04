// Real-cryptography WebAuthn (Face ID / Touch ID Passkey) end-to-end & VIP falsifier tests.
// Generates genuine ECDSA P-256 keys and ASN.1 DER WebAuthn assertions via WebCrypto.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import {
  b64uEncode,
  derToP1363,
  isOriginAllowedForRpId,
  resolveSharedRpId,
  SESSION_TTL_SECONDS,
} from "../src/passkey-auth.mjs";

function makeRig({ host = "live.meridianlabs.cloud" } = {}) {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { return m.delete(k); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async transaction(fn) { return fn(storage); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  const obj = new EstateLiveStateDO({ storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: "r-secret",
    LIVE_STATE_INGEST_TOKEN: "i-secret",
    COMMIT_SHA: "passkeysha",
  };
  const call = (p, { method = "GET", headers = {}, body, reqHost = host } = {}) =>
    worker.fetch(
      new Request(`https://${reqHost}${p}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { call, storage: m };
}

/** Encode a 64-byte IEEE P1363 (r || s) ECDSA signature into ASN.1 DER format. */
function p1363ToDer(sig64) {
  const encodeInt = (bytes) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0x00) i++;
    let slice = bytes.subarray(i);
    if (slice[0] & 0x80) {
      const prefixed = new Uint8Array(slice.length + 1);
      prefixed[0] = 0x00;
      prefixed.set(slice, 1);
      slice = prefixed;
    }
    return new Uint8Array([0x02, slice.length, ...slice]);
  };
  const r = encodeInt(sig64.subarray(0, 32));
  const s = encodeInt(sig64.subarray(32, 64));
  return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
}

async function buildAssertion({
  privateKey,
  credentialId,
  challenge,
  rpId = "meridianlabs.cloud",
  origin = "https://live.meridianlabs.cloud",
  flags = 0x05, // UP (0x01) | UV (0x04)
  signCount = 1,
  tamperSig = false,
}) {
  const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)));
  const authData = new Uint8Array(37);
  authData.set(rpHash, 0);
  authData[32] = flags;
  authData[33] = (signCount >>> 24) & 0xff;
  authData[34] = (signCount >>> 16) & 0xff;
  authData[35] = (signCount >>> 8) & 0xff;
  authData[36] = signCount & 0xff;

  const clientDataBytes = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }),
  );
  const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
  const signed = new Uint8Array(authData.length + clientHash.length);
  signed.set(authData, 0);
  signed.set(clientHash, authData.length);

  const rawSig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, signed),
  );
  if (tamperSig) rawSig[0] ^= 0xff;
  const derSig = p1363ToDer(rawSig);

  return {
    challenge,
    credentialId,
    authenticatorData: b64uEncode(authData),
    clientDataJSON: b64uEncode(clientDataBytes),
    signature: b64uEncode(derSig),
  };
}

test("shared founder RP ID and origin validator accept *.meridianlabs.cloud and refuse lookalikes", () => {
  assert.equal(resolveSharedRpId("live.meridianlabs.cloud"), "meridianlabs.cloud");
  assert.equal(resolveSharedRpId("passkey.meridianlabs.cloud"), "meridianlabs.cloud");
  assert.equal(resolveSharedRpId("meridianlabs.cloud"), "meridianlabs.cloud");
  assert.equal(resolveSharedRpId("evil-meridianlabs.cloud"), "evil-meridianlabs.cloud");
  assert.equal(resolveSharedRpId("localhost"), "localhost");

  assert.equal(isOriginAllowedForRpId("https://live.meridianlabs.cloud", "meridianlabs.cloud"), true);
  assert.equal(isOriginAllowedForRpId("https://atlas.meridianlabs.cloud", "meridianlabs.cloud"), true);
  assert.equal(isOriginAllowedForRpId("https://meridianlabs.cloud", "meridianlabs.cloud"), true);
  assert.equal(isOriginAllowedForRpId("https://evil-meridianlabs.cloud", "meridianlabs.cloud"), false);
  assert.equal(isOriginAllowedForRpId("http://live.meridianlabs.cloud", "meridianlabs.cloud"), false);
  assert.equal(isOriginAllowedForRpId("https://evil.example", "meridianlabs.cloud"), false);
});

test("derToP1363 round-trips valid ECDSA signatures and rejects malformed DER", () => {
  const raw = new Uint8Array(64);
  crypto.getRandomValues(raw);
  const der = p1363ToDer(raw);
  assert.deepEqual(derToP1363(der), raw);
  assert.throws(() => derToP1363(new Uint8Array([0x31, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01])));
  assert.throws(() => derToP1363(new Uint8Array([...der, 0x00])));
});

test("VIP 1-tap invite flow: zero token pasting, immediate 30-day .meridianlabs.cloud cookie, single-use invite falsifier", async () => {
  const { call } = makeRig();

  // Anonymous invite minting MUST fail closed (401)
  assert.equal((await call("/auth/passkey/invite", { method: "POST" })).status, 401);

  // Authorized invite minting (via ingest token, as Telegram/CLI does) returns fragment #invite= URL
  const invRes = await call("/auth/passkey/invite", {
    method: "POST",
    headers: { authorization: "Bearer i-secret" },
    body: { label: "Founder iPhone" },
  });
  assert.equal(invRes.status, 201);
  const inv = await invRes.json();
  assert.equal(inv.ok, true);
  assert.match(inv.url, /^https:\/\/live\.meridianlabs\.cloud\/login#invite=[A-Za-z0-9_-]{32,}$/);

  // Wrong invite MUST fail closed (401)
  assert.equal(
    (await call("/auth/passkey/register/options", { method: "POST", body: { invite: "bogus-invite-nonce" } })).status,
    401,
  );

  // Valid invite obtains registration options WITHOUT any Bearer token (zero token pasting!)
  const optRes = await call("/auth/passkey/register/options", {
    method: "POST",
    body: { invite: inv.invite, label: "Founder iPhone" },
  });
  assert.equal(optRes.status, 200);
  const opts = await optRes.json();
  assert.equal(opts.rp.id, "meridianlabs.cloud");
  assert.equal(opts.rp.name, "Meridian");

  // Completing Face ID enrollment immediately mints the 30-day shared .meridianlabs.cloud session cookie!
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = b64uEncode(await crypto.subtle.exportKey("spki", kp.publicKey));
  const credentialId = b64uEncode(crypto.getRandomValues(new Uint8Array(32)));

  const regRes = await call("/auth/passkey/register/verify", {
    method: "POST",
    body: { invite: inv.invite, challenge: opts.challenge, credentialId, publicKeySpki: spki, label: "Founder iPhone" },
  });
  assert.equal(regRes.status, 201);
  const regBody = await regRes.json();
  assert.equal(regBody.ok, true);
  assert.equal(regBody.session_issued, true);
  assert.equal(regBody.rp_id, "meridianlabs.cloud");

  const setCookie = regRes.headers.get("set-cookie") ?? "";
  assert.match(
    setCookie,
    new RegExp(
      `^aei_session=[0-9a-f]{64}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}; Domain=\\.meridianlabs\\.cloud; Secure$`,
    ),
  );
  const cookie = setCookie.split(";")[0];

  // Immediately unlocks /snapshot and /auth/session/verify with ZERO second tap
  assert.equal((await call("/snapshot", { headers: { cookie } })).status, 200);
  const verifyRes = await call("/auth/session/verify", { headers: { cookie } });
  assert.equal(verifyRes.status, 200);
  const verifyJson = await verifyRes.json();
  assert.equal(verifyJson.ok, true);
  assert.equal(verifyJson.scope, "meridianlabs.cloud");

  // Falsifier: reusing the same invite nonce MUST be refused (401)
  assert.equal(
    (await call("/auth/passkey/register/options", { method: "POST", body: { invite: inv.invite } })).status,
    401,
  );
});

test("Face ID Passkey lifecycle: fail-closed enroll -> shared rpId ES256 login -> 30d cookie -> replay/tamper/UV/origin/signCount falsifiers", async () => {
  const { call } = makeRig();

  const st0 = await (await call("/auth/passkey/status")).json();
  assert.deepEqual(st0, { enrolled: false, count: 0, rp_id: "meridianlabs.cloud" });
  assert.equal((await call("/auth/passkey/challenge", { method: "POST" })).status, 404);

  // Unauthenticated enrollment MUST fail closed (401)
  assert.equal((await call("/auth/passkey/register/options", { method: "POST" })).status, 401);
  assert.equal((await call("/auth/passkey/register/verify", { method: "POST", body: {} })).status, 401);

  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = b64uEncode(await crypto.subtle.exportKey("spki", kp.publicKey));
  const credentialId = b64uEncode(crypto.getRandomValues(new Uint8Array(32)));

  const bearer = { authorization: "Bearer r-secret" };
  const optRes = await call("/auth/passkey/register/options", { method: "POST", headers: bearer, body: { label: "Founder Mac" } });
  assert.equal(optRes.status, 200);
  const opts = await optRes.json();
  assert.equal(opts.rp.id, "meridianlabs.cloud");

  const regRes = await call("/auth/passkey/register/verify", {
    method: "POST",
    headers: bearer,
    body: { challenge: opts.challenge, credentialId, publicKeySpki: spki, label: "Founder Mac" },
  });
  assert.equal(regRes.status, 201);

  const st1 = await (await call("/auth/passkey/status")).json();
  assert.deepEqual(st1, { enrolled: true, count: 1, rp_id: "meridianlabs.cloud" });
  const snap = await (await call("/snapshot", { headers: bearer })).json();
  assert.equal(JSON.stringify(snap).includes(credentialId), false, "passkeys must never leak into /snapshot");

  // Full Face ID login ceremony -> 30-day shared .meridianlabs.cloud HttpOnly SameSite=Lax Secure cookie
  const ch1 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  assert.equal(ch1.rp_id, "meridianlabs.cloud");
  assert.deepEqual(ch1.allow_credentials, [credentialId]);
  const assertion1 = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch1.challenge, signCount: 5 });
  const ver1 = await call("/auth/passkey/verify", { method: "POST", body: assertion1 });
  assert.equal(ver1.status, 200);
  const setCookie = ver1.headers.get("set-cookie") ?? "";
  assert.match(
    setCookie,
    /^aei_session=[0-9a-f]{64}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000; Domain=\.meridianlabs\.cloud; Secure$/,
  );
  const cookie = setCookie.split(";")[0];

  assert.equal((await call("/snapshot", { headers: { cookie } })).status, 200);
  assert.equal((await call("/snapshot")).status, 401);
  assert.equal(
    (await call("/append", { method: "POST", headers: { cookie }, body: [{ source: "x", kind: "k", subject: "s", status: "DIRECT", value: 1 }] })).status,
    401,
    "Face ID read cookie must never authorize ingest writes",
  );

  // Cross-subdomain Face ID login on another *.meridianlabs.cloud surface works with the SAME passkey!
  const chSub = await (await call("/auth/passkey/challenge", { method: "POST", reqHost: "pulse.meridianlabs.cloud" })).json();
  const subAssertion = await buildAssertion({
    privateKey: kp.privateKey,
    credentialId,
    challenge: chSub.challenge,
    rpId: "meridianlabs.cloud",
    origin: "https://pulse.meridianlabs.cloud",
    signCount: 6,
  });
  assert.equal(
    (await call("/auth/passkey/verify", { method: "POST", reqHost: "pulse.meridianlabs.cloud", body: subAssertion })).status,
    200,
  );

  // Falsifier 1: Replay MUST be refused (401)
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: assertion1 })).status, 401);

  // Falsifier 2: Tampered signature MUST be refused (401)
  const ch2 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const tampered = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch2.challenge, signCount: 7, tamperSig: true });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: tampered })).status, 401);

  // Falsifier 3: Missing UV (Face ID not verified) MUST be refused (401)
  const ch3 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const noUv = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch3.challenge, flags: 0x01, signCount: 7 });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: noUv })).status, 401);

  // Falsifier 4: Wrong origin MUST be refused (401)
  const ch4 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const badOrigin = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch4.challenge, origin: "https://evil.example", signCount: 7 });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: badOrigin })).status, 401);

  // Falsifier 5: Cloned authenticator (signCount 6 -> 6 regression) MUST be refused (401)
  const ch5 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const regressed = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch5.challenge, signCount: 6 });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: regressed })).status, 401);

  // Advancing signCount (6 -> 7) succeeds
  const ch6 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const goodNext = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch6.challenge, signCount: 7 });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: goodNext })).status, 200);
});

test("GET /login serves VIP Face ID page with pre-fetched challenges, zero jargon, zero polling, zero innerHTML, zero localhost", async () => {
  const { call } = makeRig();
  const res = await call("/login");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  const html = await res.text();
  assert.match(html, /Continue with Face ID/);
  assert.match(html, /Enable Face ID/);
  assert.match(html, /prefetchLoginChallenge/);
  assert.match(html, /prefetchRegisterChallenge/);
  assert.match(html, /navigator\.credentials\.get/);
  assert.match(html, /userVerification:\s*"required"/);
  assert.equal(/LIVE_STATE_READ_TOKEN|Durable Object|SameSite=Strict/.test(html), false, "/login must stay VIP-clean with zero dev jargon");
  assert.equal(/innerHTML/.test(html), false, "/login must not use innerHTML");
  assert.equal(/setInterval\s*\(/.test(html), false, "/login must not poll");
  assert.equal(/127\.0\.0\.1|localhost/.test(html), false, "/login must not reference localhost");
});
