import { SCHEMA } from "./fold.mjs";
import { EstateLiveStateDO } from "./live-state-do.mjs";
import { PULSE_PAGE } from "./pulse-page.mjs";
import { REGISTRY_PAGE } from "./registry-page.mjs";

export { EstateLiveStateDO };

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

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === "/health" && request.method === "GET") {
      return json({ ok: true, schema: SCHEMA, zone: env.DEPLOYMENT_ZONE ?? null, commit_sha: env.COMMIT_SHA ?? null });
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
