// The founder's public passkey credentials are published to sibling planes (idp#9315), read-token
// gated, public keys only: the browser plane verifies his Face ID against the one passkey authority
// instead of enrolling a second copy.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { b64uEncode } from "../src/passkey-auth.mjs";

function rig() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { return m.delete(k); },
    async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix))); },
    async transaction(fn) { return fn(storage); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  const obj = new EstateLiveStateDO({ storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: "r-secret",
    LIVE_STATE_INGEST_TOKEN: "i-secret",
    COMMIT_SHA: "pubcredsha",
  };
  return (p, { method = "GET", headers = {}, body } = {}) =>
    worker.fetch(new Request(`https://live.meridianlabs.cloud${p}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
}

test("public credentials: read-token gated, public keys only, the enrolled credential exactly", async () => {
  const call = rig();
  assert.equal((await call("/auth/passkey/credentials")).status, 401);
  assert.equal((await call("/auth/passkey/credentials", { headers: { authorization: "Bearer wrong" } })).status, 401);
  const bearer = { authorization: "Bearer r-secret" };
  assert.deepEqual(await (await call("/auth/passkey/credentials", { headers: bearer })).json(), { rp_id: "meridianlabs.cloud", credentials: [] });

  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = b64uEncode(await crypto.subtle.exportKey("spki", kp.publicKey));
  const credentialId = b64uEncode(crypto.getRandomValues(new Uint8Array(32)));
  const opts = await (await call("/auth/passkey/register/options", { method: "POST", headers: bearer, body: { label: "Founder iPhone" } })).json();
  const reg = await call("/auth/passkey/register/verify", { method: "POST", headers: bearer, body: { challenge: opts.challenge, credentialId, publicKeySpki: spki, label: "Founder iPhone" } });
  assert.equal(reg.status, 201);

  const r = await call("/auth/passkey/credentials", { headers: bearer });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const body = await r.json();
  assert.deepEqual(body, { rp_id: "meridianlabs.cloud", credentials: [{ credentialId, publicKeySpki: spki, rpId: "meridianlabs.cloud" }] });
  assert.deepEqual(Object.keys(body.credentials[0]).sort(), ["credentialId", "publicKeySpki", "rpId"], "no sign count, label or private field leaks");
});
