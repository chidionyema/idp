// idp#9221: the founder's Face ID grant is found by the pull request and head it approves, through
// the live-state route the control-primitive freeze calls, and only with the read token.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { BatchGrantDO } from "../../founder-passkey/batch-grant-do.mjs";

const HEAD = "c".repeat(40);

function rig() {
  const m = new Map();
  const storage = { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)), transaction: async (fn) => fn(storage) };
  const grants = new BatchGrantDO({ storage }, {});
  const env = {
    BATCH_GRANTS: { idFromName: (n) => n, get: () => ({ fetch: (r) => grants.fetch(r) }) },
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("{}") }) },
    LIVE_STATE_READ_TOKEN: "r", LIVE_STATE_INGEST_TOKEN: "i",
  };
  return { env, grants };
}

test("the freeze finds the founder's grant by {pr, head}; a moved head and no token find nothing", async () => {
  const { env, grants } = rig();
  const manifest = {
    version: "idp-founder-approval-v1", requestedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    baseSha: "a".repeat(40), contentSha256: "b".repeat(64), change: "workflow controls", targets: [{ pr: 9221, head: HEAD }],
  };
  const minted = await grants.fetch(new Request("https://g/grant/mint", { method: "POST", body: JSON.stringify({ manifest, enrollment_commit: "a".repeat(40), ttl_seconds: 600, sealed_by: "cred-1" }) }));
  assert.equal(minted.status, 201);
  const get = (q, auth = "Bearer r") => worker.fetch(new Request(`https://live.meridianlabs.cloud/auth/passkey/grant/status?${q}`, { headers: auth ? { authorization: auth } : {} }), env);
  const ok = await get(`pr=9221&head=${HEAD}`);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.grant.sealed_by, "cred-1");
  assert.equal(body.grant.targets["9221"].head, HEAD);
  assert.equal((await get(`pr=9221&head=${"d".repeat(40)}`)).status, 404);
  assert.equal((await get(`pr=9221&head=${HEAD}`, "")).status, 401);
});
