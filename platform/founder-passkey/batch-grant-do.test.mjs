import test from "node:test";
import assert from "node:assert/strict";
import { BatchGrantDO } from "./batch-grant-do.mjs";

function makeDO(nowRef, envOverrides = {}) {
  const store = new Map();
  const state = {
    storage: {
      get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
      put: async (k, v) => {
        store.set(k, structuredClone(v));
      },
      transaction: async (fn) => fn(state.storage),
    },
  };
  return new BatchGrantDO(state, {
    BATCH_GRANT_BROKER_TOKEN: "broker-secret",
    __NOW_MS: () => nowRef.now,
    ...envOverrides,
  });
}

function makeManifest(nowMs, overrides = {}) {
  return {
    version: "idp-founder-approval-v1",
    requestedAt: new Date(nowMs).toISOString(),
    baseSha: "d825f9deed671111111111111111111111111111",
    contentSha256: "a".repeat(64),
    change: "Consolidated 4-PR workflow seal batch (#9052, #9060, #9067, #9069)",
    targets: [
      { pr: 9052, head: "83b7503986b91111111111111111111111111111" },
      { pr: 9060, head: "1111111111111111111111111111111111111111" },
      { pr: 9067, head: "67dde40f1efb2b5bae39de2708f6da189ec59ea2" },
      { pr: 9069, head: "f336f8b7866ea84c022e18221c0eca52fab737e1" },
    ],
    ...overrides,
  };
}

function authedPost(path, body, token = "broker-secret") {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return new Request(`https://passkey.meridianlabs.cloud${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

test("1-tap batch mint approves 4 pinned PRs and immediately revokes each target on first consumption", async () => {
  const clock = { now: Date.parse("2026-12-03T09:30:00.000Z") };
  const broker = makeDO(clock);
  const manifest = makeManifest(clock.now);

  // Unauthenticated broker call refused fail-closed
  const unauth = await broker.fetch(authedPost("/grant/mint", { manifest, enrollment_commit: "b".repeat(40) }, ""));
  assert.equal(unauth.status, 401);

  // Mint 4-PR batch with 10m TTL bound to QUAD agent
  const mintRes = await broker.fetch(
    authedPost("/grant/mint", {
      manifest,
      ttl_seconds: 600,
      enrollment_commit: "b".repeat(40),
      agent_quad_id: "quad-agent-1",
    }),
  );
  assert.equal(mintRes.status, 201);
  const { grant } = await mintRes.json();
  assert.equal(grant.mode, "broker-applies");
  assert.equal(grant.revoked, false);

  // Duplicate mint of same challenge refused (409)
  const dupMint = await broker.fetch(
    authedPost("/grant/mint", { manifest, ttl_seconds: 600, enrollment_commit: "b".repeat(40) }),
  );
  assert.equal(dupMint.status, 409);

  // Consume PR #9069 once -> 200 consumed & immediately revoked
  const c1 = await broker.fetch(
    authedPost("/grant/consume", {
      grant_id: grant.grant_id,
      pr: 9069,
      head: "f336f8b7866ea84c022e18221c0eca52fab737e1",
      live_github_head: "f336f8b7866ea84c022e18221c0eca52fab737e1",
      challenge: grant.challenge,
      agent_quad_id: "quad-agent-1",
    }),
  );
  assert.equal(c1.status, 200);
  const r1 = await c1.json();
  assert.equal(r1.consumed, true);
  assert.equal(r1.revoked_immediately, true);
  assert.equal(r1.batch_fully_revoked, false);
  assert.match(r1.receipt_sha256, /^[0-9a-f]{64}$/);

  // Immediate replay of PR #9069 MUST be refused (403 GRANT_ALREADY_CONSUMED)
  const replay = await broker.fetch(
    authedPost("/grant/consume", {
      grant_id: grant.grant_id,
      pr: 9069,
      head: "f336f8b7866ea84c022e18221c0eca52fab737e1",
      agent_quad_id: "quad-agent-1",
    }),
  );
  assert.equal(replay.status, 403);
  assert.equal((await replay.json()).error, "GRANT_ALREADY_CONSUMED");

  // Consume remaining 3 PRs -> final target flips batch_fully_revoked = true
  for (const t of manifest.targets.filter((x) => x.pr !== 9069)) {
    const res = await broker.fetch(
      authedPost("/grant/consume", {
        grant_id: grant.grant_id,
        pr: t.pr,
        head: t.head,
        agent_quad_id: "quad-agent-1",
      }),
    );
    assert.equal(res.status, 200);
  }
  const stRes = await broker.fetch(
    new Request(`https://passkey.meridianlabs.cloud/grant/status?grant_id=${grant.grant_id}`, {
      headers: { authorization: "Bearer broker-secret" },
    }),
  );
  const st = await stRes.json();
  assert.equal(st.grant.revoked, true);
});

test("negative controls: refuses TTL > 10m, expired grant, wrong head SHA, wrong QUAD agent, and kill-switch revoke", async () => {
  const clock = { now: Date.parse("2026-12-03T09:30:00.000Z") };
  const broker = makeDO(clock);
  const manifest = makeManifest(clock.now);

  // TTL > 600s refused
  const badTtl = await broker.fetch(
    authedPost("/grant/mint", { manifest, ttl_seconds: 900, enrollment_commit: "b".repeat(40) }),
  );
  assert.equal(badTtl.status, 422);

  // Valid 300s grant
  const mintRes = await broker.fetch(
    authedPost("/grant/mint", {
      manifest,
      ttl_seconds: 300,
      enrollment_commit: "b".repeat(40),
      agent_quad_id: "quad-owner",
    }),
  );
  const { grant } = await mintRes.json();

  // Wrong QUAD agent refused
  const wrongAgent = await broker.fetch(
    authedPost("/grant/consume", {
      grant_id: grant.grant_id,
      pr: 9067,
      head: "67dde40f1efb2b5bae39de2708f6da189ec59ea2",
      agent_quad_id: "quad-impostor",
    }),
  );
  assert.equal(wrongAgent.status, 403);
  assert.equal((await wrongAgent.json()).error, "GRANT_AGENT_MISMATCH");

  // Wrong head SHA refused
  const wrongHead = await broker.fetch(
    authedPost("/grant/consume", {
      grant_id: grant.grant_id,
      pr: 9067,
      head: "f".repeat(40),
      agent_quad_id: "quad-owner",
    }),
  );
  assert.equal(wrongHead.status, 403);
  assert.equal((await wrongHead.json()).error, "GRANT_TARGET_MISMATCH");

  // Advance clock past 300s TTL -> GRANT_EXPIRED
  clock.now += 301_000;
  const expired = await broker.fetch(
    authedPost("/grant/consume", {
      grant_id: grant.grant_id,
      pr: 9067,
      head: "67dde40f1efb2b5bae39de2708f6da189ec59ea2",
      agent_quad_id: "quad-owner",
    }),
  );
  assert.equal(expired.status, 403);
  assert.equal((await expired.json()).error, "GRANT_EXPIRED");

  // Explicit founder kill-switch revoke immediately blocks unconsumed grant
  const m2 = makeManifest(clock.now, { contentSha256: "c".repeat(64) });
  const mint2 = await broker.fetch(
    authedPost("/grant/mint", { manifest: m2, ttl_seconds: 300, enrollment_commit: "b".repeat(40) }),
  );
  const g2 = (await mint2.json()).grant;
  const rev = await broker.fetch(authedPost("/grant/revoke", { grant_id: g2.grant_id }));
  assert.equal(rev.status, 200);
  const afterRev = await broker.fetch(
    authedPost("/grant/consume", { grant_id: g2.grant_id, pr: 9067, head: "67dde40f1efb2b5bae39de2708f6da189ec59ea2" }),
  );
  assert.equal(afterRev.status, 403);
  assert.equal((await afterRev.json()).error, "GRANT_REVOKED");
});
