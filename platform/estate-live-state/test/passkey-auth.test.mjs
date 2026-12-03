// Real-cryptography WebAuthn (Face ID / Touch ID Passkey) end-to-end & falsifier tests.
// Generates genuine ECDSA P-256 keys and ASN.1 DER WebAuthn assertions via WebCrypto.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { b64uEncode, derToP1363 } from "../src/passkey-auth.mjs";

function makeRig() {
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
  const call = (p, { method = "GET", headers = {}, body } = {}) =>
    worker.fetch(
      new Request(`https://live.meridianlabs.cloud${p}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { call };
}

/** Encode a 64-byte IEEE P1363 (r || s) ECDSA signature into ASN.1 DER format (as WebAuthn authenticators emit). */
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
  rpId = "live.meridianlabs.cloud",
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

test("derToP1363 round-trips valid ECDSA signatures and rejects malformed DER", () => {
  const raw = new Uint8Array(64);
  crypto.getRandomValues(raw);
  const der = p1363ToDer(raw);
  assert.deepEqual(derToP1363(der), raw);
  assert.throws(() => derToP1363(new Uint8Array([0x31, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01])));
  assert.throws(() => derToP1363(new Uint8Array([...der, 0x00])));
});

test("Face ID Passkey lifecycle: fail-closed enroll -> real ES256 login -> HttpOnly cookie -> replay/tamper/UV/origin/signCount falsifiers", async () => {
  const { call } = makeRig();

  // Before enrollment: status reports enrolled=false, login challenge returns 404
  const st0 = await (await call("/auth/passkey/status")).json();
  assert.deepEqual(st0, { enrolled: false, count: 0, rp_id: "live.meridianlabs.cloud" });
  assert.equal((await call("/auth/passkey/challenge", { method: "POST" })).status, 404);

  // Unauthenticated enrollment MUST fail closed (401)
  assert.equal((await call("/auth/passkey/register/options", { method: "POST" })).status, 401);
  assert.equal((await call("/auth/passkey/register/verify", { method: "POST", body: {} })).status, 401);

  // Generate genuine hardware-like ES256 P-256 passkey pair
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = b64uEncode(await crypto.subtle.exportKey("spki", kp.publicKey));
  const credentialId = b64uEncode(crypto.getRandomValues(new Uint8Array(32)));

  // Authenticated enrollment via Bearer LIVE_STATE_READ_TOKEN
  const bearer = { authorization: "Bearer r-secret" };
  const optRes = await call("/auth/passkey/register/options", { method: "POST", headers: bearer, body: { label: "Founder iPhone" } });
  assert.equal(optRes.status, 200);
  const opts = await optRes.json();
  assert.equal(opts.rp.id, "live.meridianlabs.cloud");

  const regRes = await call("/auth/passkey/register/verify", {
    method: "POST",
    headers: bearer,
    body: { challenge: opts.challenge, credentialId, publicKeySpki: spki, label: "Founder iPhone" },
  });
  assert.equal(regRes.status, 201);
  const regBody = await regRes.json();
  assert.equal(regBody.ok, true);
  assert.equal(regBody.count, 1);

  // Status now reflects enrolled=true (and snapshot/registry never leak passkeys!)
  const st1 = await (await call("/auth/passkey/status")).json();
  assert.deepEqual(st1, { enrolled: true, count: 1, rp_id: "live.meridianlabs.cloud" });
  const snap = await (await call("/snapshot", { headers: bearer })).json();
  assert.equal(JSON.stringify(snap).includes(credentialId), false, "passkeys must never leak into /snapshot");

  // Full Face ID login ceremony -> HttpOnly SameSite=Strict Secure session cookie
  const ch1 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  assert.deepEqual(ch1.allow_credentials, [credentialId]);
  const assertion1 = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch1.challenge, signCount: 5 });
  const ver1 = await call("/auth/passkey/verify", { method: "POST", body: assertion1 });
  assert.equal(ver1.status, 200);
  const setCookie = ver1.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /^aei_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200; Secure$/);
  const cookie = setCookie.split(";")[0];

  // Cookie issued by Face ID unlocks read routes (/snapshot) and CANNOT write (/append)
  assert.equal((await call("/snapshot", { headers: { cookie } })).status, 200);
  assert.equal((await call("/snapshot")).status, 401, "anonymous /snapshot must still fail closed");
  assert.equal(
    (await call("/append", { method: "POST", headers: { cookie }, body: [{ source: "x", kind: "k", subject: "s", status: "DIRECT", value: 1 }] })).status,
    401,
    "Face ID read cookie must never authorize ingest writes",
  );

  // Falsifier 1: Replay of the exact same valid assertion MUST be refused (401)
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: assertion1 })).status, 401);

  // Falsifier 2: Tampered signature MUST be refused (401)
  const ch2 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const tampered = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch2.challenge, signCount: 6, tamperSig: true });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: tampered })).status, 401);

  // Falsifier 3: Missing UV (Face ID not verified: flags=0x01 without 0x04) MUST be refused (401)
  const ch3 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const noUv = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch3.challenge, flags: 0x01, signCount: 6 });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: noUv })).status, 401);

  // Falsifier 4: Wrong origin MUST be refused (401)
  const ch4 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const badOrigin = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch4.challenge, origin: "https://evil.example", signCount: 6 });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: badOrigin })).status, 401);

  // Falsifier 5: Cloned authenticator (signCount 5 -> 5 regression) MUST be refused (401)
  const ch5 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const regressed = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch5.challenge, signCount: 5 });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: regressed })).status, 401);

  // Advancing signCount (5 -> 6) succeeds
  const ch6 = await (await call("/auth/passkey/challenge", { method: "POST" })).json();
  const goodNext = await buildAssertion({ privateKey: kp.privateKey, credentialId, challenge: ch6.challenge, signCount: 6 });
  assert.equal((await call("/auth/passkey/verify", { method: "POST", body: goodNext })).status, 200);
});

test("GET /login serves hardened Face ID page with pre-fetched challenge (idp#8025), zero polling, zero innerHTML, zero localhost", async () => {
  const { call } = makeRig();
  const res = await call("/login");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  const html = await res.text();
  assert.match(html, /Sign in with Face ID/);
  assert.match(html, /prefetchLoginChallenge/);
  assert.match(html, /navigator\.credentials\.get/);
  assert.match(html, /userVerification:\s*"required"/);
  assert.equal(/innerHTML/.test(html), false, "/login must not use innerHTML");
  assert.equal(/setInterval\s*\(/.test(html), false, "/login must not poll");
  assert.equal(/127\.0\.0\.1|localhost/.test(html), false, "/login must not reference localhost");
});
