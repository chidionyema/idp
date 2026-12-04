import test from "node:test";
import assert from "node:assert/strict";
import worker, { BatchGrantDO } from "../src/index.mjs";
import { liveStateWith, makeFounder } from "./founder-seal-key.mjs";

function makeMemoryStorage() {
  const map = new Map();
  const api = {
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : undefined;
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
    async transaction(fn) {
      return fn(api);
    },
  };
  return api;
}

function makeEnv(overrides = {}) {
  const storage = makeMemoryStorage();
  const doEnv = { __NOW_MS: () => 1_796_294_400_000, ...overrides.doEnv };
  const instance = new BatchGrantDO({ storage }, doEnv);
  return {
    COMMIT_SHA: "test-sha",
    DEPLOYMENT_ZONE: "zone-b-cloudflare-edge",
    LIVE_STATE_READ_TOKEN: "read-secret-test",
    LIVE_STATE_INGEST_TOKEN: "ingest-secret-test",
    LIVE_STATE: {
      idFromName: (n) => n,
      get: () => ({ fetch: async () => new Response("{}", { status: 200 }) }),
    },
    BATCH_GRANTS: {
      idFromName: (n) => n,
      get: () => ({ fetch: (req) => instance.fetch(req) }),
    },
    ...overrides,
  };
}

const SAMPLE_MANIFEST = {
  version: "idp-founder-approval-v1",
  requestedAt: "2026-12-03T10:40:00Z",
  baseSha: "a".repeat(40),
  contentSha256: "b".repeat(64),
  change: "D1 batch operational workflow approval",
  targets: [
    { pr: 9067, head: "1".repeat(40) },
    { pr: 9069, head: "2".repeat(40) },
  ],
};

test("batch grant routes fail closed on missing auth and missing binding", async () => {
  const env = makeEnv();
  for (const [method, path] of [
    ["POST", "/auth/passkey/grant/mint"],
    ["POST", "/auth/passkey/grant/consume"],
    ["POST", "/auth/passkey/grant/revoke"],
    ["GET", "/auth/passkey/grant/status?grant_id=bg-1234"],
  ]) {
    const res = await worker.fetch(new Request(`https://live.meridianlabs.cloud${path}`, { method }), env);
    assert.equal(res.status, 401, `${method} ${path} must refuse unauthenticated caller`);
  }

  const noBindingEnv = makeEnv({ BATCH_GRANTS: undefined });
  const res503 = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/auth/passkey/grant/mint", {
      method: "POST",
      headers: {
        authorization: "Bearer ingest-secret-test",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    }),
    noBindingEnv,
  );
  assert.equal(res503.status, 503);
});

test("batch grant routes mint, inspect, atomically consume once with immediate revocation, and refuse replay", async () => {
  // idp#9141: a grant is minted only with the founder's Face ID over this exact manifest.
  const founder = await makeFounder();
  const env = makeEnv({ LIVE_STATE: liveStateWith([founder.credential]) });
  const ingestHeaders = {
    authorization: "Bearer ingest-secret-test",
    "content-type": "application/json",
  };

  const mintRes = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/auth/passkey/grant/mint", {
      method: "POST",
      headers: ingestHeaders,
      body: JSON.stringify({
        manifest: SAMPLE_MANIFEST,
        ttl_seconds: 300,
        enrollment_commit: "c".repeat(40),
        agent_quad_id: "quad-agent-1",
        founder_assertion: await founder.seal(SAMPLE_MANIFEST),
      }),
    }),
    env,
  );
  assert.equal(mintRes.status, 201);
  const minted = await mintRes.json();
  assert.equal(minted.ok, true);
  assert.equal(minted.grant.mode, "broker-applies");
  const grantId = minted.grant.grant_id;

  const statusRes = await worker.fetch(
    new Request(`https://live.meridianlabs.cloud/auth/passkey/grant/status?grant_id=${grantId}`, {
      method: "GET",
      headers: { authorization: "Bearer read-secret-test" },
    }),
    env,
  );
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.grant.targets["9069"].consumed, false);

  const consumeRes = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/auth/passkey/grant/consume", {
      method: "POST",
      headers: ingestHeaders,
      body: JSON.stringify({
        grant_id: grantId,
        pr: 9069,
        head: "2".repeat(40),
        live_github_head: "2".repeat(40),
        challenge: minted.grant.challenge,
        agent_quad_id: "quad-agent-1",
      }),
    }),
    env,
  );
  assert.equal(consumeRes.status, 200);
  const consumed = await consumeRes.json();
  assert.equal(consumed.consumed, true);
  assert.equal(consumed.revoked_immediately, true);
  assert.match(consumed.receipt_sha256, /^[0-9a-f]{64}$/);

  const replayRes = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/auth/passkey/grant/consume", {
      method: "POST",
      headers: ingestHeaders,
      body: JSON.stringify({
        grant_id: grantId,
        pr: 9069,
        head: "2".repeat(40),
        live_github_head: "2".repeat(40),
        challenge: minted.grant.challenge,
        agent_quad_id: "quad-agent-1",
      }),
    }),
    env,
  );
  assert.equal(replayRes.status, 403);
  const replay = await replayRes.json();
  assert.equal(replay.error, "GRANT_ALREADY_CONSUMED");

  const revokeRes = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/auth/passkey/grant/revoke", {
      method: "POST",
      headers: ingestHeaders,
      body: JSON.stringify({ grant_id: grantId, reason: "founder_cancel" }),
    }),
    env,
  );
  assert.equal(revokeRes.status, 200);
  const revoked = await revokeRes.json();
  assert.equal(revoked.revoked, true);
});
