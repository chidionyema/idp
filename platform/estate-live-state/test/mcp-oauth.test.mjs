// BDD acceptance for web-agent binding (src/mcp-oauth.mjs, idp#8302), driven through the worker.
//
// AC-W1 Discovery: an unauthenticated /v1/mcp call answers 401 naming the protected-resource
//       metadata, which names this origin as the authorization server; the server's metadata
//       lists register, authorize and token, S256 only.
// AC-W2 Registration: https or loopback redirect URIs only; anything else is refused.
// AC-W3 Authorization: an unknown client or an unregistered redirect URI is never redirected to;
//       no PKCE (S256) is refused back to the client; without the founder's session the page
//       offers sign-in only; a workflow or a cross-site form cannot decide.
// AC-W4 Token: the founder approves, the client exchanges the code with its PKCE verifier for a
//       grant under a vendor-neutral principal at the tier he chose; the grant works through
//       Solomon; the code works once; a wrong verifier, client or redirect URI gets nothing.
// AC-W5 Deny returns access_denied; a revoked web grant acts no more.

import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { ToolGatewayDO } from "../src/tool-gateway.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";

const ORIGIN = "https://live.meridianlabs.cloud";
const READ = "r-secret";
const INGEST = "i-secret";
const REDIRECT = "https://agent.example/oauth/callback";

function makeStorage() {
  const m = new Map();
  return {
    async get(k) { return structuredClone(m.get(k)); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { return m.delete(k); },
    async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])); },
    async transaction(fn) { return fn(this); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
}

async function founderCookie() {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(READ), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("estate-live-state:aei-session:v1"));
  return `aei_session=${Buffer.from(sig).toString("hex")}`;
}

const b64u = (bytes) => Buffer.from(bytes).toString("base64url");
async function pkce() {
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

function rig() {
  const gw = new ToolGatewayDO({ storage: makeStorage() }, {});
  const live = new EstateLiveStateDO({ storage: makeStorage(), getWebSockets: () => [], acceptWebSocket() {} }, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => live.fetch(req) }) },
    TOOL_GATEWAY: { idFromName: (n) => n, get: () => ({ fetch: (req) => gw.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: READ,
    LIVE_STATE_INGEST_TOKEN: INGEST,
    COMMIT_SHA: "c".repeat(40),
  };
  const http = (p, { method = "POST", body, form, bearer, cookie, headers = {} } = {}) => {
    const h = { ...headers };
    if (body !== undefined) h["content-type"] = "application/json";
    if (form !== undefined) h["content-type"] = "application/x-www-form-urlencoded";
    if (bearer) h.authorization = `Bearer ${bearer}`;
    if (cookie) h.cookie = cookie;
    const payload = body !== undefined ? JSON.stringify(body) : form !== undefined ? new URLSearchParams(form).toString() : undefined;
    return worker.fetch(new Request(`${ORIGIN}${p}`, { method, headers: h, body: payload, redirect: "manual" }), env);
  };
  return { http, env };
}

async function register(r, uris = [REDIRECT]) {
  const res = await r.http("/v1/mcp/oauth/register", { body: { client_name: "Web Agent", redirect_uris: uris } });
  return { status: res.status, body: await res.json() };
}

function authorizeUrl(clientId, challenge, extra = {}) {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s-123", resource: `${ORIGIN}/v1/mcp`, ...extra });
  return `/v1/mcp/oauth/authorize?${q}`;
}

async function approve(r, clientId, challenge, { tier = 1, approveIt = true } = {}) {
  const page = await r.http(authorizeUrl(clientId, challenge), { method: "GET", cookie: await founderCookie() });
  const html = await page.text();
  const id = html.match(/"\/([0-9a-f-]{36})\/decision"/)[1];
  const d = await r.http(`/v1/mcp/oauth/authorize/${id}/decision`, { body: { approve: approveIt, tier }, cookie: await founderCookie(), headers: { origin: ORIGIN } });
  return { id, decision: d, body: await d.json() };
}

test("AC-W1 discovery: 401 names the resource metadata, which names this origin; S256 only", async () => {
  const r = rig();
  const res = await r.http("/v1/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("www-authenticate"), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
  const prm = await (await r.http("/.well-known/oauth-protected-resource", { method: "GET" })).json();
  assert.equal(prm.resource, `${ORIGIN}/v1/mcp`);
  assert.deepEqual(prm.authorization_servers, [ORIGIN]);
  const as = await r.http("/.well-known/oauth-authorization-server", { method: "GET" });
  assert.equal(as.headers.get("access-control-allow-origin"), "*");
  const meta = await as.json();
  assert.equal(meta.token_endpoint, `${ORIGIN}/v1/mcp/oauth/token`);
  assert.equal(meta.registration_endpoint, `${ORIGIN}/v1/mcp/oauth/register`);
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  const pre = await r.http("/v1/mcp", { method: "OPTIONS" });
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get("access-control-allow-headers"), /authorization/);
});

test("AC-W2 registration admits https or loopback redirect URIs only", async () => {
  const r = rig();
  assert.equal((await register(r, ["http://agent.example/cb"])).status, 400);
  assert.equal((await register(r, ["javascript:alert(1)"])).status, 400);
  assert.equal((await register(r, [])).status, 400);
  assert.equal((await register(r, ["http://127.0.0.1:3333/cb"])).status, 201);
  const ok = await register(r);
  assert.equal(ok.status, 201);
  assert.match(ok.body.client_id, /^[0-9a-f-]{36}$/);
  assert.equal(ok.body.token_endpoint_auth_method, "none");
});

test("AC-W3 authorization: never redirects to an unknown place; PKCE required; only the founder decides", async () => {
  const r = rig();
  const { body: c } = await register(r);
  const { challenge } = await pkce();
  const unknown = await r.http(authorizeUrl(crypto.randomUUID(), challenge), { method: "GET" });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.get("location"), null);
  const elsewhere = await r.http(authorizeUrl(c.client_id, challenge, { redirect_uri: "https://evil.example/cb" }), { method: "GET" });
  assert.equal(elsewhere.status, 400);
  assert.equal(elsewhere.headers.get("location"), null, "an unregistered redirect URI is never redirected to");
  const noPkce = await r.http(authorizeUrl(c.client_id, challenge, { code_challenge_method: "plain" }), { method: "GET" });
  assert.equal(noPkce.status, 302);
  assert.match(noPkce.headers.get("location"), /^https:\/\/agent\.example\/oauth\/callback\?error=invalid_request/);

  const anon = await (await r.http(authorizeUrl(c.client_id, challenge), { method: "GET" })).text();
  assert.match(anon, /Sign in with Face ID/);
  assert.doesNotMatch(anon, /Approve/);
  const page = await (await r.http(authorizeUrl(c.client_id, challenge), { method: "GET", cookie: await founderCookie() })).text();
  assert.match(page, /Web Agent/);
  assert.match(page, new RegExp(`web-${c.client_id.slice(0, 8)}`));
  const id = page.match(/"\/([0-9a-f-]{36})\/decision"/)[1];
  const decide = (auth, origin = ORIGIN) => r.http(`/v1/mcp/oauth/authorize/${id}/decision`, { body: { approve: true, tier: 1 }, headers: { origin }, ...auth });
  assert.equal((await decide({ bearer: INGEST })).status, 401, "the ingest credential cannot approve a web agent");
  assert.equal((await decide({ cookie: await founderCookie() }, "https://evil.example")).status, 403, "a cross-site form cannot approve");
});

test("AC-W4 the approved web agent gets one Solomon-scoped grant; the code works once; PKCE binds it", async () => {
  const r = rig();
  const { body: c } = await register(r);
  const { verifier, challenge } = await pkce();
  const a = await approve(r, c.client_id, challenge, { tier: 1 });
  assert.equal(a.decision.status, 200);
  const back = new URL(a.body.redirect);
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get("state"), "s-123");
  assert.equal(back.searchParams.get("iss"), ORIGIN);
  const code = back.searchParams.get("code");
  const token = (form) => r.http("/v1/mcp/oauth/token", { form: { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: c.client_id, code_verifier: verifier, ...form } });

  const other = await register(r);
  assert.equal((await (await token({ client_id: other.body.client_id })).json()).error, "invalid_grant", "another client cannot redeem it");
  // That attempt consumed the code: single use means single use, whoever tried.
  const { verifier: v2, challenge: c2 } = await pkce();
  const a2 = await approve(r, c.client_id, c2, { tier: 1 });
  const code2 = new URL(a2.body.redirect).searchParams.get("code");
  const t2 = (form) => r.http("/v1/mcp/oauth/token", { form: { grant_type: "authorization_code", code: code2, redirect_uri: REDIRECT, client_id: c.client_id, code_verifier: v2, ...form } });
  const ok = await t2();
  assert.equal(ok.status, 200);
  const tok = await ok.json();
  assert.equal(tok.token_type, "Bearer");
  assert.match(tok.access_token, /^mtg1_/);
  assert.equal(tok.expires_in, 30 * 86400);
  assert.equal((await (await t2()).json()).error, "invalid_grant", "a code works once");

  const { verifier: v3, challenge: c3 } = await pkce();
  const a3 = await approve(r, c.client_id, c3);
  const code3 = new URL(a3.body.redirect).searchParams.get("code");
  const wrong = await r.http("/v1/mcp/oauth/token", { form: { grant_type: "authorization_code", code: code3, redirect_uri: REDIRECT, client_id: c.client_id, code_verifier: v2 } });
  assert.equal((await wrong.json()).error, "invalid_grant", "a verifier for another challenge gets nothing");
  void v3;

  const list = await r.http("/v1/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, bearer: tok.access_token });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("access-control-allow-origin"), "*");
  const names = (await list.json()).result.tools.map((t) => t.name);
  assert.ok(names.includes("github.issue.comment"), "tier 1 sees the mutation tools");
  const claims = JSON.parse(Buffer.from(tok.access_token.slice(5).split(".")[0], "base64url"));
  assert.equal(claims.sub, `web-${c.client_id.slice(0, 8)}`);
  assert.equal(claims.prefix, "chidionyema/");
  assert.equal(claims.tier, 1);
});

test("AC-W5 deny returns access_denied; a revoked web grant acts no more; read-only stays read-only", async () => {
  const r = rig();
  const { body: c } = await register(r);
  const { challenge } = await pkce();
  const denied = await approve(r, c.client_id, challenge, { approveIt: false });
  const back = new URL(denied.body.redirect);
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.equal(back.searchParams.get("code"), null);
  const again = await r.http(`/v1/mcp/oauth/authorize/${denied.id}/decision`, { body: { approve: true, tier: 1 }, cookie: await founderCookie(), headers: { origin: ORIGIN } });
  assert.equal(again.status, 409, "a decided request cannot be decided again");

  const { verifier, challenge: ch } = await pkce();
  const a = await approve(r, c.client_id, ch, { tier: 0 });
  const code = new URL(a.body.redirect).searchParams.get("code");
  const tok = await (await r.http("/v1/mcp/oauth/token", { form: { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: c.client_id, code_verifier: verifier } })).json();
  const names = (await (await r.http("/v1/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, bearer: tok.access_token })).json()).result.tools.map((t) => t.name);
  assert.ok(!names.includes("github.issue.comment"), "read only means read only");
  const gid = JSON.parse(Buffer.from(tok.access_token.slice(5).split(".")[0], "base64url")).gid;
  assert.equal((await r.http("/v1/mcp/grants/revoke", { body: { grant_id: gid, reason: "test" }, cookie: await founderCookie() })).status, 200);
  assert.equal((await r.http("/v1/mcp", { body: { jsonrpc: "2.0", id: 2, method: "tools/list" }, bearer: tok.access_token })).status, 401);
  const h = await (await r.http("/v1/mcp/health", { method: "GET" })).json();
  assert.equal(h.web_agents, `${ORIGIN}/.well-known/oauth-protected-resource`);
  assert.equal(h.journal.oauth_tokens, 1);
});
