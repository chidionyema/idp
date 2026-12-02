import { SCHEMA } from "./fold.mjs";
import { EstateLiveStateDO } from "./live-state-do.mjs";
import { AgentSessionDO } from "./agent-session-do.mjs";
import { PULSE_PAGE } from "./pulse-page.mjs";
import { REGISTRY_PAGE } from "./registry-page.mjs";

export { EstateLiveStateDO, AgentSessionDO };

// The only kinds readable without the read token. The capability registry is
// catalog/estate-capability-registry.json in the public idp repository, so this exposes nothing that
// is not already public. Every other kind (Optimus metrics and the rest) stays behind
// LIVE_STATE_READ_TOKEN on /snapshot and /ws; test/registry.test.mjs proves nothing else leaks.
export const PUBLIC_KINDS = Object.freeze(["capability", "capability-registry"]);
const isPublic = (key) => PUBLIC_KINDS.includes(key.slice(0, key.indexOf(":")));
export const WS_AUTH_PROTOCOL = "estate-bearer";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Compare two secrets without leaking where they differ: hash both, then compare the digests. */
async function sameSecret(given, wanted) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(wanted)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Extract bearer token from Authorization header, or Sec-WebSocket-Protocol (only for /ws). */
function extractToken(request, allowWsSubprotocol = false) {
  const header = request.headers.get("authorization") ?? "";
  if (header.startsWith("Bearer ")) return { token: header.slice(7), viaProtocol: false };
  if (allowWsSubprotocol) {
    const raw = request.headers.get("sec-websocket-protocol") ?? "";
    const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2 && parts[0] === WS_AUTH_PROTOCOL) {
      return { token: parts[1], viaProtocol: true };
    }
  }
  return { token: "", viaProtocol: false };
}

/** Fail closed: a missing secret refuses every caller, it never lets them in. */
async function authorize(request, secret, { allowWsSubprotocol = false } = {}) {
  if (typeof secret !== "string" || secret.length === 0) return { ok: false, status: 503, error: "secret not provisioned" };
  const { token, viaProtocol } = extractToken(request, allowWsSubprotocol);
  if (token.length === 0 || !(await sameSecret(token, secret))) return { ok: false, status: 401, error: "unauthorized" };
  return { ok: true, viaProtocol };
}

/** Authorize against any provisioned secret in `secrets` (fail closed if none provisioned). */
async function authorizeAny(request, secrets, opts = {}) {
  const valid = secrets.filter((s) => typeof s === "string" && s.length > 0);
  if (valid.length === 0) return { ok: false, status: 503, error: "secret not provisioned" };
  for (const s of valid) {
    const res = await authorize(request, s, opts);
    if (res.ok) return res;
  }
  return { ok: false, status: 401, error: "unauthorized" };
}

const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === "/health" && request.method === "GET") {
      return json({
        ok: true,
        schema: SCHEMA,
        zone: env.DEPLOYMENT_ZONE ?? null,
        commit_sha: env.COMMIT_SHA ?? null,
      });
    }

    const stub = env.LIVE_STATE.get(env.LIVE_STATE.idFromName("estate"));

    if (pathname === "/append" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      return auth.ok ? stub.fetch(request) : json({ error: auth.error }, auth.status);
    }
    if ((pathname === "/snapshot" && request.method === "GET") || pathname === "/ws") {
      const auth = await authorize(request, env.LIVE_STATE_READ_TOKEN, { allowWsSubprotocol: pathname === "/ws" });
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const res = await stub.fetch(request);
      if (pathname === "/ws" && auth.viaProtocol && res.status === 101) {
        const headers = new Headers(res.headers);
        headers.set("sec-websocket-protocol", WS_AUTH_PROTOCOL);
        return new Response(null, { status: 101, webSocket: res.webSocket, headers });
      }
      return res;
    }

    // --- Cloud-Native Interactive Live Agent Sessions (#8705, #8061) ----------
    if (pathname === "/sessions" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      if (!env.AGENT_SESSIONS) return json({ error: "AGENT_SESSIONS binding not provisioned" }, 503);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      const sessionId = String(body?.session_id ?? `sess-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`).trim();
      if (!SESSION_ID_RE.test(sessionId)) return json({ error: "invalid session_id" }, 422);
      const sStub = env.AGENT_SESSIONS.get(env.AGENT_SESSIONS.idFromName(sessionId));
      const created = await sStub.fetch(
        new Request("https://agent-session/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, session_id: sessionId }),
        }),
      );
      if (created.status === 201) {
        const payload = await created.clone().json();
        await stub.fetch(
          new Request("https://live-state/append", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              source: "agent-session-do",
              kind: "agent-session",
              subject: sessionId,
              ts: Date.now(),
              status: "DIRECT",
              value: {
                agent: payload.session.agent,
                model: payload.session.model,
                authority: payload.session.authority,
                status: payload.session.status,
                mission: payload.session.mission.slice(0, 140),
              },
              evidence: `sessions/${sessionId}`,
            }),
          }),
        );
      }
      return created;
    }

    const sm = pathname.match(/^\/sessions\/([^/]+)(?:\/(event|steer|interrupt|resume|ws))?$/);
    if (sm) {
      const [, sessionId, sub] = sm;
      if (!SESSION_ID_RE.test(sessionId)) return json({ error: "invalid session_id" }, 422);
      if (!env.AGENT_SESSIONS) return json({ error: "AGENT_SESSIONS binding not provisioned" }, 503);
      const sStub = env.AGENT_SESSIONS.get(env.AGENT_SESSIONS.idFromName(sessionId));

      if (!sub && request.method === "GET") {
        const auth = await authorizeAny(request, [env.LIVE_STATE_READ_TOKEN, env.LIVE_STATE_INGEST_TOKEN]);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        return sStub.fetch(new Request("https://agent-session/state", { method: "GET" }));
      }
      if (sub === "ws") {
        const auth = await authorizeAny(
          request,
          [env.LIVE_STATE_READ_TOKEN, env.LIVE_STATE_INGEST_TOKEN],
          { allowWsSubprotocol: true },
        );
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        const res = await sStub.fetch(
          new Request("https://agent-session/ws", { method: "GET", headers: request.headers }),
        );
        if (auth.viaProtocol && res.status === 101) {
          const headers = new Headers(res.headers);
          headers.set("sec-websocket-protocol", WS_AUTH_PROTOCOL);
          return new Response(null, { status: 101, webSocket: res.webSocket, headers });
        }
        return res;
      }
      if (sub && request.method === "POST") {
        const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        return sStub.fetch(
          new Request(`https://agent-session/${sub}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: await request.text(),
          }),
        );
      }
      return json({ error: "method not allowed" }, 405);
    }

    if (pathname === "/registry.json" && request.method === "GET") {
      const snap = await (await stub.fetch(new Request("https://live-state/snapshot"))).json();
      const subjects = Object.fromEntries(Object.entries(snap.subjects).filter(([k]) => isPublic(k)));
      const body = { schema: snap.schema, seq: snap.seq, as_of: snap.as_of, subjects, blind: snap.blind.filter(isPublic) };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (pathname === "/registry" && request.method === "GET") {
      return new Response(REGISTRY_PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if ((pathname === "/pulse" || pathname === "/") && request.method === "GET") {
      return new Response(PULSE_PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    return json({ error: "not found" }, 404);
  },
};
