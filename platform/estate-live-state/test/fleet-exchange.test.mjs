// BDD acceptance for one verified fleet exchange (idp#7481 E1-E4).
//
// AC-X1 Ask: only a signed caller may ask (founder passkey session or main-branch OIDC); the request
//       is durable (BROKER_PERSISTED) before it is delivered, and survives a failed delivery.
// AC-X2 OIDC: signature, issuer, audience, expiry, repository and main-branch workflow are all checked.
// AC-X3 Happy path: founder -> worker -> observer, three distinct identities, VERIFIED, mirrored live.
// AC-X4 Separation: roles cannot be swapped and a body cannot claim an identity.
// AC-X5 A wrong answer is VERIFY_FAILED, never verified.
// AC-X6 Break and recover: worker offline, redelivered by the edge clock, one logical result,
//       duplicates counted not applied, outage measured, zero founder actions.
// AC-X7 A lapsed lease is redelivered; after MAX_ATTEMPTS the request is EXPIRED, loudly.
// AC-X8 The GitHub App dispatcher signs, caches its token and sends repository_dispatch.
// AC-X9 wrangler.toml declares the binding, the v4 migration and the edge clock.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { FleetExchangeDO, MAX_ATTEMPTS, LEASE_MS, DELIVER_TIMEOUT_MS } from "../src/fleet-exchange-do.mjs";
import { githubDispatcher } from "../src/github-dispatch.mjs";
import { GITHUB_OIDC_ISSUER, OIDC_AUDIENCE } from "../src/oidc.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = "chidionyema/idp";
const WORKER = `${REPO}/.github/workflows/fleet-exchange-worker.yml@refs/heads/main`;
const OBSERVER = `${REPO}/.github/workflows/fleet-exchange-observer.yml@refs/heads/main`;
const ASKER = `${REPO}/.github/workflows/fleet-exchange-canary.yml@refs/heads/main`;
const COMMIT = "a".repeat(40);
const SHA = "b".repeat(64);
const READ = "r-secret";

const b64u = (bytes) => Buffer.from(bytes).toString("base64url");
const b64uJson = (o) => b64u(Buffer.from(JSON.stringify(o)));

function makeStorage() {
  const m = new Map();
  const storage = {
    async get(k) { return structuredClone(m.get(k)); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)]));
    },
    async transaction(fn) { return fn(storage); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  return { storage, m };
}

async function oidcKit() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const kid = "k1";
  const jwks = { async key(k) { if (k !== kid) throw new Error(`unknown kid ${k}`); return { ...jwk, kid }; } };
  async function token(claims = {}, { keyPair = pair, header = { alg: "RS256", kid } } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const body = { iss: GITHUB_OIDC_ISSUER, aud: OIDC_AUDIENCE, exp: now + 300, nbf: now - 5, repository: REPO, run_id: "77", sha: COMMIT, ...claims };
    const input = `${b64uJson(header)}.${b64uJson(body)}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, new TextEncoder().encode(input));
    return `${input}.${b64u(new Uint8Array(sig))}`;
  }
  return { jwks, token, pair };
}

async function founderCookie() {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(READ), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("estate-live-state:aei-session:v1"));
  return `aei_session=${Buffer.from(sig).toString("hex")}`;
}

function makeRig({ jwks, dispatch }) {
  let clock = Date.now();
  const now = () => clock;
  const live = new EstateLiveStateDO({ storage: makeStorage().storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
  const liveNs = { idFromName: (n) => n, get: () => ({ fetch: (req) => live.fetch(req) }) };
  const sent = [];
  const fx = new FleetExchangeDO(makeStorage(), {
    LIVE_STATE: liveNs,
    __now: now,
    __dispatch: async (eventType, payload) => {
      sent.push({ eventType, payload });
      return dispatch(eventType, payload);
    },
  });
  const env = {
    LIVE_STATE: liveNs,
    FLEET_EXCHANGE: { idFromName: (n) => n, get: () => ({ fetch: (req) => fx.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: READ,
    LIVE_STATE_INGEST_TOKEN: "i-secret",
    __jwks: jwks,
  };
  const call = (p, { method = "POST", body, bearer, cookie } = {}) => {
    const headers = { "content-type": "application/json" };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (cookie) headers.cookie = cookie;
    return worker.fetch(new Request(`https://live.meridianlabs.cloud${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  };
  return { call, sent, live, advance: (ms) => { clock += ms; }, env };
}

const QUESTION = { kind: "workflow-at-main", path: ".github/workflows/ci.yml" };
const answer = (extra = {}) => ({ commit: COMMIT, path: QUESTION.path, sha256: SHA, name: "ci", ...extra });

test("AC-X1 an unsigned caller cannot ask; the request is durable before delivery and survives a failed one", async () => {
  const k = await oidcKit();
  const rig = makeRig({ jwks: k.jwks, dispatch: async () => ({ ok: false, error: "worker offline" }) });
  assert.equal((await rig.call("/exchange/ask", { body: { question: QUESTION } })).status, 401);
  assert.equal((await rig.call("/exchange/ask", { body: { question: QUESTION }, bearer: "i-secret" })).status, 401, "the shared ingest token is not an identity");
  const res = await rig.call("/exchange/ask", { body: { question: QUESTION }, cookie: await founderCookie() });
  assert.equal(res.status, 201);
  const { id, state } = await res.json();
  assert.equal(state, "WAITING");
  const list = await (await rig.call("/exchange", { method: "GET", cookie: await founderCookie() })).json();
  const item = list.items.find((i) => i.id === id);
  assert.deepEqual(item.receipts.map((r) => r.stage), ["AUTHENTICATED", "BROKER_PERSISTED", "DELIVERY_FAILED"]);
  assert.equal(item.asked_by, "founder:passkey");
  assert.equal(item.headline, "Waiting for the agent");
  assert.equal((await rig.call("/exchange/ask", { body: { question: { kind: "rm", path: "/" } }, cookie: await founderCookie() })).status, 422);
});

test("AC-X2 OIDC tokens are checked for signature, issuer, audience, expiry, repository and main branch", async () => {
  const k = await oidcKit();
  const rig = makeRig({ jwks: k.jwks, dispatch: async () => ({ ok: true }) });
  const other = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const cases = [
    [await k.token({ job_workflow_ref: ASKER }, { keyPair: other }), "OIDC_SIGNATURE"],
    [await k.token({ job_workflow_ref: ASKER, iss: "https://evil.example" }), "OIDC_ISSUER"],
    [await k.token({ job_workflow_ref: ASKER, aud: "https://elsewhere" }), "OIDC_AUDIENCE"],
    [await k.token({ job_workflow_ref: ASKER, exp: Math.floor(Date.now() / 1000) - 3600 }), "OIDC_EXPIRED"],
    [await k.token({ job_workflow_ref: ASKER, repository: "someone/fork" }), "OIDC_REPOSITORY"],
    [await k.token({ job_workflow_ref: `${REPO}/.github/workflows/fleet-exchange-worker.yml@refs/heads/lane/x` }), "OIDC_WORKFLOW_NOT_ON_MAIN"],
    [await k.token({ job_workflow_ref: ASKER }, { header: { alg: "RS256", kid: "nope" } }), "OIDC_JWKS: unknown kid nope"],
    [await k.token({ job_workflow_ref: ASKER }, { header: { alg: "none", kid: "k1" } }), "OIDC_ALG"],
  ];
  for (const [tok, error] of cases) {
    const res = await rig.call("/exchange/ask", { body: { question: QUESTION }, bearer: tok });
    assert.equal(res.status, 401, error);
    assert.equal((await res.json()).error, error);
  }
  const ok = await rig.call("/exchange/ask", { body: { question: QUESTION }, bearer: await k.token({ job_workflow_ref: ASKER }) });
  assert.equal(ok.status, 201, "a main-branch workflow that is neither worker nor observer may ask");
});

test("AC-X3 founder -> worker -> observer: three identities, VERIFIED, mirrored into the live state", async () => {
  const k = await oidcKit();
  const rig = makeRig({ jwks: k.jwks, dispatch: async () => ({ ok: true }) });
  const asked = await (await rig.call("/exchange/ask", { body: { question: QUESTION }, cookie: await founderCookie() })).json();
  assert.equal(asked.state, "DELIVERED");
  assert.equal(rig.sent[0].eventType, "fleet-exchange-ask");
  assert.equal(rig.sent[0].payload.request_id, asked.id);
  assert.equal(rig.sent[0].payload.digest, asked.digest);

  const w = await k.token({ job_workflow_ref: WORKER, run_id: "101" });
  rig.advance(9_000);
  const claimed = await rig.call("/exchange/claim", { body: { id: asked.id }, bearer: w });
  assert.equal(claimed.status, 200);
  const claimedBody = await claimed.json();
  assert.deepEqual(claimedBody.question, QUESTION);
  rig.advance(12_000);
  assert.equal((await rig.call("/exchange/result", { body: { id: asked.id, fence: claimedBody.fence, answer: answer() }, bearer: w })).status, 200);
  assert.equal(rig.sent[1].eventType, "fleet-exchange-verify");
  assert.equal(rig.sent[1].payload.commit, COMMIT, "the observer is told which commit to read, not what to find");
  assert.equal(rig.sent[1].payload.sha256, undefined);

  const o = await k.token({ job_workflow_ref: OBSERVER, run_id: "202" });
  rig.advance(20_000);
  const verified = await rig.call("/exchange/verify", { body: { id: asked.id, observed: { commit: COMMIT, path: QUESTION.path, sha256: SHA } }, bearer: o });
  assert.equal(verified.status, 200);

  const item = (await (await rig.call("/exchange", { method: "GET", cookie: await founderCookie() })).json()).items[0];
  assert.equal(item.state, "VERIFIED");
  assert.equal(item.headline, "Answer verified");
  assert.deepEqual(
    [item.asked_by, item.answered_by, item.checked_by],
    ["founder:passkey", `gha:${REPO}/.github/workflows/fleet-exchange-worker.yml`, `gha:${REPO}/.github/workflows/fleet-exchange-observer.yml`],
  );
  assert.equal(new Set([item.asked_by, item.answered_by, item.checked_by]).size, 3);
  assert.deepEqual(item.elapsed_ms, { delivered: 0, answered: 21_000, verified: 41_000 });
  assert.deepEqual(
    item.receipts.map((r) => r.stage),
    ["AUTHENTICATED", "BROKER_PERSISTED", "DELIVERED", "CLAIMED", "RESULT_RECORDED", "OBSERVER_DELIVERED", "INDEPENDENT_EFFECT_VERIFIED"],
  );
  const snap = await (await rig.live.fetch(new Request("https://live-state/snapshot"))).json();
  const mirrored = JSON.stringify(snap);
  assert.match(mirrored, new RegExp(`fleet-exchange:${asked.id}`));
  assert.match(mirrored, /"state":"VERIFIED"/);
});

test("AC-X4 roles cannot be swapped and a body cannot name its own identity", async () => {
  const k = await oidcKit();
  const rig = makeRig({ jwks: k.jwks, dispatch: async () => ({ ok: true }) });
  const w = await k.token({ job_workflow_ref: WORKER });
  const o = await k.token({ job_workflow_ref: OBSERVER });
  assert.equal((await rig.call("/exchange/ask", { body: { question: QUESTION }, bearer: w })).status, 403, "the worker cannot ask");
  const { id } = await (await rig.call("/exchange/ask", { body: { question: QUESTION }, cookie: await founderCookie() })).json();
  assert.equal((await rig.call("/exchange/claim", { body: { id }, bearer: o })).status, 403, "the observer cannot claim");
  const spoof = await rig.call("/exchange/claim", { body: { id, identity: `gha:${REPO}/.github/workflows/fleet-exchange-worker.yml` }, cookie: await founderCookie() });
  assert.equal(spoof.status, 403, "a founder session naming the worker in the body is still the founder");
  const c4 = await rig.call("/exchange/claim", { body: { id }, bearer: w });
  assert.equal(c4.status, 200);
  const { fence } = await c4.json();
  assert.equal((await rig.call("/exchange/result", { body: { id, fence, answer: answer() }, bearer: w })).status, 200);
  assert.equal((await rig.call("/exchange/verify", { body: { id, observed: { commit: COMMIT, path: QUESTION.path, sha256: SHA } }, bearer: w })).status, 403, "the worker cannot verify itself");
  assert.equal((await rig.call("/exchange/result", { body: { id, answer: answer({ commit: "zz" }) }, bearer: w })).status, 409);
});

test("AC-X5 an answer the observer cannot reproduce is VERIFY_FAILED", async () => {
  const k = await oidcKit();
  const rig = makeRig({ jwks: k.jwks, dispatch: async () => ({ ok: true }) });
  const w = await k.token({ job_workflow_ref: WORKER });
  const o = await k.token({ job_workflow_ref: OBSERVER });
  const { id } = await (await rig.call("/exchange/ask", { body: { question: QUESTION }, cookie: await founderCookie() })).json();
  const { fence } = await (await rig.call("/exchange/claim", { body: { id }, bearer: w })).json();
  assert.equal((await rig.call("/exchange/result", { body: { id, fence, answer: answer({ sha256: "nothex" }) }, bearer: w })).status, 422);
  await rig.call("/exchange/result", { body: { id, fence, answer: answer() }, bearer: w });
  const res = await rig.call("/exchange/verify", { body: { id, observed: { commit: COMMIT, path: QUESTION.path, sha256: "c".repeat(64) } }, bearer: o });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).state, "VERIFY_FAILED");
  const item = (await (await rig.call("/exchange", { method: "GET", cookie: await founderCookie() })).json()).items[0];
  assert.equal(item.headline, "Answer did not check out");
});

test("AC-X6 worker offline, edge clock redelivers, one logical result, duplicates counted, outage measured", async () => {
  const k = await oidcKit();
  let online = false;
  const rig = makeRig({ jwks: k.jwks, dispatch: async () => (online ? { ok: true } : { ok: false, error: "worker offline" }) });
  const w = await k.token({ job_workflow_ref: WORKER });
  const o = await k.token({ job_workflow_ref: OBSERVER });
  const { id } = await (await rig.call("/exchange/ask", { body: { question: QUESTION }, cookie: await founderCookie() })).json();
  rig.advance(60_000);
  await worker.scheduled({}, rig.env, { waitUntil: (p) => p });
  await new Promise((r) => setImmediate(r));
  online = true;
  rig.advance(60_000);
  const x = rig.env.FLEET_EXCHANGE.get("fleet-exchange");
  await (await x.fetch(new Request("https://fleet-exchange/tick", { method: "POST" }))).json();
  rig.advance(30_000);
  const c6 = await rig.call("/exchange/claim", { body: { id }, bearer: w });
  assert.equal(c6.status, 200);
  const { fence } = await c6.json();
  assert.equal((await rig.call("/exchange/claim", { body: { id }, bearer: w })).status, 409, "a second claim inside the lease is refused");
  assert.equal((await rig.call("/exchange/result", { body: { id, fence, answer: answer() }, bearer: w })).status, 200);
  assert.equal((await rig.call("/exchange/result", { body: { id, fence, answer: answer() }, bearer: w })).status, 409, "the duplicate answer is not applied");
  assert.equal((await rig.call("/exchange/verify", { body: { id, observed: { commit: COMMIT, path: QUESTION.path, sha256: SHA } }, bearer: o })).status, 200);
  assert.equal((await rig.call("/exchange/verify", { body: { id, observed: { commit: COMMIT, path: QUESTION.path, sha256: SHA } }, bearer: o })).status, 409);
  const item = (await (await rig.call("/exchange", { method: "GET", cookie: await founderCookie() })).json()).items[0];
  assert.equal(item.state, "VERIFIED");
  assert.equal(item.headline, "Answer verified after recovery");
  assert.equal(item.duplicates, 1);
  assert.ok(item.redeliveries >= 1);
  assert.equal(item.outage_ms, 150_000, "from the first failed delivery to the claim");
  assert.equal(item.receipts.filter((r) => r.stage === "RESULT_RECORDED").length, 1, "one logical result");
  assert.ok(item.receipts.every((r) => r.by !== "founder:passkey" || r.stage === "AUTHENTICATED"), "zero founder actions after the ask");
});

test("AC-X7 a lapsed lease is redelivered, and after MAX_ATTEMPTS the request is EXPIRED", async () => {
  const k = await oidcKit();
  const rig = makeRig({ jwks: k.jwks, dispatch: async () => ({ ok: true }) });
  const w = await k.token({ job_workflow_ref: WORKER });
  const { id } = await (await rig.call("/exchange/ask", { body: { question: QUESTION }, cookie: await founderCookie() })).json();
  await rig.call("/exchange/claim", { body: { id }, bearer: w });
  const x = rig.env.FLEET_EXCHANGE.get("fleet-exchange");
  rig.advance(LEASE_MS + 1);
  const t1 = await (await x.fetch(new Request("https://fleet-exchange/tick", { method: "POST" }))).json();
  assert.deepEqual(t1.touched, [{ id, state: "DELIVERED" }]);
  for (let i = 0; i < MAX_ATTEMPTS + 1; i++) {
    rig.advance(DELIVER_TIMEOUT_MS + 1);
    await x.fetch(new Request("https://fleet-exchange/tick", { method: "POST" }));
  }
  const item = (await (await rig.call("/exchange", { method: "GET", cookie: await founderCookie() })).json()).items[0];
  assert.equal(item.state, "EXPIRED");
  assert.equal(item.headline, "No agent answered");
  assert.equal(item.receipts.filter((r) => r.stage === "DELIVERED" || r.stage === "REDELIVERED").length, MAX_ATTEMPTS);
});

test("AC-X8 the GitHub App dispatcher signs once, caches its token and sends repository_dispatch", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----\n`;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : null, auth: init.headers?.Authorization });
    if (url.endsWith("/installation")) return new Response(JSON.stringify({ id: 42 }), { status: 200 });
    if (url.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "inst-tok", expires_at: new Date(Date.now() + 3600e3).toISOString() }), { status: 201 });
    if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
    return new Response("{}", { status: 404 });
  };
  assert.equal(githubDispatcher({ repo: REPO, appId: "", privateKeyPem: pem }), null, "unprovisioned is null, never a fake success");
  const d = githubDispatcher({ repo: REPO, appId: "123", privateKeyPem: pem, fetchImpl });
  assert.deepEqual(await d("fleet-exchange-ask", { request_id: "fx-1" }), { ok: true });
  assert.deepEqual(await d("fleet-exchange-verify", { request_id: "fx-1" }), { ok: true });
  assert.equal(calls.filter((c) => c.url.endsWith("/access_tokens")).length, 1, "one token for both dispatches");
  const dispatches = calls.filter((c) => c.url.endsWith("/dispatches"));
  assert.deepEqual(dispatches.map((c) => c.body.event_type), ["fleet-exchange-ask", "fleet-exchange-verify"]);
  assert.ok(dispatches.every((c) => c.auth === "Bearer inst-tok"));
  const jwt = calls[0].auth.slice(7).split(".");
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, Buffer.from(jwt[2], "base64url"), new TextEncoder().encode(`${jwt[0]}.${jwt[1]}`));
  assert.ok(ok, "the App JWT is signed by the App key");
});

test("AC-X9 wrangler.toml declares FLEET_EXCHANGE, the v4 migration and the every-minute edge clock", () => {
  const toml = fs.readFileSync(path.join(__dirname, "..", "wrangler.toml"), "utf8");
  assert.match(toml, /name = "FLEET_EXCHANGE"\s*\nclass_name = "FleetExchangeDO"/);
  assert.match(toml, /tag = "v4"\s*\nnew_sqlite_classes = \["FleetExchangeDO"\]/);
  assert.match(toml, /\[triggers\]\s*\ncrons = \["\* \* \* \* \*"\]/);
});

test("AC-X10 worker and observer compute the same answer from the same bytes, and differ on different bytes", async () => {
  const { answerFor } = await import("../scripts/fleet-exchange-agent.mjs");
  const bytes = Buffer.from("# header\nname: ci   # the gate\non: [push]\n");
  const a = answerFor(bytes, { commit: COMMIT, path: QUESTION.path });
  assert.deepEqual(a, answerFor(Buffer.from(bytes), { commit: COMMIT, path: QUESTION.path }));
  assert.equal(a.name, "ci");
  assert.match(a.sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(answerFor(Buffer.from("name: ci\non: [pull_request]\n"), { commit: COMMIT, path: QUESTION.path }).sha256, a.sha256);
  assert.equal(answerFor(Buffer.from('name: "quoted name"\n'), { commit: COMMIT, path: QUESTION.path }).name, "quoted name");
});

test("AC-X11 the audience is matched exactly, never as a substring of a longer URL", async () => {
  const k = await oidcKit();
  const rig = makeRig({ jwks: k.jwks, dispatch: async () => ({ ok: true }) });
  for (const aud of [`${OIDC_AUDIENCE}.evil.example`, `https://evil.example/?${OIDC_AUDIENCE}`, [`x${OIDC_AUDIENCE}`]]) {
    const res = await rig.call("/exchange/ask", { body: { question: QUESTION }, bearer: await k.token({ job_workflow_ref: ASKER, aud }) });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, "OIDC_AUDIENCE");
  }
  const ok = await rig.call("/exchange/ask", { body: { question: QUESTION }, bearer: await k.token({ job_workflow_ref: ASKER, aud: ["other", OIDC_AUDIENCE] }) });
  assert.equal(ok.status, 201, "an audience list containing the exact audience is accepted");
});

test("AC-X12 Home is the default lens: four founder questions, an Ask action with feedback, and no false all-clear", async () => {
  const { AEI_PAGE } = await import("../src/aei-page.mjs");
  assert.match(AEI_PAGE, /<button class="lens-btn active" data-lens="home">/, "Home is the first, active lens");
  assert.doesNotMatch(AEI_PAGE, /class="lens-btn active" data-lens="universe"/);
  for (const id of ["homeNeeds", "homeLanded", "homeBroken", "homeFleet", "homeAsk", "homeAskNote", "homeFresh"]) assert.match(AEI_PAGE, new RegExp(`id="${id}"`), id);
  assert.match(AEI_PAGE, /setLens\('home'\);[^]{0,1200}?fetchSnapshot\(\)\.then/, "the page opens on Home, then loads the snapshot");
  assert.match(AEI_PAGE, /freshAll \? 'Nothing needs you\.'/, "'Nothing needs you' is said only when every feed is fresh");
  assert.match(AEI_PAGE, /fetch\('\/exchange\/ask'/, "Ask goes to the signed exchange route");
  assert.match(AEI_PAGE, /\.home\{[^}]*pointer-events:auto/, "Home takes taps although the workspace ignores pointer events");
  // Slice by index, not by an HTML-matching regex (CodeQL js/bad-tag-filter): the page has one inline script.
  const open = AEI_PAGE.indexOf("<script>");
  const close = AEI_PAGE.lastIndexOf("</script>");
  assert.ok(open >= 0 && close > open, "the page carries its inline script");
  assert.doesNotThrow(() => new Function(AEI_PAGE.slice(open + "<script>".length, close)), "the page script parses");
});

// Release run 47273746497: the proof gave up at 480s while the worker run was still queued on the
// hosted runners, and a 5-minute redeliver had stacked a duplicate worker run behind it. The DO
// must keep an exchange alive longer than the release proof waits, or a slow queue reads as EXPIRED.
test("AC-X13 the delivery window outlasts the release proof wait, and the wait fits the release job", async () => {
  const { readFile } = await import("node:fs/promises");
  const agent = await readFile(new URL("../scripts/fleet-exchange-agent.mjs", import.meta.url), "utf8");
  const wf = await readFile(new URL("../../../.github/workflows/estate-live-state-release.yml", import.meta.url), "utf8");
  const waitS = Number(/FLEET_EXCHANGE_WAIT_S \|\| (\d+)\)/.exec(agent)?.[1]);
  const jobMin = Number(/timeout-minutes:\s*(\d+)/.exec(wf)?.[1]);
  assert.ok(waitS > 480, `proof wait ${waitS}s`);
  assert.ok(DELIVER_TIMEOUT_MS * MAX_ATTEMPTS > waitS * 1000, "the exchange expires before the proof stops waiting");
  assert.ok(waitS + 6 * 60 <= jobMin * 60, `wait ${waitS}s plus deploy does not fit the ${jobMin}-minute release job`);
  assert.ok(DELIVER_TIMEOUT_MS >= 8 * 60 * 1000, "a redeliver faster than the runner queue only stacks duplicate runs");
});
