import { SCHEMA } from "./fold.mjs";
import { EstateLiveStateDO } from "./live-state-do.mjs";
import { handleStaging } from "./staging-ring.mjs";
import { AgentSessionDO } from "./agent-session-do.mjs";
import { BatchGrantDO } from "../../founder-passkey/batch-grant-do.mjs";
import { REGISTRY_PAGE } from "./registry-page.mjs";
import { CMS_PAGE } from "./cms-page.mjs";
import { INSTRUCTIONS_PAGE } from "./instructions-page.mjs";
import { TRACE_PAGE } from "./trace-page.mjs";
import { ISSUE_AUDIT_PAGE } from "./issue-audit-page.mjs";
import { SYNCS_PAGE } from "./syncs-page.mjs";
import { AISTUDIO_PAGE } from "./aistudio-page.mjs";
import { AEI_PAGE } from "./aei-page.mjs";
import { projectLearningPortfolio } from "./founder-ui.mjs";
import { historicalLearningReport } from "../../lightspeed-promoter/src/queue-learning.mjs";
import { handleVoice } from "./kokoro-voice.mjs";
import { PASSKEY_PAGE } from "./passkey-page.mjs";
import { SEAL_PAGE, verifyFounderSeal } from "./seal-founder.mjs";
import {
  b64uEncode,
  buildLogoutCookieHeaders,
  buildSessionCookieHeader,
  importP256Spki,
  resolveSharedRpId,
  SHARED_FOUNDER_DOMAIN,
  verifyPasskeyAssertion,
} from "./passkey-auth.mjs";
import { FleetExchangeDO } from "./fleet-exchange-do.mjs";
import { ToolGatewayDO, handleToolGateway, runInstructionIntake } from "./tool-gateway.mjs";
import { PresenceDO } from "./presence.mjs";
import { jwksCache, verifyGithubOidc } from "./oidc.mjs";
import { projectAtlasCatalog, projectAtlasAtom, projectSpecialistSurfaces } from "./atlas-catalog.mjs";
import { projectFleetReactor } from "./fleet-reactor.mjs";
import { projectGreaterBeast } from "./greater-beast.mjs";
import {
  deriveEstateStateFromSnapshot,
  resolveSessionLineage,
  identifyLinearDynamics,
  evaluateContinuity,
  evaluateContinuityV2,
  survivalClock,
  continuityDecision,
  reconcileObservation,
  simulateMpcHorizon,
  superviseEstate,
} from "./control-theory.mjs";
import { githubReader } from "./trace-github.mjs";
import { runEdgeCrons, clockedFiles } from "./edge-cron.mjs";

export { EstateLiveStateDO, AgentSessionDO, BatchGrantDO, FleetExchangeDO, ToolGatewayDO, PresenceDO };

// The only kinds readable without the read token. The capability registry is
// catalog/estate-capability-registry.json in the public idp repository, so this exposes nothing that
// is not already public. Every other kind (Optimus metrics and the rest) stays behind
// LIVE_STATE_READ_TOKEN on /snapshot and /ws; test/registry.test.mjs proves nothing else leaks.
export const PUBLIC_KINDS = Object.freeze(["capability", "capability-registry"]);
const isPublic = (key) => PUBLIC_KINDS.includes(key.slice(0, key.indexOf(":")));
export const WS_AUTH_PROTOCOL = "estate-bearer";

const SESSION_COOKIE = "aei_session";
const SESSION_LABEL = "estate-live-state:aei-session:v1";

const json = (body, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extraHeaders } });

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

/** Derive an HttpOnly session cookie value from the read secret using HMAC-SHA256. */
async function deriveSessionCookie(secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(SESSION_LABEL));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function readCookie(request, name) {
  const raw = request.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return "";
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

/** Read routes accept exact Bearer token, /ws subprotocol, or (when no explicit auth header is sent) the derived HttpOnly session cookie. */
async function authorizeRead(request, secret, { allowWsSubprotocol = false } = {}) {
  if (typeof secret !== "string" || secret.length === 0) return { ok: false, status: 503, error: "secret not provisioned" };
  if (request.headers.has("authorization") || (allowWsSubprotocol && request.headers.has("sec-websocket-protocol"))) {
    return authorize(request, secret, { allowWsSubprotocol });
  }
  const cookieVal = readCookie(request, SESSION_COOKIE);
  if (cookieVal.length === 0) return { ok: false, status: 401, error: "unauthorized" };
  const expected = await deriveSessionCookie(secret);
  if (!(await sameSecret(cookieVal, expected))) return { ok: false, status: 401, error: "unauthorized" };
  return { ok: true, viaProtocol: false };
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

// One JWKS cache per isolate for GitHub Actions OIDC (src/oidc.mjs).
const GITHUB_JWKS = jwksCache();
const FLEET_REPO = "chidionyema/idp";

/** The caller's fleet identity: a verified GitHub Actions OIDC token, or the founder's passkey session. */
async function fleetIdentity(request, env) {
  const header = request.headers.get("authorization") ?? "";
  if (header.startsWith("Bearer ") && header.slice(7).split(".").length === 3) {
    const v = await verifyGithubOidc(header.slice(7), { jwks: env.__jwks ?? GITHUB_JWKS, repository: env.FLEET_REPO ?? FLEET_REPO });
    return v.ok ? { ok: true, identity: v.identity, run_id: v.claims.run_id, run_attempt: v.claims.run_attempt } : { ok: false, status: 401, error: v.error };
  }
  if (header) return { ok: false, status: 401, error: "fleet calls take a GitHub OIDC token or the founder session" };
  const founder = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
  return founder.ok ? { ok: true, identity: "founder:passkey", run_id: "" } : { ok: false, status: founder.status, error: founder.error };
}

/** /exchange routes (idp#7481 E1-E4): every write names its caller from a signature, never from the body. */
async function handleExchange(request, env, pathname) {
  if (!env.FLEET_EXCHANGE) return json({ error: "FLEET_EXCHANGE binding not provisioned" }, 503);
  const xStub = env.FLEET_EXCHANGE.get(env.FLEET_EXCHANGE.idFromName("fleet-exchange"));
  if (pathname === "/exchange" && request.method === "GET") {
    const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
    if (!auth.ok) return json({ error: auth.error }, auth.status);
    return xStub.fetch(new Request("https://fleet-exchange/list", { method: "GET" }));
  }
  const m = pathname.match(/^\/exchange\/(ask|claim|result|verify)$/);
  if (!m || request.method !== "POST") return json({ error: "not found" }, 404);
  const who = await fleetIdentity(request, env);
  if (!who.ok) return json({ error: who.error }, who.status);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "body is not JSON" }, 400);
  }
  const signed = { ...body, identity: who.identity, run_id: who.run_id };
  if (m[1] === "ask") {
    signed.sender = who.identity;
    delete signed.identity;
  }
  return xStub.fetch(
    new Request(`https://fleet-exchange/${m[1]}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(signed),
    }),
  );
}

export default {
  async fetch(request, env) {
    if(env.DEPLOYMENT_RING==="staging")return handleStaging(request,env,authorize);
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/health" && request.method === "GET") {
      return json({
        ok: true,
        schema: SCHEMA,
        zone: env.DEPLOYMENT_ZONE ?? null,
        commit_sha: env.COMMIT_SHA ?? null,
        ...(/^[a-f0-9]{64}$/.test(env.RELEASE_ARTIFACT_SHA256??"")?{artifact_sha256:env.RELEASE_ARTIFACT_SHA256}:{}),
      });
    }

    // The fleet tool gateway (src/tool-gateway.mjs): one MCP endpoint for every agent.
    if (pathname === "/v1/mcp" || pathname.startsWith("/v1/mcp/") || pathname.startsWith("/.well-known/oauth-")) {
      return handleToolGateway(request, env, {
        identify: fleetIdentity,
        authorizeIngest: (req) => authorize(req, env.LIVE_STATE_INGEST_TOKEN),
      });
    }

    if ((pathname === "/" || pathname === "/pulse") && request.method === "GET") {
      const revision=/^[a-f0-9]{40}$/.test(env.COMMIT_SHA??"")?env.COMMIT_SHA:"UNKNOWN";
      return new Response(AEI_PAGE.replace("__AEI_RELEASE_IDENTITY__",revision), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self' ws: wss:; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }

    if (pathname === "/login" && request.method === "GET") {
      return new Response(PASSKEY_PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }

    if (pathname === "/auth/session" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const val = await deriveSessionCookie(env.LIVE_STATE_READ_TOKEN);
      return json({ ok: true }, 200, {
        "cache-control": "no-store",
        "set-cookie": buildSessionCookieHeader({ cookieName: SESSION_COOKIE, value: val, url }),
      });
    }

    if (pathname === "/auth/session/verify" && request.method === "GET") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status, { "cache-control": "no-store" });
      return json(
        { ok: true, subject: "founder@meridianlabs.cloud", scope: resolveSharedRpId(url.hostname) || SHARED_FOUNDER_DOMAIN },
        200,
        { "cache-control": "no-store" },
      );
    }

    if (pathname === "/auth/logout" && request.method === "POST") {
      const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
      for (const h of buildLogoutCookieHeaders({ cookieName: SESSION_COOKIE, url })) headers.append("set-cookie", h);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
    }

    if (pathname === "/exchange" || pathname.startsWith("/exchange/")) return handleExchange(request, env, pathname);

    const stub = env.LIVE_STATE.get(env.LIVE_STATE.idFromName("estate"));
    const sharedRpId = resolveSharedRpId(url.hostname);

    // --- Native Face ID / Touch ID Passkey Auth (WebAuthn ES256 P-256, shared *.meridianlabs.cloud) ---
    if (pathname === "/auth/passkey/status" && request.method === "GET") {
      const { credentials = [] } = await (await stub.fetch(new Request("https://live-state/passkey/credentials"))).json();
      return json(
        { enrolled: credentials.length > 0, count: credentials.length, rp_id: sharedRpId },
        200,
        { "cache-control": "no-store" },
      );
    }

    // The founder's PUBLIC passkey credentials, for sibling planes that verify his Face ID
    // themselves (browser-plane escrow seals, idp#9315). One passkey authority: the planes never
    // enrol their own copy. Public keys only (credentialId, SPKI, rpId); read-token gated anyway.
    if (pathname === "/auth/passkey/credentials" && request.method === "GET") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const { credentials = [] } = await (await stub.fetch(new Request("https://live-state/passkey/credentials"))).json();
      return json(
        {
          rp_id: sharedRpId,
          credentials: credentials.map((c) => ({ credentialId: c.credentialId, publicKeySpki: c.publicKeySpki, rpId: c.rpId || sharedRpId })),
        },
        200,
        { "cache-control": "no-store" },
      );
    }

    if (pathname === "/auth/passkey/invite" && request.method === "POST") {
      let auth = await authorizeAny(request, [env.LIVE_STATE_INGEST_TOKEN, env.LIVE_STATE_READ_TOKEN]);
      if (!auth.ok && !request.headers.has("authorization")) {
        auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      }
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      let body = {};
      try { body = await request.json(); } catch { /* optional */ }
      const invRes = await stub.fetch(
        new Request("https://live-state/passkey/invite", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label: body?.label ?? "Founder Apple Passkey" }),
        }),
      );
      const inv = await invRes.json();
      return json(
        {
          ok: true,
          invite: inv.invite,
          url: `${url.origin}/login#invite=${inv.invite}`,
          expires_at: inv.expires_at,
        },
        201,
        { "cache-control": "no-store" },
      );
    }

    if (pathname === "/auth/passkey/challenge" && request.method === "POST") {
      if (typeof env.LIVE_STATE_READ_TOKEN !== "string" || env.LIVE_STATE_READ_TOKEN.length === 0) {
        return json({ error: "secret not provisioned" }, 503);
      }
      const { credentials = [] } = await (await stub.fetch(new Request("https://live-state/passkey/credentials"))).json();
      if (credentials.length === 0) return json({ error: "no passkey enrolled" }, 404);
      const chRes = await stub.fetch(
        new Request("https://live-state/passkey/challenge", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "login" }),
        }),
      );
      const ch = await chRes.json();
      const rpIdForChallenge = credentials.some((c) => c.rpId === sharedRpId)
        ? sharedRpId
        : (credentials[0]?.rpId || sharedRpId);
      return json(
        {
          challenge: ch.challenge,
          rp_id: rpIdForChallenge,
          allow_credentials: credentials.map((c) => c.credentialId),
          expires_at: ch.expires_at,
        },
        200,
        { "cache-control": "no-store" },
      );
    }

    if (pathname === "/auth/passkey/verify" && request.method === "POST") {
      if (typeof env.LIVE_STATE_READ_TOKEN !== "string" || env.LIVE_STATE_READ_TOKEN.length === 0) {
        return json({ error: "secret not provisioned" }, 503);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      const consumeRes = await stub.fetch(
        new Request("https://live-state/passkey/consume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ challenge: body?.challenge, kind: "login" }),
        }),
      );
      if (!consumeRes.ok) {
        const err = await consumeRes.json().catch(() => ({ error: "challenge invalid or expired" }));
        return json({ error: err.error ?? "challenge invalid or expired" }, 401);
      }
      const { credentials = [] } = await (await stub.fetch(new Request("https://live-state/passkey/credentials"))).json();
      const matched = credentials.find((c) => c.credentialId === body?.credentialId);
      if (!matched) return json({ error: "credential not enrolled" }, 401);
      const verified = await verifyPasskeyAssertion({
        credential: matched,
        assertion: body,
        expectedChallenge: body.challenge,
        expectedRpId: matched.rpId || sharedRpId,
        expectedOrigin: url.origin,
      });
      if (!verified.ok) return json({ error: verified.error }, 401);
      await stub.fetch(
        new Request("https://live-state/passkey/sign-count", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ credentialId: matched.credentialId, signCount: verified.signCount }),
        }),
      );
      const val = await deriveSessionCookie(env.LIVE_STATE_READ_TOKEN);
      return json({ ok: true, method: "webauthn-passkey", rp_id: matched.rpId || sharedRpId }, 200, {
        "cache-control": "no-store",
        "set-cookie": buildSessionCookieHeader({ cookieName: SESSION_COOKIE, value: val, url }),
      });
    }

    if (pathname === "/auth/passkey/register/options" && request.method === "POST") {
      if (typeof env.LIVE_STATE_READ_TOKEN !== "string" || env.LIVE_STATE_READ_TOKEN.length === 0) {
        return json({ error: "secret not provisioned" }, 503);
      }
      let body = {};
      try { body = await request.json(); } catch { /* empty body ok */ }
      let authorized = false;
      const readAuth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (readAuth.ok) {
        authorized = true;
      } else if (typeof body?.invite === "string" && body.invite.trim().length > 0) {
        const chk = await stub.fetch(
          new Request("https://live-state/passkey/invite/check", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ invite: body.invite.trim() }),
          }),
        );
        authorized = chk.ok;
      }
      if (!authorized) return json({ error: "unauthorized" }, 401);
      const chRes = await stub.fetch(
        new Request("https://live-state/passkey/challenge", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "register" }),
        }),
      );
      const ch = await chRes.json();
      const userId = b64uEncode(new TextEncoder().encode("founder@meridianlabs.cloud"));
      return json(
        {
          challenge: ch.challenge,
          rp: { id: sharedRpId, name: "Meridian" },
          user: { id: userId, name: "founder@meridianlabs.cloud", displayName: "Founder" },
          expires_at: ch.expires_at,
        },
        200,
        { "cache-control": "no-store" },
      );
    }

    if (pathname === "/auth/passkey/register/verify" && request.method === "POST") {
      if (typeof env.LIVE_STATE_READ_TOKEN !== "string" || env.LIVE_STATE_READ_TOKEN.length === 0) {
        return json({ error: "secret not provisioned" }, 503);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      const readAuth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      const invite = typeof body?.invite === "string" ? body.invite.trim() : "";
      if (!readAuth.ok && !invite) return json({ error: "unauthorized" }, 401);
      try {
        await importP256Spki(body?.publicKeySpki);
      } catch (e) {
        return json({ error: `invalid P-256 SPKI public key: ${e.message}` }, 400);
      }
      const enrolled = await stub.fetch(
        new Request("https://live-state/passkey/register-atomic", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            credentialId: body?.credentialId,
            publicKeySpki: body?.publicKeySpki,
            rpId: sharedRpId,
            label: body?.label ?? "Founder Passkey",
            challenge: body?.challenge,
            invite,
            requireInvite: !readAuth.ok,
          }),
        }),
      );
      if (!enrolled.ok) return enrolled;
      const enrolledJson = await enrolled.json();
      const val = await deriveSessionCookie(env.LIVE_STATE_READ_TOKEN);
      return json(
        { ...enrolledJson, rp_id: sharedRpId, session_issued: true },
        201,
        {
          "cache-control": "no-store",
          "set-cookie": buildSessionCookieHeader({ cookieName: SESSION_COOKIE, value: val, url }),
        },
      );
    }

    // --- The founder's seal: one Face ID tap approves one exact change (idp#9141) ---------
    if (pathname === "/seal" && request.method === "GET") {
      return new Response(SEAL_PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-security-policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }
    // The assertion IS the authority here: no token can mint a founder grant, and the founder's
    // signature only verifies over the exact manifest it was made for.
    const founderMint = async (body) => {
      if (!env.BATCH_GRANTS) return json({ error: "BATCH_GRANTS binding not provisioned" }, 503);
      const { credentials = [] } = await (
        await stub.fetch(new Request("https://live-state/passkey/credentials"))
      ).json();
      const sealed = await verifyFounderSeal({
        manifest: body?.manifest,
        assertion: body?.founder_assertion,
        credentials,
        url,
      });
      if (!sealed.ok) return json({ error: sealed.error }, sealed.status);
      await stub.fetch(
        new Request("https://live-state/passkey/sign-count", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ credentialId: sealed.credentialId, signCount: sealed.signCount }),
        }),
      );
      const gStub = env.BATCH_GRANTS.get(env.BATCH_GRANTS.idFromName("founder-batch-grants"));
      const fwd = new Headers({ "content-type": "application/json" });
      if (env.BATCH_GRANT_BROKER_TOKEN) fwd.set("authorization", `Bearer ${env.BATCH_GRANT_BROKER_TOKEN}`);
      const { founder_assertion: _a, ...rest } = body;
      return gStub.fetch(
        new Request("https://batch-grants/grant/mint", {
          method: "POST",
          headers: fwd,
          body: JSON.stringify({ ...rest, sealed_by: sealed.credentialId }),
        }),
      );
    };
    if (pathname === "/seal/approve" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      return founderMint(body || {});
    }

    // --- Atomic Single-Use 1..5 PR Batch Approval Grants (#8068, #8336, D1) ---
    const bgm = pathname.match(/^\/auth\/passkey\/grant\/(mint|consume|revoke|status)$/);
    if (bgm) {
      const action = bgm[1];
      if (action === "status" && request.method === "GET") {
        let auth = await authorizeAny(request, [
          env.LIVE_STATE_READ_TOKEN,
          env.LIVE_STATE_INGEST_TOKEN,
          env.BATCH_GRANT_BROKER_TOKEN,
        ]);
        if (!auth.ok && !request.headers.has("authorization")) {
          auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
        }
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        if (!env.BATCH_GRANTS) return json({ error: "BATCH_GRANTS binding not provisioned" }, 503);
        const gStub = env.BATCH_GRANTS.get(env.BATCH_GRANTS.idFromName("founder-batch-grants"));
        const fwdHeaders = new Headers();
        if (env.BATCH_GRANT_BROKER_TOKEN) {
          fwdHeaders.set("authorization", `Bearer ${env.BATCH_GRANT_BROKER_TOKEN}`);
        }
        return gStub.fetch(
          new Request(`https://batch-grants/grant/status${url.search}`, {
            method: "GET",
            headers: fwdHeaders,
          }),
        );
      }
      if ((action === "mint" || action === "consume" || action === "revoke") && request.method === "POST") {
        const auth = await authorizeAny(request, [env.LIVE_STATE_INGEST_TOKEN, env.BATCH_GRANT_BROKER_TOKEN]);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        if (action === "mint") {
          // idp#9141: a CI token used to be enough to mint a "founder" grant. It now carries the
          // founder's Face ID assertion over this exact manifest, or nothing is minted.
          let body;
          try {
            body = await request.json();
          } catch {
            return json({ error: "body is not JSON" }, 400);
          }
          return founderMint(body || {});
        }
        if (!env.BATCH_GRANTS) return json({ error: "BATCH_GRANTS binding not provisioned" }, 503);
        const gStub = env.BATCH_GRANTS.get(env.BATCH_GRANTS.idFromName("founder-batch-grants"));
        const fwdHeaders = new Headers({ "content-type": "application/json" });
        if (env.BATCH_GRANT_BROKER_TOKEN) {
          fwdHeaders.set("authorization", `Bearer ${env.BATCH_GRANT_BROKER_TOKEN}`);
        }
        return gStub.fetch(
          new Request(`https://batch-grants/grant/${action}`, {
            method: "POST",
            headers: fwdHeaders,
            body: await request.text(),
          }),
        );
      }
      return json({ error: "method not allowed" }, 405);
    }

    if (pathname === "/append" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      return auth.ok ? stub.fetch(request) : json({ error: auth.error }, auth.status);
    }
    // --- Universal Estate Heartbeats + Tempo Liveness + Kimi SET-01 (#9088, #7833) ---
    if (pathname === "/api/heartbeats" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      return stub.fetch(
        new Request("https://live-state/heartbeats", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: await request.text(),
        }),
      );
    }
    if (pathname === "/api/heartbeats" && request.method === "GET") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const res = await stub.fetch(new Request("https://live-state/heartbeats"));
      return new Response(res.body, {
        status: res.status,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    const hbAtomsRoute = pathname.match(/^\/api\/heartbeats\/(.+)\/atoms$/);
    if (hbAtomsRoute && request.method === "GET") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const encodedId = encodeURIComponent(decodeURIComponent(hbAtomsRoute[1]));
      const res = await stub.fetch(new Request(`https://live-state/heartbeats/${encodedId}/atoms`));
      return new Response(res.body, {
        status: res.status,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    if ((pathname === "/snapshot" && request.method === "GET") || pathname === "/ws") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN, { allowWsSubprotocol: pathname === "/ws" });
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const res = await stub.fetch(request);
      if (pathname === "/ws" && auth.viaProtocol && res.status === 101) {
        const headers = new Headers(res.headers);
        headers.set("sec-websocket-protocol", WS_AUTH_PROTOCOL);
        return new Response(null, { status: 101, webSocket: res.webSocket, headers });
      }
      return res;
    }

    if (
      (pathname === "/api/atlas" ||
        pathname === "/api/fleet" ||
        pathname === "/api/specialists" ||
        pathname === "/api/greater-beast") &&
      request.method === "GET"
    ) {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const snap = await (await stub.fetch(new Request("https://live-state/snapshot"))).json();
      const now = Date.now();
      const payload =
        pathname === "/api/atlas"
          ? projectAtlasCatalog(snap, now)
          : pathname === "/api/fleet"
            ? projectFleetReactor(snap, now)
            : pathname === "/api/greater-beast"
              ? projectGreaterBeast(snap, now)
              : projectSpecialistSurfaces(snap, now);
      return json(payload, 200, { "cache-control": "no-store" });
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
      const sessionId = String(body?.session_id ?? `sess-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`).trim();
      if (!SESSION_ID_RE.test(sessionId)) return json({ error: "invalid session_id" }, 422);
      const sStub = env.AGENT_SESSIONS.get(env.AGENT_SESSIONS.idFromName(sessionId));
      const created = await sStub.fetch(
        new Request("https://agent-session/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, session_id: sessionId }),
        }),
      );
      return created;
    }

    const sm = pathname.match(/^\/sessions\/([^/]+)(?:\/(event|steer|interrupt|resume|ws))?$/);
    if (sm) {
      const [, sessionId, sub] = sm;
      if (!SESSION_ID_RE.test(sessionId)) return json({ error: "invalid session_id" }, 422);
      if (!env.AGENT_SESSIONS) return json({ error: "AGENT_SESSIONS binding not provisioned" }, 503);
      const sStub = env.AGENT_SESSIONS.get(env.AGENT_SESSIONS.idFromName(sessionId));

      if (!sub && request.method === "GET") {
        let auth = await authorizeAny(request, [env.LIVE_STATE_READ_TOKEN, env.LIVE_STATE_INGEST_TOKEN]);
        if (!auth.ok && !request.headers.has("authorization")) {
          auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
        }
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        return sStub.fetch(new Request("https://agent-session/state", { method: "GET" }));
      }
      if (sub === "ws") {
        let auth = await authorizeAny(
          request,
          [env.LIVE_STATE_READ_TOKEN, env.LIVE_STATE_INGEST_TOKEN],
          { allowWsSubprotocol: true },
        );
        if (!auth.ok && !request.headers.has("authorization") && !request.headers.has("sec-websocket-protocol")) {
          auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN, { allowWsSubprotocol: true });
        }
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        // A read credential (including the derived read cookie) is never a control credential.
        const write = await authorize(request, env.LIVE_STATE_INGEST_TOKEN, { allowWsSubprotocol: true });
        const headers = new Headers(request.headers);
        headers.delete("authorization");
        headers.delete("cookie");
        headers.delete("sec-websocket-protocol");
        headers.set("x-estate-session-control", write.ok ? "1" : "0");
        const res = await sStub.fetch(
          new Request("https://agent-session/ws", { method: "GET", headers }),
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

    if (pathname === "/api/atlas/atom" && request.method === "GET") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const id = url.searchParams.get("id") ?? "";
      if (!id) return json({ error: "id is required" }, 400);
      const snap = await (await stub.fetch(new Request("https://live-state/snapshot"))).json();
      const atom = projectAtlasAtom(snap, id, Date.now());
      return atom ? json(atom, 200, { "cache-control": "no-store" }) : json({ error: "capability not found" }, 404);
    }

    if (pathname === "/cms" && request.method === "GET") {
      return new Response(CMS_PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }
    if (pathname === "/api/cms/public" && request.method === "GET") {
      const site = url.searchParams.get("site") ?? "";
      const res = await stub.fetch(new Request(`https://live-state/cms/public?site=${encodeURIComponent(site)}`));
      return new Response(res.body, {
        status: res.status,
        headers: {
          "content-type": "application/json",
          "cache-control": res.ok ? "public, max-age=15, stale-while-revalidate=60" : "no-store",
          "access-control-allow-origin": "*",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (pathname === "/api/cms/state" && request.method === "GET") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const site = url.searchParams.get("site") ?? "";
      const res = await stub.fetch(new Request(`https://live-state/cms/state?site=${encodeURIComponent(site)}`));
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if ((pathname === "/api/cms/publish" || pathname === "/api/cms/rollback") && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const inner = pathname === "/api/cms/publish" ? "/cms/publish" : "/cms/rollback";
      const res = await stub.fetch(new Request(`https://live-state${inner}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: await request.text(),
      }));
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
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

    if ((pathname === "/api/learning" || pathname === "/api/learning/history") && request.method === "GET") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const now = Date.now();
      if (pathname === "/api/learning") {
        const response = await stub.fetch(new Request("https://live-state/snapshot"));
        if (!response.ok) return json({error:"snapshot unavailable"},503);
        const snap = await response.json();
        return json(projectLearningPortfolio(snap,true,true,now),200,{"cache-control":"no-store"});
      }
      const gh = githubReader({repo:env.FLEET_REPO ?? "chidionyema/idp",appId:env.FLEET_GH_APP_ID,privateKeyPem:env.FLEET_GH_APP_PEM});
      if (!gh) return json({error:"historical evidence reader unavailable"},503);
      const rows=[];
      // Explicit Founder request only. Bounded recent sample, never described as a complete census.
      const until=encodeURIComponent(new Date(now).toISOString());
      let reported=null;
      for(let page=1;page<=3;page++){
        const result=await gh.rest("GET",`/repos/${gh.repo}/actions/runs?status=completed&branch=main&created=%3C%3D${until}&per_page=100&page=${page}`);
        if(!result.ok||!Array.isArray(result.data?.workflow_runs))return json({error:"historical evidence unavailable"},503);
        if(reported===null)reported=result.data.total_count??null;
        rows.push(...result.data.workflow_runs);
        if(result.data.workflow_runs.length<100)break;
      }
      return json({sample:"bounded recent observations; not a complete inventory",reportedTotal:reported,
        ...historicalLearningReport(rows,now)},200,{"cache-control":"no-store"});
    }

    // Session accounting is read-only and restricted to the authenticated founder surface.
    if(pathname==="/api/session-account"&&request.method==="GET"){
      const auth=await authorizeRead(request,env.LIVE_STATE_READ_TOKEN);
      if(!auth.ok)return json({error:auth.error},auth.status);
      const id=url.searchParams.get("id")??"";
      if(!SESSION_ID_RE.test(id))return json({error:"invalid session"},422);
      if(!env.TOOL_GATEWAY)return json({error:"accounting unavailable"},503);
      const g=env.TOOL_GATEWAY.get(env.TOOL_GATEWAY.idFromName("tool-gateway"));
      const r=await g.fetch(new Request("https://tool-gateway/session-account?id="+encodeURIComponent(id)));
      return new Response(r.body,{status:r.status,headers:{"content-type":"application/json","cache-control":"no-store"}});
    }

    // --- Whole-Estate Control Theory Endpoints (#8847, #8415, #8184) ---------
    if (pathname === "/control/state" && request.method === "GET") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const snap = await (await stub.fetch(new Request("https://live-state/snapshot"))).json();
      const estimatedState = deriveEstateStateFromSnapshot(snap);
      estimatedState.session_evidence=await resolveSessionLineage(snap,estimatedState.session_evidence,async(sid,seqs)=>{
        if(!env.AGENT_SESSIONS)return null;
        const s=env.AGENT_SESSIONS.get(env.AGENT_SESSIONS.idFromName(sid));
        const r=await s.fetch(new Request("https://agent-session/evidence",{method:"POST",
          headers:{"content-type":"application/json"},body:JSON.stringify({event_seqs:seqs})}));
        return r.ok?r.json():null;
      });
      const decision = superviseEstate(estimatedState);
      const digestBuf = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify({ seq: snap.seq, decision })),
      );
      const receipt_sha256 = [...new Uint8Array(digestBuf)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return json(
        {
          seq: snap.seq,
          as_of: snap.as_of,
          estimated_state: estimatedState,
          decision,
          receipt_sha256,
        },
        200,
        { "cache-control": "no-store" },
      );
    }

    if (pathname === "/control/evaluate" && request.method === "POST") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      const mode = String(body?.mode || "supervise");
      let result;
      if (mode === "supervise") {
        result = superviseEstate(body?.state, body?.config);
      } else if (mode === "mpc") {
        result = simulateMpcHorizon(body || {});
      } else if (mode === "reconcile") {
        result = reconcileObservation(body || {});
      } else if (mode === "continuity") {
        result = body?.inventory?.schema === "meridian.continuity.capacity.v2" ? evaluateContinuityV2(body.inventory,Date.now()) : evaluateContinuity(body?.inventory, Date.now());
      } else if (mode === "survival") {
        result = survivalClock(body?.bounds,Date.now());
      } else if (mode === "recovery-plan") {
        const now = Date.now();
        result = continuityDecision({unsafe:body?.unsafe,withdrawal:body?.withdrawal,unsettled_effects:body?.unsettled_effects,
          placement:evaluateContinuityV2(body?.inventory,now),clock:survivalClock(body?.bounds,now)});
      } else if (mode === "sysid") {
        result = identifyLinearDynamics(body?.samples);
      } else {
        return json({ error: `unknown control mode: ${mode}` }, 422);
      }
      return json({ mode, result }, 200, { "cache-control": "no-store" });
    }

    // --- Kokoro voice for the founder surface (kokoro-voice.mjs): passkey session only ---
    if (pathname === "/voice/say" || pathname === "/voice/health") {
      const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      return handleVoice(request, env, { authorized: auth.ok });
    }

    // --- Universal Fleet Delivery Artery & 7-Test Certification (#7481, #8133, #9038) ---
    if (pathname.startsWith("/api/delivery/")) {
      const subPath = pathname.slice("/api".length);
      if (request.method === "GET") {
        let auth = await authorizeAny(request, [env.LIVE_STATE_READ_TOKEN, env.LIVE_STATE_INGEST_TOKEN]);
        if (!auth.ok && !request.headers.has("authorization")) {
          auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
        }
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        const res = await stub.fetch(new Request(`https://live-state${subPath}${url.search}`, { method: "GET" }));
        return new Response(res.body, {
          status: res.status,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      if (request.method === "POST") {
        const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        const res = await stub.fetch(
          new Request(`https://live-state${subPath}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: await request.text(),
          }),
        );
        return new Response(res.body, {
          status: res.status,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      return json({ error: "method not allowed" }, 405);
    }

    // --- Universal Founder Instruction Custody & Executable Given/When/Then (#8415, AEI) ---
    if (pathname === "/syncs" && request.method === "GET") {
      return new Response(SYNCS_PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        },
      });
    }
    if (pathname === "/aistudio" && request.method === "GET") {
      return new Response(AISTUDIO_PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        },
      });
    }
    if (pathname === "/instructions" && request.method === "GET") {
      return new Response(INSTRUCTIONS_PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        },
      });
    }
    if (pathname === "/issue-audit" && request.method === "GET") {
      return new Response(ISSUE_AUDIT_PAGE,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","x-frame-options":"DENY"}});
    }
    // Same ingest authority as the existing trace forced tick; no anonymous mutation.
    if (pathname === "/api/issue-audit/tick" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      if (!auth.ok) return json({error:auth.error},auth.status);
      const res=await stub.fetch(new Request("https://live-state/issue-audit/tick",{method:"POST"}));
      return new Response(res.body,{status:res.status,headers:{"content-type":"application/json","cache-control":"no-store"}});
    }
    if (pathname === "/api/issue-audit" && request.method === "GET") {
      const auth=await authorizeRead(request,env.LIVE_STATE_READ_TOKEN);
      if(!auth.ok)return json({error:auth.error},auth.status);
      const res=await stub.fetch(new Request("https://live-state/issue-audit/report"));
      return new Response(res.body,{status:res.status,headers:{"content-type":"application/json","cache-control":"no-store"}});
    }
    if (pathname === "/trace" && request.method === "GET") {
      return new Response(TRACE_PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        },
      });
    }
    // The certificate is public: predicate counts and verdicts only (#8415 ship contract).
    if (pathname === "/api/trace/certificate" && request.method === "GET") {
      const res = await stub.fetch(new Request("https://live-state/trace/certificate", { method: "GET" }));
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" } });
    }
    if (["/api/trace", "/api/trace/entity", "/api/trace/pending", "/api/trace/fitness", "/api/trace/export"].includes(pathname)) {
      if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
      let auth = await authorizeAny(request, [env.LIVE_STATE_READ_TOKEN, env.LIVE_STATE_INGEST_TOKEN]);
      if (!auth.ok && !request.headers.has("authorization")) auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const inner = pathname === "/api/trace" ? "/trace/view" : pathname.replace("/api/trace/", "/trace/");
      const res = await stub.fetch(new Request(`https://live-state${inner}${url.search}`, { method: "GET" }));
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    // The writer door for observers without a GitHub identity (AEI on any host, agents): the ingest
    // credential and the spine's own admission (Conscience) rules. Restore and a forced tick (the
    // second home's recovery) take the same credential.
    if ((pathname === "/api/trace/append" || pathname === "/api/trace/restore" || pathname === "/api/trace/tick") && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const res = await stub.fetch(
        new Request(`https://live-state${pathname.replace("/api/trace/", "/trace/")}`, { method: "POST", headers: { "content-type": "application/json" }, body: await request.text() }),
      );
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    // Attestations: a GitHub Actions OIDC token from a workflow on main, and nothing else. The
    // identity and run come from the verified token; the Durable Object checks each role.
    if (pathname === "/api/trace/attest" && request.method === "POST") {
      const header = request.headers.get("authorization") ?? "";
      if (!header.startsWith("Bearer ") || header.slice(7).split(".").length !== 3) return json({ error: "attestations take a GitHub Actions OIDC token" }, 401);
      const v = await verifyGithubOidc(header.slice(7), { jwks: env.__jwks ?? GITHUB_JWKS, repository: env.FLEET_REPO ?? FLEET_REPO });
      if (!v.ok) return json({ error: v.error }, 401);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      const res = await stub.fetch(
        new Request("https://live-state/trace/attest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identity: v.identity, claims: v.claims, body }) }),
      );
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    // Founder doors: a prompt typed on this surface, or sent to the estate's Telegram bot, becomes an instruction here.
    // Each names its raiser from a credential the edge checks, and each is ENFORCED only after the ledger read the prompt back.
    if ((pathname === "/api/instructions/founder" || pathname === "/api/instructions/telegram") && request.method === "POST") {
      const isTelegram = pathname.endsWith("/telegram");
      let text = "";
      let session = "";
      if (isTelegram) {
        // Telegram sends its secret in a header; only the founder's chat counts. Unprovisioned secrets fail closed.
        if (!env.TELEGRAM_WEBHOOK_SECRET || !env.TELEGRAM_FOUNDER_CHAT_ID) return json({ error: "telegram door not provisioned" }, 503);
        const got = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
        if (got.length === 0 || !(await sameSecret(got, env.TELEGRAM_WEBHOOK_SECRET))) return json({ error: "unauthorized" }, 401);
        let upd;
        try {
          upd = await request.json();
        } catch {
          return json({ error: "body is not JSON" }, 400);
        }
        const msg = upd?.message;
        if (!msg || typeof msg.text !== "string") return json({ ok: true, ignored: "not a text message" }, 200);
        if (String(msg.chat?.id) !== String(env.TELEGRAM_FOUNDER_CHAT_ID) || String(msg.from?.id) !== String(env.TELEGRAM_FOUNDER_CHAT_ID)) return json({ ok: true, ignored: "not the founder" }, 200);
        text = msg.text;
        session = `telegram-${upd.update_id}-${msg.message_id}`;
      } else {
        // The founder's passkey session cookie only: no Authorization header, and the request must come from this origin.
        if (request.headers.has("authorization")) return json({ error: "the founder door takes the founder session" }, 401);
        const auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        if (request.headers.get("origin") !== url.origin) return json({ error: "cross-origin capture refused" }, 403);
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ error: "body is not JSON" }, 400);
        }
        if (typeof body?.text !== "string") return json({ error: "text required" }, 422);
        text = body.text;
        session = `founder-surface-${Date.now()}`;
      }
      const surface = isTelegram ? "surface:telegram" : "surface:live.meridianlabs.cloud";
      const res = await stub.fetch(new Request("https://live-state/instructions/intake", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ verbatim_text: text, surface, provider: isTelegram ? "telegram" : "meridian-edge", issuer: "founder", actor: isTelegram ? "edge:telegram-door" : "edge:founder-door", attested_actor: true, session_id: session }) }));
      const out = await res.json().catch(() => ({}));
      if (res.status < 300 && out.instruction?.instruction_id) {
        const receipt = await (async () => {
          const d = new TextEncoder().encode(`${out.instruction.instruction_id}|${out.instruction.verbatim_sha256}|${surface}`);
          return [...new Uint8Array(await crypto.subtle.digest("SHA-256", d))].map((b) => b.toString(16).padStart(2, "0")).join("");
        })();
        await stub.fetch(new Request("https://live-state/instructions/coverage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ surface_id: surface, provider: isTelegram ? "telegram" : "meridian-edge", status: "ENFORCED", door: isTelegram ? "Telegram webhook (secret header, founder chat only) -> ledger intake" : "founder session cookie, same-origin POST -> ledger intake", falsifier_receipt_sha256: receipt, notes: `instruction ${out.instruction.instruction_id}` }) }));
        return json({ ok: true, instruction_id: out.instruction.instruction_id, verbatim_sha256: out.instruction.verbatim_sha256, status: out.instruction.status, scenarios: (out.instruction.scenarios ?? []).length, deduplicated: out.deduplicated === true }, 200);
      }
      return json({ error: out.error ?? "ledger refused the instruction", detail: out.detail ?? null }, res.status >= 400 ? res.status : 422);
    }
    if (pathname.startsWith("/api/instructions/")) {
      const subPath = pathname.slice("/api".length);
      if (request.method === "GET") {
        let auth = await authorizeAny(request, [env.LIVE_STATE_READ_TOKEN, env.LIVE_STATE_INGEST_TOKEN]);
        if (!auth.ok && !request.headers.has("authorization")) {
          auth = await authorizeRead(request, env.LIVE_STATE_READ_TOKEN);
        }
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        const res = await stub.fetch(new Request(`https://live-state${subPath}${url.search}`, { method: "GET" }));
        return new Response(res.body, {
          status: res.status,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      if (request.method === "POST") {
        const isVerify = /^\/instructions\/[^/]+\/scenarios\/[^/]+\/verify$/.test(subPath);
        const header = request.headers.get("authorization") ?? "";
        let bodyText;
        if (isVerify) {
          // Closing a scenario takes a GitHub Actions OIDC identity from a workflow on main; the ingest token alone is
          // not a verifier. The identity comes from the verified token, never from the body.
          if (!header.startsWith("Bearer ") || header.slice(7).split(".").length !== 3) return json({ error: "VERIFIER_NOT_ATTESTED", detail: "verification takes a GitHub Actions OIDC token" }, 403);
          const v = await verifyGithubOidc(header.slice(7), { jwks: env.__jwks ?? GITHUB_JWKS, repository: env.FLEET_REPO ?? FLEET_REPO });
          if (!v.ok) return json({ error: "VERIFIER_NOT_ATTESTED", detail: v.error }, 403);
          let parsed;
          try {
            parsed = JSON.parse(await request.text());
          } catch {
            return json({ error: "body is not JSON" }, 400);
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "body must be an object" }, 400);
          bodyText = JSON.stringify({ ...parsed, attested_identity: v.identity });
        } else if ((subPath === "/instructions/intake" || subPath === "/instructions/work-packet") && header.startsWith("Bearer ") && header.slice(7).split(".").length === 3) {
          // A workflow raising or claiming an instruction is named by its verified identity, so it can never be its own independent verifier.
          const v = await verifyGithubOidc(header.slice(7), { jwks: env.__jwks ?? GITHUB_JWKS, repository: env.FLEET_REPO ?? FLEET_REPO });
          if (!v.ok) return json({ error: "UNAUTHORIZED_WORKFLOW", detail: v.error }, 401);
          let parsed;
          try {
            parsed = JSON.parse(await request.text());
          } catch {
            return json({ error: "body is not JSON" }, 400);
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "body must be an object" }, 400);
          delete parsed.attested_actor;
          bodyText = JSON.stringify({ ...parsed, attested_identity: v.identity });
        } else {
          const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
          if (!auth.ok) return json({ error: auth.error }, auth.status);
          bodyText = await request.text();
          try {
            const parsed = JSON.parse(bodyText);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && ("attested_identity" in parsed || "attested_actor" in parsed)) {
              delete parsed.attested_identity;
              delete parsed.attested_actor;
              bodyText = JSON.stringify(parsed);
            }
          } catch {
            /* the Durable Object refuses a body that is not JSON */
          }
        }
        const res = await stub.fetch(
          new Request(`https://live-state${subPath}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: bodyText,
          }),
        );
        return new Response(res.body, {
          status: res.status,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      return json({ error: "method not allowed" }, 405);
    }

    return json({ error: "not found" }, 404);
  },

  /** The edge's own clock (wrangler.toml [triggers]): redeliver lapsed fleet exchanges every minute. */
  async scheduled(_event, env, ctx) {
    if(env.DEPLOYMENT_RING==="staging")return;
    // The edge keeps the clocks GitHub's cron cannot (idp#9260): a clocked workflow's own declared cron decides when it is dispatched;
    // a refusal is logged by name and the minute's beat goes to /syncs so the founder sees the clock alive or dead.
    ctx.waitUntil((async () => {
      const gh = githubReader({ repo: env.FLEET_REPO ?? "chidionyema/idp", appId: env.FLEET_GH_APP_ID, privateKeyPem: env.FLEET_GH_APP_PEM });
      const { results, beat } = await runEdgeCrons({ gh, nowMs: Date.now(), files: clockedFiles(env.EDGE_CLOCKED), recoverRelease:async()=>{
        if(!env.LIVE_STATE)return {state:"UNKNOWN",reason:"live-state custody unavailable"};
        const r=await env.LIVE_STATE.get(env.LIVE_STATE.idFromName("estate")).fetch(new Request("https://live-state/release-recovery/tick",{method:"POST"}));
        return r.ok?await r.json():{state:"UNKNOWN",reason:"release recovery HTTP "+r.status};
      } });
      for (const r of results) if (!r.ok) console.error(`FAIL edge-cron ${r.name}: ${r.error}`);
      if (env.LIVE_STATE) await env.LIVE_STATE.get(env.LIVE_STATE.idFromName("estate")).fetch(new Request("https://live-state/heartbeats", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([beat]) }));
    })().catch((e) => console.error(`FAIL edge-cron: ${String(e?.message ?? e).slice(0, 160)}`)));
    // Founder instructions written on GitHub by any agent surface enter the ledger within a minute.
    if (env.TOOL_GATEWAY && env.LIVE_STATE) ctx.waitUntil(runInstructionIntake(env).catch(() => {}));
    // The trace spine's minute: GitHub's live state, one replay page, one Generaliser tick (#8415).
    if (env.LIVE_STATE) {
      const ls = env.LIVE_STATE.get(env.LIVE_STATE.idFromName("estate"));
      ctx.waitUntil(ls.fetch(new Request("https://live-state/trace/tick", { method: "POST" })).catch(() => {}));
      ctx.waitUntil(ls.fetch(new Request("https://live-state/issue-audit/tick",{method:"POST"})).catch(e=>console.error("issue audit tick",String(e))));
    }
    if (!env.FLEET_EXCHANGE) return;
    const xStub = env.FLEET_EXCHANGE.get(env.FLEET_EXCHANGE.idFromName("fleet-exchange"));
    ctx.waitUntil(xStub.fetch(new Request("https://fleet-exchange/tick", { method: "POST" })));
  },
};
