// The founder's seal (idp#9141): only the founder's Face ID over the exact manifest mints a grant.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { BatchGrantDO } from "../src/index.mjs";
import { sealChallenge } from "../src/seal-founder.mjs";
import { liveStateWith, makeFounder } from "./founder-seal-key.mjs";

const NOW = Date.parse("2026-12-03T20:00:00Z");
const MANIFEST = {
  version: "idp-founder-approval-v1",
  requestedAt: "2026-12-03T19:59:00Z",
  baseSha: "a".repeat(40),
  contentSha256: "b".repeat(64),
  change: "Activate the website and Mumchimp deploy workflows",
  targets: [{ pr: 9119, head: "9".repeat(40) }],
};

function storage() {
  const map = new Map();
  const api = {
    async get(k) {
      return map.has(k) ? structuredClone(map.get(k)) : undefined;
    },
    async put(k, v) {
      map.set(k, structuredClone(v));
    },
    async transaction(fn) {
      return fn(api);
    },
  };
  return api;
}

function envWith(credentials) {
  const grants = new BatchGrantDO({ storage: storage() }, { __NOW_MS: () => NOW });
  return {
    LIVE_STATE_READ_TOKEN: "read-secret-test",
    LIVE_STATE_INGEST_TOKEN: "ingest-secret-test",
    LIVE_STATE: liveStateWith(credentials),
    BATCH_GRANTS: { idFromName: (n) => n, get: () => ({ fetch: (r) => grants.fetch(r) }) },
  };
}

const approve = (env, body) =>
  worker.fetch(
    new Request("https://live.meridianlabs.cloud/seal/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );

const base = { manifest: MANIFEST, enrollment_commit: "c".repeat(40), ttl_seconds: 300 };

test("the founder's Face ID over the exact change mints the grant, with no token at all", async () => {
  const founder = await makeFounder();
  const env = envWith([founder.credential]);
  const res = await approve(env, { ...base, founder_assertion: await founder.seal(MANIFEST) });
  assert.equal(res.status, 201, await res.clone().text());
  const body = await res.json();
  assert.equal(body.grant.challenge, await sealChallenge(MANIFEST));
  assert.equal(body.grant.targets["9119"].head, "9".repeat(40));
});

test("a CI token alone no longer mints a founder grant", async () => {
  const founder = await makeFounder();
  const env = envWith([founder.credential]);
  const res = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/auth/passkey/grant/mint", {
      method: "POST",
      headers: { authorization: "Bearer ingest-secret-test", "content-type": "application/json" },
      body: JSON.stringify(base),
    }),
    env,
  );
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /FOUNDER_SEAL_REQUIRED/);
});

test("a seal cannot be moved to another change", async () => {
  const founder = await makeFounder();
  const env = envWith([founder.credential]);
  const signedForOther = await founder.seal({ ...MANIFEST, targets: [{ pr: 9119, head: "8".repeat(40) }] });
  const res = await approve(env, { ...base, founder_assertion: signedForOther });
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /SEAL_CHALLENGE_MISMATCH/);
});

test("a forged signature, a stranger's key, or no Face ID check is refused", async () => {
  const founder = await makeFounder();
  const stranger = await makeFounder();
  const env = envWith([founder.credential]);
  for (const [why, assertion, want] of [
    ["tampered signature", await founder.seal(MANIFEST, { tamper: true }), /signature/],
    ["unenrolled key", await stranger.seal(MANIFEST), /not enrolled/],
    ["presence without Face ID", await founder.seal(MANIFEST, { flags: 0x01 }), /verification required/],
  ]) {
    const res = await approve(env, { ...base, founder_assertion: assertion });
    assert.equal(res.status, 403, why);
    assert.match((await res.json()).error, want, why);
  }
});

test("one seal mints once", async () => {
  const founder = await makeFounder();
  const env = envWith([founder.credential]);
  assert.equal((await approve(env, { ...base, founder_assertion: await founder.seal(MANIFEST) })).status, 201);
  const again = await approve(env, { ...base, founder_assertion: await founder.seal(MANIFEST) });
  assert.equal(again.status, 409);
});

test("with no Face ID enrolled, nothing can be sealed", async () => {
  const founder = await makeFounder();
  const res = await approve(envWith([]), { ...base, founder_assertion: await founder.seal(MANIFEST) });
  assert.equal(res.status, 404);
});

test("the page computes the same challenge the worker verifies, and is locked down", async () => {
  const res = await worker.fetch(new Request("https://live.meridianlabs.cloud/seal"), envWith([]));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const html = await res.text();
  const src = html.match(/function canonical\(m\) \{([\s\S]*?)\n\}/)[1];
  const canonical = new Function("m", src); // the page's own function, run here
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(MANIFEST)));
  const b64 = Buffer.from(digest).toString("base64url");
  assert.equal(b64, await sealChallenge(MANIFEST));
});
