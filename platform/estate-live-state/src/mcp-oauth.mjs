// Web agents bind to the estate's protocol through the MCP authorization flow (idp#8302).
//
// A web agent (a chat product's remote-MCP connector, an IDE in a browser) cannot hold a GitHub
// OIDC identity and must never be handed a pasted secret. The MCP specification's answer is OAuth
// 2.1 with PKCE, and this module is that door, in front of the same Solomon-scoped grant every
// other agent holds:
//
//   GET  /.well-known/oauth-protected-resource[/v1/mcp]  RFC 9728: who issues tokens for /v1/mcp
//   GET  /.well-known/oauth-authorization-server         RFC 8414: the endpoints below
//   POST /v1/mcp/oauth/register                           RFC 7591: a client names itself and its
//                                                         redirect URIs (https, or loopback)
//   GET  /v1/mcp/oauth/authorize                          the founder's approval page; without his
//                                                         Face ID session it offers sign-in only
//   POST /v1/mcp/oauth/authorize/<id>/decision            founder session, same origin: approve
//                                                         read-only or read+write, or deny
//   POST /v1/mcp/oauth/token                              code + PKCE verifier -> one mtg1_ grant
//
// What a web agent gets is an ordinary gateway grant: principal web-<client id prefix>
// (vendor-neutral, Solomon S3), the chidionyema/ prefix, tier 0 or 1 as he chose, 30 days, and
// revocable at POST /v1/mcp/grants/revoke. A code is single-use, lives five minutes, is bound to
// its client, its redirect URI and its S256 challenge; an unregistered or mismatched redirect URI
// is never redirected to.

export const OAUTH_REQ_TTL_MS = 10 * 60 * 1000;
export const OAUTH_CODE_TTL_MS = 5 * 60 * 1000;
export const OAUTH_MAX_CLIENTS = 200;
export const OAUTH_GRANT_DAYS = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PKCE = /^[A-Za-z0-9_-]{43,128}$/;
const AUTHZ_ID = /^\/v1\/mcp\/oauth\/authorize\/([0-9a-f-]{36})\/decision$/;
const enc = new TextEncoder();

const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const sha256 = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
  "access-control-max-age": "600",
};

export function protectedResourceMetadata(origin) {
  return { resource: `${origin}/v1/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"], scopes_supported: ["mcp"], resource_name: "estate tool gateway" };
}

export function authorizationServerMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/v1/mcp/oauth/authorize`,
    token_endpoint: `${origin}/v1/mcp/oauth/token`,
    registration_endpoint: `${origin}/v1/mcp/oauth/register`,
    revocation_note: `${origin}/v1/mcp/grants/revoke (founder session)`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mcp"],
  };
}

export function wwwAuthenticate(origin) {
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
}

/** A redirect URI a client may register: https anywhere, http only on loopback; no fragment. */
export function redirectUriError(u) {
  if (typeof u !== "string" || u.length === 0 || u.length > 500) return "redirect_uri must be a URL of at most 500 characters";
  let url;
  try {
    url = new URL(u);
  } catch {
    return `redirect_uri '${u.slice(0, 80)}' is not a URL`;
  }
  if (url.hash) return "redirect_uri may not carry a fragment";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
  return "redirect_uri must be https, or http on a loopback host";
}

/** The principal a web client's grant carries: vendor-neutral by construction. */
export const webPrincipal = (clientId) => `web-${String(clientId).slice(0, 8)}`;

async function formOrJson(request) {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) return await request.json();
    const text = await request.text();
    return Object.fromEntries(new URLSearchParams(text));
  } catch {
    return null;
  }
}

function approvePage(rec, signedIn) {
  const pending = rec.status === "PENDING";
  const host = (() => {
    try {
      return new URL(rec.redirect_uri).host;
    } catch {
      return "?";
    }
  })();
  const buttons = !pending
    ? `<p class="state">${esc(rec.status)}</p>`
    : signedIn
      ? `<button id="rw">Approve: read and change</button><button id="ro" class="ro">Approve: read only</button><button id="no" class="no">Deny</button><p id="out"></p>`
      : `<p><a href="/login">Sign in with Face ID</a>, then reopen this link.</p>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect a web agent</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#0b0d10;color:#e8eaed}main{max-width:460px;margin:auto}h1{font-size:20px;margin:0 0 16px}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0 0 20px}dt{color:#9aa0a6}dd{margin:0;word-break:break-word}
button{width:100%;padding:16px;border:0;border-radius:12px;font:600 18px system-ui;margin:6px 0;background:#2e7d32;color:#fff}button.ro{background:#1a73e8}button.no{background:#3c4043}.state{font-weight:600}</style></head>
<body><main><h1>A web agent asks to connect</h1>
<dl><dt>Client</dt><dd><b>${esc(rec.client_name)}</b></dd><dt>Returns to</dt><dd>${esc(host)}</dd><dt>Acts as</dt><dd>${esc(webPrincipal(rec.client_id))}</dd><dt>Repos</dt><dd>chidionyema/*</dd><dt>Lasts</dt><dd>${OAUTH_GRANT_DAYS} days, revocable</dd></dl>
${buttons}</main>
${pending && signedIn ? `<script>const go=async(approve,tier)=>{document.querySelectorAll("button").forEach(b=>b.disabled=true);const out=document.getElementById("out");out.textContent="Working...";const r=await fetch(location.pathname.replace(/\\/?$/,"")+"/${esc(rec.id)}/decision",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({approve,tier})});const j=await r.json().catch(()=>({}));if(r.ok&&j.redirect){out.textContent=approve?"Approved. Returning to the agent.":"Denied. Returning.";location.href=j.redirect;}else{out.textContent="Not done: "+(j.error||r.status);}};document.getElementById("rw").onclick=()=>go(true,1);document.getElementById("ro").onclick=()=>go(true,0);document.getElementById("no").onclick=()=>go(false,0);</script>` : ""}
</body></html>`;
}

const PAGE_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" };

/**
 * The HTTP side. `ctx` carries the gateway's own pieces: json(body, status, headers), journal
 * (the ToolGatewayDO client), identify(request, env), mintGrant(env, scope, nowMs), origin, nowMs.
 * Returns a Response, or null when the path is not this module's.
 */
export async function handleWebAgentDoor(request, env, ctx) {
  const { json, journal, identify, mintGrant, origin, nowMs } = ctx;
  const url = new URL(request.url);
  const { pathname } = url;
  const cors = (body, status = 200, extra = {}) => json(body, status, { ...CORS, "cache-control": "no-store", ...extra });

  if (request.method === "OPTIONS" && (pathname.startsWith("/.well-known/oauth-") || pathname === "/v1/mcp" || pathname.startsWith("/v1/mcp/oauth/"))) {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (request.method === "GET" && (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/v1/mcp")) {
    return cors(protectedResourceMetadata(origin));
  }
  if (request.method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
    return cors(authorizationServerMetadata(origin));
  }

  if (pathname === "/v1/mcp/oauth/register" && request.method === "POST") {
    const body = await formOrJson(request);
    if (!body) return cors({ error: "invalid_client_metadata", error_description: "body must be JSON" }, 400);
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5) return cors({ error: "invalid_redirect_uri", error_description: "redirect_uris must list 1 to 5 URIs" }, 400);
    for (const u of uris) {
      const bad = redirectUriError(u);
      if (bad) return cors({ error: "invalid_redirect_uri", error_description: bad }, 400);
    }
    const client = { client_id: crypto.randomUUID(), client_name: String(body.client_name ?? "unnamed web agent").slice(0, 100), redirect_uris: uris, created_at: nowMs };
    const r = await journal("POST", "/oauth/client", { client });
    if (!r.ok) return cors({ error: "temporarily_unavailable", error_description: r.error ?? "could not record the client" }, 429);
    return cors({ client_id: client.client_id, client_name: client.client_name, redirect_uris: uris, client_id_issued_at: Math.floor(nowMs / 1000), token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }, 201);
  }

  if (pathname === "/v1/mcp/oauth/authorize" && request.method === "GET") {
    const q = url.searchParams;
    const clientId = q.get("client_id") ?? "";
    const redirectUri = q.get("redirect_uri") ?? "";
    // Until the client and its redirect URI are known, nothing is redirected anywhere.
    const client = UUID.test(clientId) ? (await journal("GET", `/oauth/client?id=${clientId}`)).client : null;
    if (!client) return json({ error: "invalid_client", error_description: "unknown client_id; register at /v1/mcp/oauth/register" }, 400);
    if (!client.redirect_uris.includes(redirectUri)) return json({ error: "invalid_request", error_description: "redirect_uri is not one this client registered" }, 400);
    const back = (params) => {
      const u = new URL(redirectUri);
      for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
      return Response.redirect(u.toString(), 302);
    };
    const state = q.get("state") ?? "";
    if (q.get("response_type") !== "code") return back({ error: "unsupported_response_type", state });
    if (q.get("code_challenge_method") !== "S256" || !PKCE.test(q.get("code_challenge") ?? "")) return back({ error: "invalid_request", error_description: "PKCE with S256 is required", state });
    const resource = q.get("resource");
    if (resource && resource !== `${origin}/v1/mcp` && resource !== origin) return back({ error: "invalid_target", state });
    const rec = { id: crypto.randomUUID(), client_id: client.client_id, client_name: client.client_name, redirect_uri: redirectUri, code_challenge: q.get("code_challenge"), state: state.slice(0, 500), status: "PENDING", created_at: nowMs, expires_at: nowMs + OAUTH_REQ_TTL_MS };
    await journal("POST", "/oauth/request", { request: rec });
    const who = await identify(request, env);
    const founder = who.ok && who.identity === "founder:passkey";
    // The page posts to /v1/mcp/oauth/authorize/<id>/decision; the id travels in the script.
    return new Response(approvePage(rec, founder), { headers: PAGE_HEADERS });
  }

  const m = pathname.match(AUTHZ_ID);
  if (m && request.method === "POST") {
    const who = await identify(request, env);
    if (!(who.ok && who.identity === "founder:passkey")) return json({ ok: false, error: "only the founder's Face ID session can decide" }, 401);
    if (request.headers.get("origin") !== origin) return json({ ok: false, error: "decisions are taken on the approval page only" }, 403);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "body must be JSON" }, 400);
    }
    const approve = body?.approve === true;
    const tier = body?.tier === 1 ? 1 : 0;
    const code = approve ? b64u(crypto.getRandomValues(new Uint8Array(32))) : null;
    const r = await journal("POST", "/oauth/decide", { id: m[1], approve, tier, code_hash: code ? hex(await sha256(code)) : null, at: nowMs });
    if (!r.request) return json({ ok: false, error: r.error ?? "no such request" }, 409);
    const u = new URL(r.request.redirect_uri);
    if (approve) u.searchParams.set("code", code);
    else u.searchParams.set("error", "access_denied");
    if (r.request.state) u.searchParams.set("state", r.request.state);
    u.searchParams.set("iss", origin);
    return json({ ok: true, status: r.request.status, redirect: u.toString() });
  }

  if (pathname === "/v1/mcp/oauth/token" && request.method === "POST") {
    const p = await formOrJson(request);
    if (!p) return cors({ error: "invalid_request" }, 400);
    if (p.grant_type !== "authorization_code") return cors({ error: "unsupported_grant_type" }, 400);
    const code = String(p.code ?? "");
    const verifier = String(p.code_verifier ?? "");
    if (code.length < 20 || !PKCE.test(verifier)) return cors({ error: "invalid_request", error_description: "code and a PKCE code_verifier are required" }, 400);
    // Single use: the journal hands a code out once, whatever happens next.
    const r = await journal("POST", "/oauth/consume", { code_hash: hex(await sha256(code)), at: nowMs });
    const c = r.code;
    if (!c) return cors({ error: "invalid_grant", error_description: r.error ?? "unknown code" }, 400);
    if (String(p.client_id ?? "") !== c.client_id) return cors({ error: "invalid_grant", error_description: "code was issued to another client" }, 400);
    if (String(p.redirect_uri ?? "") !== c.redirect_uri) return cors({ error: "invalid_grant", error_description: "redirect_uri does not match the authorization request" }, 400);
    if (b64u(await sha256(verifier)) !== c.code_challenge) return cors({ error: "invalid_grant", error_description: "PKCE verifier does not match the challenge" }, 400);
    const g = await mintGrant(env, { sub: webPrincipal(c.client_id), tools: ["*"], tier: c.tier, ttlDays: OAUTH_GRANT_DAYS }, nowMs);
    if (!g.ok) return cors({ error: "server_error", error_description: g.error }, 500);
    return cors({ access_token: g.grant, token_type: "Bearer", expires_in: g.claims.exp - g.claims.iat, scope: "mcp" });
  }
  return null;
}

/** The journal side, inside ToolGatewayDO: one writer, so a code is consumed exactly once. */
export async function webAgentJournal(s, url, body, reply, bump) {
  if (url.pathname === "/oauth/client" && body) {
    const n = (await s.get("oauth:clients")) ?? 0;
    if (n >= OAUTH_MAX_CLIENTS) return reply({ ok: false, error: `OAUTH_FULL: ${n} clients registered` }, 429);
    await s.put(`oc:${body.client.client_id}`, body.client);
    await s.put("oauth:clients", n + 1);
    await bump({ oauth_clients: 1 });
    return reply({ ok: true });
  }
  if (url.pathname === "/oauth/client") {
    const id = url.searchParams.get("id") ?? "";
    return reply({ client: UUID.test(id) ? ((await s.get(`oc:${id}`)) ?? null) : null });
  }
  if (url.pathname === "/oauth/request") {
    await s.put(`oq:${body.request.id}`, body.request);
    return reply({ ok: true });
  }
  if (url.pathname === "/oauth/decide") {
    const rec = UUID.test(String(body.id)) ? await s.get(`oq:${body.id}`) : null;
    if (!rec) return reply({ error: "no such request" }, 404);
    if (rec.status !== "PENDING") return reply({ error: `request is ${rec.status}` }, 409);
    if (body.at > rec.expires_at) {
      await s.put(`oq:${rec.id}`, { ...rec, status: "EXPIRED" });
      return reply({ error: "request is EXPIRED" }, 409);
    }
    const next = { ...rec, status: body.approve ? "APPROVED" : "DENIED", decided_at: body.at, tier: body.tier };
    await s.put(`oq:${rec.id}`, next);
    if (body.approve) {
      await s.put(`ok:${body.code_hash}`, { client_id: rec.client_id, redirect_uri: rec.redirect_uri, code_challenge: rec.code_challenge, tier: body.tier, expires_at: body.at + OAUTH_CODE_TTL_MS, used: false });
      await bump({ oauth_approved: 1 });
    }
    return reply({ request: next });
  }
  if (url.pathname === "/oauth/consume") {
    const k = `ok:${body.code_hash}`;
    const c = await s.get(k);
    if (!c) return reply({ error: "unknown code" });
    if (c.used) return reply({ error: "code already used" });
    await s.put(k, { ...c, used: true, used_at: body.at });
    if (body.at > c.expires_at) return reply({ error: "code expired" });
    await bump({ oauth_tokens: 1 });
    return reply({ code: c });
  }
  return null;
}
