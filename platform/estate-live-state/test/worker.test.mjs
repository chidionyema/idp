// Falsifiers for the worker and the Durable Object, run against an in-memory storage double.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { fold, snapshotHash } from "../src/fold.mjs";

function memoryState() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async transaction(fn) {
      const snapshot = new Map(m);
      try {
        return await fn(storage);
      } catch (e) {
        m.clear();
        for (const [k, v] of snapshot) m.set(k, v);
        throw e;
      }
    },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  return { storage, getWebSockets: () => [], acceptWebSocket() {}, _m: m };
}

function rig(secrets = {}) {
  // `in`, not a default parameter: passing read: undefined must mean "not provisioned".
  const read = "read" in secrets ? secrets.read : "r-secret";
  const ingest = "ingest" in secrets ? secrets.ingest : "i-secret";
  const obj = new EstateLiveStateDO(memoryState(), {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: read,
    LIVE_STATE_INGEST_TOKEN: ingest,
    COMMIT_SHA: "abc123",
  };
  const call = (path, { method = "GET", token, body } = {}) =>
    worker.fetch(
      new Request(`https://x${path}`, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { call, obj };
}

const good = (subject, over = {}) => ({ source: "sweep", kind: "optimus", subject, status: "DIRECT", value: 1, interval_s: 900, ...over });

test("/health needs no secret and reports the deployed sha", async () => {
  const { call } = rig();
  const r = await call("/health");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, schema: "estate-live-state.v1", zone: null, commit_sha: "abc123" });
});

test("auth fails closed: wrong token 401, no token 401, unprovisioned secret 503, read token cannot write", async () => {
  const { call } = rig();
  assert.equal((await call("/snapshot")).status, 401);
  assert.equal((await call("/snapshot", { token: "nope" })).status, 401);
  assert.equal((await call("/append", { method: "POST", token: "r-secret", body: good("a") })).status, 401, "a read token must not write");
  assert.equal((await call("/snapshot", { token: "i-secret" })).status, 401, "an ingest token must not read");
  const open = rig({ read: undefined, ingest: "" });
  assert.equal((await open.call("/snapshot", { token: "" })).status, 503, "missing secret refuses everyone, empty token included");
  assert.equal((await open.call("/append", { method: "POST", body: good("a") })).status, 503);
});

test("append then snapshot: the served hash is the hash of the fold, and 0 stays 0", async () => {
  const { call, obj } = rig();
  const w = await call("/append", { method: "POST", token: "i-secret", body: [good("a", { value: 0 }), good("b", { status: "BLIND", value: null, reason: "no producer" })] });
  assert.equal(w.status, 200);
  assert.deepEqual(await w.json(), { accepted: 2, seq: 2 });
  const snap = await (await call("/snapshot", { token: "r-secret" })).json();
  assert.equal(snap.subjects["optimus:a"].value, 0);
  assert.equal(snap.subjects["optimus:b"].status, "BLIND");
  const stored = [...(await obj.state.storage.list({ prefix: "k:" })).values()];
  assert.equal(snap.hash, await snapshotHash(fold(stored, Date.parse(snap.as_of) || Date.now())));
});

test("a batch with one bad event lands nothing", async () => {
  const { call } = rig();
  const r = await call("/append", { method: "POST", token: "i-secret", body: [good("a"), good("b", { value: undefined })] });
  assert.equal(r.status, 422);
  assert.deepEqual((await r.json()).refused.map((x) => x.i), [1]);
  const snap = await (await call("/snapshot", { token: "r-secret" })).json();
  assert.deepEqual(Object.keys(snap.subjects), [], "good event in a refused batch must not land");
});

test("producer silence flips to BLIND on the next read", async () => {
  const { call } = rig();
  await call("/append", { method: "POST", token: "i-secret", body: good("old", { ts: Date.now() - 10_000, interval_s: 1 }) });
  const snap = await (await call("/snapshot", { token: "r-secret" })).json();
  assert.equal(snap.subjects["optimus:old"].status, "BLIND");
  assert.match(snap.subjects["optimus:old"].reason, /^stale:/);
});

test("bad JSON and oversize batches are 400, unknown paths 404", async () => {
  const { call } = rig();
  const bad = await worker.fetch(new Request("https://x/append", { method: "POST", headers: { authorization: "Bearer i-secret" }, body: "{" }), {
    LIVE_STATE: { idFromName: () => "e", get: () => ({ fetch: (req) => new EstateLiveStateDO(memoryState(), {}).fetch(req) }) },
    LIVE_STATE_INGEST_TOKEN: "i-secret",
  });
  assert.equal(bad.status, 400);
  const big = await call("/append", { method: "POST", token: "i-secret", body: Array.from({ length: 101 }, (_, i) => good(`s${i}`)) });
  assert.equal(big.status, 400);
  assert.equal((await call("/nope")).status, 404);
});

test("isolated staging admits only its dedicated probe and keeps production doors closed",async()=>{
 const obj=new EstateLiveStateDO(memoryState(),{});
 const sha="a".repeat(40);
 const env={DEPLOYMENT_RING:"staging",COMMIT_SHA:sha,STAGING_PROBE_TOKEN:"staging-secret",LIVE_STATE:{idFromName:n=>n,get:()=>({fetch:req=>obj.fetch(req)})}};
 const call=(path,method="GET",token)=>worker.fetch(new Request("https://staging.example"+path,{method,headers:token?{authorization:"Bearer "+token}:{}}),env);
 assert.equal((await call("/health")).status,200);
 for(const path of ["/","/v1/mcp","/append","/api/instructions/telegram","/snapshot","/auth/session","/ws"])assert.equal((await call(path,"POST","staging-secret")).status,403,path);
 assert.equal((await call("/api/staging/probe","POST")).status,401);
 assert.equal((await call("/api/staging/probe","POST","production-secret")).status,401);
 const result=await call("/api/staging/probe","POST","staging-secret");
 assert.equal(result.status,200);assert.equal((await result.json()).observed_value,sha);
 assert.equal((await call("/api/staging/probe","GET","staging-secret")).status,200);
 assert.equal((await worker.fetch(new Request("https://staging.example/health"),{...env,LIVE_STATE_INGEST_TOKEN:"unexpected"})).status,503);
 let work=0;await worker.scheduled({},env,{waitUntil:()=>work++});assert.equal(work,0);
});

test("founder registration preserves invitation on expired challenge; commits once and rejects replay", async () => {
  const { call, obj } = rig();
  const internal = (path, body) => obj.fetch(new Request("https://live-state" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  }));
  const { invite } = await (await internal("/passkey/invite", {})).json();
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", key.publicKey));
  const publicKeySpki = btoa(String.fromCharCode(...spki)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const expired = await (await call("/auth/passkey/register/options", { method: "POST", body: { invite } })).json();
  assert.ok(expired.challenge);
  const rec = await obj.state.storage.get("pk_ch:" + expired.challenge);
  await obj.state.storage.put("pk_ch:" + expired.challenge, { ...rec, expires_at: Date.now() - 1000 });
  const registration = { invite, credentialId: "test-credential", publicKeySpki, challenge: expired.challenge };
  assert.equal((await call("/auth/passkey/register/verify", { method: "POST", body: registration })).status, 401);
  assert.equal((await internal("/passkey/invite/check", { invite })).status, 200);
  assert.equal((await call("/passkey/register-atomic", { method: "POST", body: registration })).status, 404);
  const fresh = await (await call("/auth/passkey/register/options", { method: "POST", body: { invite } })).json();
  assert.ok(fresh.challenge);
  const valid = { ...registration, challenge: fresh.challenge };
  const enrolled = await call("/auth/passkey/register/verify", { method: "POST", body: valid });
  assert.equal(enrolled.status, 201);
  assert.ok(enrolled.headers.get("set-cookie"));
  assert.equal((await internal("/passkey/invite/check", { invite })).status, 401);
  assert.equal((await call("/auth/passkey/register/verify", { method: "POST", body: valid })).status, 401);
  const credentials = await (await obj.fetch(new Request("https://live-state/passkey/credentials"))).json();
  assert.equal(credentials.credentials.length, 1);
});
