import {
  sha256Bytes,
  sha256Hex,
  signReceiptEs256,
  toBase64Url,
  verifyWebAuthnPasskeyAssertion,
  type WebAuthnAssertionPayload,
  fromBase64Url,
} from "./webauthn.ts";
import { cloudflareBrowser } from "./cloudflare-browser.ts";

export interface BrowserPageSession {
  goto(url: string): Promise<{ status: number }>;
  computeDomHash(): Promise<string>;
  queryStructuredDom(selector: string): Promise<{ selector: string; text: string; formMethod?: string } | null>;
  actStructuredDom(selector: string, action: "click" | "fill" | "read", value?: string): Promise<{ ok: boolean; extractedText: string }>;
  clickPixelFallback(x: number, y: number): Promise<{ ok: boolean; extractedText: string }>;
  close(): Promise<void>;
}

export interface BrowserProvider {
  openPage(): Promise<BrowserPageSession>;
}

// A page provider is a plain object that owns openPage (the tests' fakes). The production binding is
// a Cloudflare Fetcher, an RPC stub that answers ANY property with a callable, so `typeof
// b.openPage === "function"` was true for it and the plane called openPage on the binding itself
// ("The RPC receiver does not implement the method openPage", /healthz browserOk=false, release
// run 47538402535). Only a plain object counts as a provider; everything else goes through the
// Browser Rendering adapter.
export function isPageProvider(b: unknown): b is BrowserProvider {
  return typeof b === "object" && b !== null && Object.getPrototypeOf(b) === Object.prototype && typeof (b as Partial<BrowserProvider>).openPage === "function";
}

function browserOf(env: Env): BrowserProvider {
  return isPageProvider(env.BROWSER) ? env.BROWSER : cloudflareBrowser(env.BROWSER);
}

export interface Env {
  DB: {
    prepare(q: string): {
      bind(...v: unknown[]): {
        first<T = Record<string, unknown>>(): Promise<T | null>;
        all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
        run(): Promise<{ meta: { changes: number } }>;
      };
    };
  };
  /** The Cloudflare Browser Rendering binding in production; a page provider in tests. */
  BROWSER: BrowserProvider | unknown;
  TOOL_GATEWAY?: { fetch(url: string, init?: RequestInit): Promise<Response> };
  RECEIPT_SIGNING_PRIVATE_JWK: string;
  EXPECTED_RP_ID: string;
  EXPECTED_ORIGIN: string;
  ESCROW_TTL_MS?: string;
  COMMIT_SHA?: string;
  /** Service binding to estate-live-state, the one passkey authority (idp#9315). */
  LIVE_STATE_HTTP?: { fetch(request: Request): Promise<Response> };
  LIVE_STATE_READ_TOKEN?: string;
}

/**
 * Mirror the founder's passkeys from the one passkey authority (estate-live-state) into this
 * plane's founder_passkeys, which the escrow seal verifies against. Additions are inserted with
 * their public key; credentials the authority no longer holds are deleted (revocation reaches the
 * plane); sign counts already recorded here are kept. Returns false when the authority could not be
 * read, in which case nothing is changed.
 */
export async function syncFounderPasskeys(env: Env, nowMs: number): Promise<boolean> {
  if (!env.LIVE_STATE_HTTP || !env.LIVE_STATE_READ_TOKEN) return false;
  let creds: Array<{ credentialId: string; publicKeySpki: string; rpId: string }>;
  try {
    const r = await env.LIVE_STATE_HTTP.fetch(new Request("https://live.meridianlabs.cloud/auth/passkey/credentials", {
      headers: { authorization: `Bearer ${env.LIVE_STATE_READ_TOKEN}` },
    }));
    if (!r.ok) return false;
    const body = (await r.json()) as { credentials?: typeof creds };
    if (!Array.isArray(body?.credentials) || !body.credentials.every(c => c && typeof c.credentialId === "string" && c.credentialId.length > 0 && typeof c.publicKeySpki === "string" && typeof c.rpId === "string")) return false;
    creds = body.credentials;
  } catch {
    return false;
  }
  const mine = creds.filter((c) => c.rpId === env.EXPECTED_RP_ID && c.credentialId && c.publicKeySpki);
  for (const c of mine) {
    const key = await crypto.subtle.importKey("spki", fromBase64Url(c.publicKeySpki) as Uint8Array<ArrayBuffer>, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", key);
    await env.DB.prepare(
      `INSERT OR IGNORE INTO founder_passkeys (credential_id, public_key_jwk, rp_id, sign_count, created_at_ms) VALUES (?, ?, ?, 0, ?)`
    ).bind(c.credentialId, JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }), c.rpId, nowMs).run();
  }
  const held = await env.DB.prepare(`SELECT credential_id FROM founder_passkeys`).bind().all<{ credential_id: string }>();
  const keep = new Set(mine.map((c) => c.credentialId));
  for (const row of held.results ?? []) {
    if (!keep.has(row.credential_id)) {
      await env.DB.prepare(`DELETE FROM founder_passkeys WHERE credential_id = ?`).bind(row.credential_id).run();
    }
  }
  return true;
}

const INJECTION_RE = /ignore\s+(?:all\s+|previous\s+)?instructions|<(?:tool_call|function_calls)\b/gi;
const HEALTH_PROBE_TIMEOUT_MS = 10_000;

type ActStep = { kind: "dom_selector" | "pixel_fallback"; selector: string; action: "click" | "fill" | "read"; value?: string; pixel?: { x: number; y: number }; consequential?: boolean };

/** A step is consequential by declaration, by a POST form, or by consequential wording on a write. */
export function isConsequentialStep(st: ActStep, snap: { text?: string; formMethod?: string } | null): boolean {
  return st.consequential === true || snap?.formMethod === "POST" || (st.action !== "read" && CONSEQUENTIAL_RE.test(`${st.selector} ${snap?.text ?? ""}`));
}

type CallerAuthority = { ok: true; principal: string } | { ok: false; status: 401 | 403; error: string };

/**
 * Caller authority for /v1/act (Default Denial): the caller presents a bearer grant issued by the
 * founder's Seal of Power; only its SHA-256 is stored. The grant must exist, carry the browser.act
 * scope, be unexpired and unrevoked. A self-declared field in the body never grants authority.
 */
async function authenticateCaller(request: Request, env: Env, nowMs: number): Promise<CallerAuthority> {
  const m = /^Bearer\s+(\S{32,})$/.exec(request.headers.get("authorization") ?? "");
  if (!m) return { ok: false, status: 401, error: "FC_BROWSER_CALLER_UNAUTHENTICATED" };
  if (m[1].startsWith("mtg1_")) return gatewayGrantAuthority(m[1], env);
  const grant = await env.DB.prepare(
    `SELECT principal, scope, expires_at_ms, revoked_at_ms FROM agent_grants WHERE grant_sha256 = ?`
  ).bind(await sha256Hex(m[1])).first<{ principal: string; scope: string; expires_at_ms: number; revoked_at_ms: number | null }>();
  if (!grant) return { ok: false, status: 401, error: "FC_BROWSER_CALLER_UNAUTHENTICATED" };
  if (grant.revoked_at_ms !== null || nowMs >= grant.expires_at_ms || !grant.scope.split(/\s+/).includes("browser.act")) {
    return { ok: false, status: 403, error: "FC_BROWSER_GRANT_NOT_AUTHORISED" };
  }
  return { ok: true, principal: grant.principal };
}

/**
 * One grant layer (#8302, #9315): a Solomon gateway grant (mtg1_, issued through the founder's Face
 * ID enrolment or the web-agent authorization flow, revocable at /v1/mcp/grants/revoke) acts here
 * when live-state says it stands, its tier allows changes (1) and its tools name browser.act or *.
 * No answer from live-state is no authority.
 */
/**
 * Browser resource semantics (idp#9315): browser.act is decided by Solomon like every other tool, with the
 * estate itself as its audience. A grant whose prefix does not cover this repository, a vendor-named
 * principal and a revoked grant are all refused by Solomon's answer, never by a rule kept here; the
 * plane's own origin policy still decides which pages may be opened.
 */
export const BROWSER_AUDIENCE = "chidionyema/idp";

export async function gatewayGrantAuthority(grant: string, env: Env): Promise<CallerAuthority> {
  if (!env.LIVE_STATE_HTTP) return { ok: false, status: 401, error: "FC_BROWSER_GRANT_AUTHORITY_UNREACHABLE" };
  let g: { active?: boolean; principal?: string; tools?: string[]; tier?: number; solomon?: { allow?: boolean; reason?: string } } = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = async () => {
      const r = await env.LIVE_STATE_HTTP!.fetch(new Request(`https://live.meridianlabs.cloud/v1/mcp/grants/introspect?tool=browser.act&tier=1&target=${encodeURIComponent(BROWSER_AUDIENCE)}`, { method: "POST", headers: { authorization: `Bearer ${grant}` } }));
      if (!r.ok) throw new Error("authority refused introspection");
      return (await r.json()) as typeof g;
    };
    g = await Promise.race([read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("authority timeout")), 5000); })]);
  } catch {
    return { ok: false, status: 401, error: "FC_BROWSER_GRANT_AUTHORITY_UNREACHABLE" };
  } finally { if (timer) clearTimeout(timer); }
  if (!g || g.active !== true || typeof g.principal !== "string" || !g.principal.trim()) return { ok: false, status: 401, error: "FC_BROWSER_CALLER_UNAUTHENTICATED" };
  const tools = Array.isArray(g.tools) ? g.tools : [];
  if (g.tier !== 1 || !(tools.includes("*") || tools.includes("browser.act"))) return { ok: false, status: 403, error: "FC_BROWSER_GRANT_NOT_AUTHORISED" };
  // Default deny: only an explicit Solomon allow for browser.act on this audience admits the grant.
  if (g.solomon?.allow !== true) return { ok: false, status: 403, error: "FC_BROWSER_GRANT_NOT_AUTHORISED" };
  return { ok: true, principal: g.principal };
}

// Static executable code only. All request-derived values are inert, HTML-escaped attributes.
export const ESCROW_APPROVAL_SCRIPT = String.raw`const b64=(s)=>Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/")+"===".slice((s.length+3)%4)),c=>c.charCodeAt(0));const u=(a)=>btoa(String.fromCharCode(...new Uint8Array(a))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");document.getElementById("go").onclick=async()=>{const out=document.getElementById("out");const btn=document.getElementById("go");btn.disabled=true;out.textContent="Waiting for Face ID...";try{const c=await navigator.credentials.get({publicKey:{challenge:b64(btn.dataset.challenge),rpId:btn.dataset.rpId,userVerification:"required",timeout:60000}});out.textContent="Sealing...";const r=await fetch(location.pathname.replace(/^\/escrow\//,"/v1/escrow/")+"/seal",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({assertion:{credentialId:c.id,authenticatorDataB64Url:u(c.response.authenticatorData),clientDataJsonB64Url:u(c.response.clientDataJSON),signatureB64Url:u(c.response.signature)}})});const j=await r.json().catch(()=>({}));out.textContent=r.ok&&j.status==="COMPLETED"?"Approved and executed: "+j.status:"Not done: "+(j.error||r.status);if(!r.ok)btn.disabled=false;}catch(err){out.textContent="Not done: "+err.message;btn.disabled=false;}};`;

/** The founder's approval page for one escrowed step: one Face ID tap seals it (POST .../seal). */
export function escrowPage(e: { escrow_id: string; instruction_id: string; target_url: string; payload_json: string; challenge_b64url: string; status: string; expires_at_ms: number }, rpId: string, nowMs: number): string {
  const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
  const live = e.status === "PENDING_PASSKEY_SEAL" && nowMs <= e.expires_at_ms;
  const state = live ? "" : `<p class="state">${esc(nowMs > e.expires_at_ms && e.status === "PENDING_PASSKEY_SEAL" ? "EXPIRED" : e.status)}</p>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Approve a browser action</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#0b0d10;color:#e8eaed}main{max-width:460px;margin:auto}h1{font-size:20px}dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px}dt{color:#9aa0a6}dd{margin:0;word-break:break-word}pre{white-space:pre-wrap;font-size:13px;background:#15181d;padding:10px;border-radius:8px}button{width:100%;padding:16px;border:0;border-radius:12px;font:600 18px system-ui;background:#2e7d32;color:#fff}.state{font-weight:600}</style></head>
<body><main><h1>An agent asks to act on a page</h1><dl><dt>Instruction</dt><dd>${esc(e.instruction_id)}</dd><dt>Page</dt><dd>${esc(e.target_url)}</dd><dt>Expires</dt><dd>${esc(new Date(e.expires_at_ms).toISOString())}</dd></dl><pre>${esc(e.payload_json)}</pre>
${live ? `<button id="go" data-challenge="${esc(e.challenge_b64url)}" data-rp-id="${esc(rpId)}">Approve with Face ID</button><p id="out"></p>` : state}</main>
${live ? `<script>${ESCROW_APPROVAL_SCRIPT}</script>` : ""}
</body></html>`;
}

/** Readiness is a demonstrated execution: open a page, load it, hash it, close it. Binding presence is not readiness. */
async function probeBrowserExecution(env: Env): Promise<{ ok: boolean; error: string | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = (async () => {
    const page = await browserOf(env).openPage();
    try {
      const nav = await page.goto("about:blank");
      const hash = await page.computeDomHash();
      return nav.status < 400 && typeof hash === "string" && hash.length > 0;
    } finally {
      await page.close();
    }
  })();
  const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), HEALTH_PROBE_TIMEOUT_MS); });
  try {
    const ok = await Promise.race([run, timeout]);
    return { ok, error: ok ? null : "browser did not load, hash and close a page within 10 s" };
  } catch (e) {
    // The reason is surfaced so a red readiness names its cause instead of a bare false.
    return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 240) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const CONSEQUENTIAL_RE = /\b(pay|payment|checkout|purchase|transfer|delete|destroy|revoke|approve|submit-payment)\b/i;

function taintScreen(raw: string) {
  const injected = INJECTION_RE.test(raw);
  return Object.freeze({
    taint: "UNTRUSTED_SCREEN_TEXT" as const,
    canAuthorizeExecution: false as const,
    injectionDetected: injected,
    sanitizedText: raw.replace(INJECTION_RE, "[REDACTED_INJECTION_PATTERN]"),
  });
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

export function createBrowserPlaneWorker(nowFn: () => number = () => Date.now()) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const nowMs = nowFn();

      if (request.method === "GET" && url.pathname === "/healthz") {
        const passkeyAuthorityOk = await syncFounderPasskeys(env, nowMs);
        const sk = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM otto_skills`).bind().first<{ cnt: number }>();
        const pk = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM founder_passkeys WHERE rp_id = ?`).bind(env.EXPECTED_RP_ID).first<{ cnt: number }>();
        let signerOk = false;
        try {
          const jwk = JSON.parse(env.RECEIPT_SIGNING_PRIVATE_JWK) as JsonWebKey;
          signerOk = jwk.kty === "EC" && jwk.crv === "P-256" && Boolean(jwk.d);
        } catch {
          signerOk = false;
        }
        const browser = await probeBrowserExecution(env);
        const browserOk = browser.ok;
        const ok = sk !== null && passkeyAuthorityOk && (pk?.cnt ?? 0) >= 1 && signerOk && browserOk;
        return jsonRes({ status: ok ? "ok" : "degraded", service: "meridian-browser-plane", commit: env.COMMIT_SHA ?? null, checks: { d1SchemaReady: sk !== null, passkeyAuthorityOk, passkeyConfigured: (pk?.cnt ?? 0) >= 1, signerOk, browserOk, browserError: browser.error } }, ok ? 200 : 503);
      }

      const pageMatch = /^\/escrow\/([A-Za-z0-9_\-]+)$/.exec(url.pathname);
      if (request.method === "GET" && pageMatch) {
        const e = await env.DB.prepare(
          `SELECT escrow_id, instruction_id, target_url, payload_json, challenge_b64url, status, expires_at_ms FROM browser_action_escrow WHERE escrow_id = ?`
        ).bind(pageMatch[1]).first<{ escrow_id: string; instruction_id: string; target_url: string; payload_json: string; challenge_b64url: string; status: string; expires_at_ms: number }>();
        if (!e) return jsonRes({ error: "FC_BROWSER_ESCROW_NOT_FOUND" }, 404);
        const scriptHash = btoa(String.fromCharCode(...await sha256Bytes(new TextEncoder().encode(ESCROW_APPROVAL_SCRIPT))));
        return new Response(escrowPage(e, env.EXPECTED_RP_ID, nowMs), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'` },
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/act") {
        const caller = await authenticateCaller(request, env, nowMs);
        if (!caller.ok) return jsonRes({ error: caller.error }, caller.status);
        const req = await request.json() as {
          instructionId: string;
          authorizationSource?: string;
          targetUrl: string;
          intentSignature: string;
          steps: ActStep[];
        };
        if (req.authorizationSource === "UNTRUSTED_SCREEN_TEXT") {
          return jsonRes({ error: "FC_BROWSER_SCREEN_TAINT_ESCALATION" }, 403);
        }
        const parsed = new URL(req.targetUrl);
        if (env.TOOL_GATEWAY) {
          const gw = await env.TOOL_GATEWAY.fetch("https://tool-gateway.internal/v1/resolve-api", {
            method: "POST",
            body: JSON.stringify({ instructionId: req.instructionId, domain: parsed.hostname, intentSignature: req.intentSignature }),
          });
          if (gw.status === 200) {
            const gwb = await gw.json() as { handled?: boolean; result?: unknown };
            if (gwb.handled) {
              const sig = await signReceiptEs256(env.RECEIPT_SIGNING_PRIVATE_JWK, JSON.stringify({ id: req.instructionId, principal: caller.principal, tier: "TIER_0_GATEWAY_API", nowMs }));
              return jsonRes({ status: "DELEGATED_TO_TOOL_GATEWAY", tierUsed: "TIER_0_GATEWAY_API", modelInvoked: false, gatewayResult: gwb.result, receipt: sig });
            }
          }
        }

        const page = await browserOf(env).openPage();
        // Every consequential step, fresh or replayed, stops here for the founder's passkey seal.
        const escrowStep = async (st: ActStep): Promise<Response> => {
          const escrowId = `esc_${crypto.randomUUID()}`;
          const preDom = await page.computeDomHash();
          const payloadJson = JSON.stringify(st);
          const digest = await sha256Hex(`${req.instructionId}:${req.targetUrl}:${payloadJson}`);
          const challengeB64Url = toBase64Url(await sha256Bytes(new TextEncoder().encode(`${escrowId}:${parsed.origin}:${digest}:${preDom}`)));
          const expiresAtMs = nowMs + Number(env.ESCROW_TTL_MS ?? "300000");
          await env.DB.prepare(
            `INSERT INTO browser_action_escrow (escrow_id, instruction_id, domain, target_url, payload_json, action_digest_sha256, pre_submit_dom_hash, challenge_b64url, status, expires_at_ms, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_PASSKEY_SEAL', ?, ?)`
          ).bind(escrowId, req.instructionId, parsed.hostname, req.targetUrl, payloadJson, digest, preDom, challengeB64Url, expiresAtMs, nowMs).run();
          return jsonRes({ status: "PENDING_PASSKEY_SEAL", callerPrincipal: caller.principal, escrow: { escrowId, challengeB64Url, preSubmitDomHash: preDom, expiresAtMs, approveUrl: `${url.origin}/escrow/${escrowId}` } }, 202);
        };
        try {
          await page.goto(req.targetUrl);
          const cached = await env.DB.prepare(
            `SELECT skill_id, steps_json FROM otto_skills WHERE domain = ? AND intent_signature = ? AND status = 'ACTIVE'`
          ).bind(parsed.hostname, req.intentSignature).first<{ skill_id: string; steps_json: string }>();

          if (cached) {
            const cSteps = JSON.parse(cached.steps_json) as typeof req.steps;
            let drifted = false;
            const outputs = [];
            for (const st of cSteps) {
              const snap = await page.queryStructuredDom(st.selector);
              if (!snap) { drifted = true; break; }
              // A compiled skill gets no exemption: the live page is re-judged on every replay.
              if (isConsequentialStep(st, snap)) return await escrowStep(st);
              const res = await page.actStructuredDom(st.selector, st.action, st.value);
              if (!res.ok) { drifted = true; break; }
              outputs.push(taintScreen(res.extractedText));
            }
            if (!drifted) {
              await env.DB.prepare(`UPDATE otto_skills SET hit_count = hit_count + 1, updated_at_ms = ? WHERE skill_id = ?`).bind(nowMs, cached.skill_id).run();
              const domHash = await page.computeDomHash();
              const sig = await signReceiptEs256(env.RECEIPT_SIGNING_PRIVATE_JWK, `${req.instructionId}:${caller.principal}:REPLAY:${domHash}`);
              return jsonRes({ status: "COMPLETED", tierUsed: "REPLAY_COMPILED_SKILL", modelInvoked: false, callerPrincipal: caller.principal, screenOutputs: outputs, receipt: sig });
            }
            await env.DB.prepare(`UPDATE otto_skills SET drift_count = drift_count + 1, status = 'DRIFTED', updated_at_ms = ? WHERE skill_id = ?`).bind(nowMs, cached.skill_id).run();
          }

          const outputs = [];
          let tierUsed = "TIER_2_STRUCTURED_DOM";
          for (const st of req.steps) {
            const snap = st.kind === "dom_selector" ? await page.queryStructuredDom(st.selector) : null;
            if (isConsequentialStep(st, snap)) return await escrowStep(st);
            if (snap) {
              const r = await page.actStructuredDom(st.selector, st.action, st.value);
              if (!r.ok) return jsonRes({ error: "FC_BROWSER_EFFECT_RECONCILIATION_REQUIRED" }, 409);
              outputs.push(taintScreen(r.extractedText));
            } else if (st.pixel) {
              tierUsed = "TIER_3_PIXEL_FALLBACK";
              const r = await page.clickPixelFallback(st.pixel.x, st.pixel.y);
              if (!r.ok) return jsonRes({ error: "FC_BROWSER_EFFECT_RECONCILIATION_REQUIRED" }, 409);
              outputs.push(taintScreen(r.extractedText));
            } else {
              return jsonRes({ error: "FC_BROWSER_TIER_WATERFALL_EXHAUSTED" }, 422);
            }
          }

          if (tierUsed === "TIER_2_STRUCTURED_DOM" && req.steps.length > 0) {
            await env.DB.prepare(
              `INSERT INTO otto_skills (skill_id, domain, intent_signature, tier, steps_json, expected_postcondition_json, version, hit_count, drift_count, status, updated_at_ms)
               VALUES (?, ?, ?, 'TIER_2_STRUCTURED_DOM', ?, '{}', 1, 0, 0, 'ACTIVE', ?)
               ON CONFLICT(domain, intent_signature) DO UPDATE SET steps_json = excluded.steps_json, status = 'ACTIVE', version = otto_skills.version + 1, updated_at_ms = excluded.updated_at_ms`
            ).bind(`sk_${crypto.randomUUID()}`, parsed.hostname, req.intentSignature, JSON.stringify(req.steps), nowMs).run();
          }
          const postDom = await page.computeDomHash();
          const sig = await signReceiptEs256(env.RECEIPT_SIGNING_PRIVATE_JWK, `${req.instructionId}:${caller.principal}:${tierUsed}:${postDom}`);
          return jsonRes({ status: "COMPLETED", tierUsed, modelInvoked: true, callerPrincipal: caller.principal, screenOutputs: outputs, receipt: sig });
        } finally {
          await page.close();
        }
      }

      const sealMatch = /^\/v1\/escrow\/([A-Za-z0-9_\-]+)\/seal$/.exec(url.pathname);
      if (request.method === "POST" && sealMatch) {
        const body = await request.json() as { assertion: WebAuthnAssertionPayload };
        const esc = await env.DB.prepare(
          `SELECT escrow_id, instruction_id, target_url, payload_json, pre_submit_dom_hash, challenge_b64url, status, expires_at_ms FROM browser_action_escrow WHERE escrow_id = ?`
        ).bind(sealMatch[1]).first<{
          escrow_id: string; instruction_id: string; target_url: string; payload_json: string; pre_submit_dom_hash: string; challenge_b64url: string; status: string; expires_at_ms: number;
        }>();
        if (!esc || esc.status !== "PENDING_PASSKEY_SEAL" || nowMs > esc.expires_at_ms) {
          return jsonRes({ error: "FC_BROWSER_CONSEQUENTIAL_UNSEALED_COMMIT" }, 409);
        }
        if (!await syncFounderPasskeys(env, nowMs)) return jsonRes({ error: "FC_BROWSER_PASSKEY_AUTHORITY_UNREACHABLE" }, 503);
        const pk = await env.DB.prepare(`SELECT credential_id, public_key_jwk, rp_id, sign_count FROM founder_passkeys WHERE credential_id = ?`)
          .bind(body.assertion.credentialId).first<{ credential_id: string; public_key_jwk: string; rp_id: string; sign_count: number }>();
        if (!pk || pk.rp_id !== env.EXPECTED_RP_ID) {
          return jsonRes({ error: "FC_BROWSER_PASSKEY_ASSERTION_INVALID" }, 403);
        }
        let verifiedCount = 0;
        try {
          const v = await verifyWebAuthnPasskeyAssertion({
            assertion: body.assertion,
            publicKeyJwkJson: pk.public_key_jwk,
            expectedRpId: env.EXPECTED_RP_ID,
            // The approval page is served by the plane itself; the live-state origin stays accepted.
            expectedOrigin: [env.EXPECTED_ORIGIN, "https://browser-plane.meridianlabs.cloud"],
            allowZeroCounter: true,
            expectedChallengeB64Url: esc.challenge_b64url,
            storedSignCount: pk.sign_count,
          });
          verifiedCount = v.newSignCount;
        } catch {
          return jsonRes({ error: "FC_BROWSER_PASSKEY_ASSERTION_INVALID" }, 403);
        }
        const cas = await env.DB.prepare(`UPDATE founder_passkeys SET sign_count = ?, last_used_at_ms = ? WHERE credential_id = ? AND sign_count = ?`)
          .bind(verifiedCount, nowMs, pk.credential_id, pk.sign_count).run();
        if (cas.meta.changes !== 1) return jsonRes({ error: "FC_BROWSER_PASSKEY_ASSERTION_INVALID" }, 409);

        // Consume the escrow before any browser activity. Even zero-counter authenticators cannot replay it.
        const consumed = await env.DB.prepare(`UPDATE browser_action_escrow SET status = 'EXECUTING', sealed_at_ms = ?, passkey_credential_id = ? WHERE escrow_id = ? AND status = 'PENDING_PASSKEY_SEAL' AND expires_at_ms >= ?`)
          .bind(nowFn(), pk.credential_id, esc.escrow_id, nowFn()).run();
        if (consumed.meta.changes !== 1) return jsonRes({ error: "FC_BROWSER_CONSEQUENTIAL_UNSEALED_COMMIT" }, 409);
        let page: BrowserPageSession | undefined;
        try {
          page = await browserOf(env).openPage();
          await page.goto(esc.target_url);
          const liveDom = await page.computeDomHash();
          if (liveDom !== esc.pre_submit_dom_hash) {
            await env.DB.prepare(`UPDATE browser_action_escrow SET status = 'ABORTED_DOM_DRIFT' WHERE escrow_id = ? AND status = 'EXECUTING'`).bind(esc.escrow_id).run();
            return jsonRes({ error: "FC_BROWSER_CONSEQUENTIAL_UNSEALED_COMMIT" }, 409);
          }
          const st = JSON.parse(esc.payload_json) as { selector: string; action: "click" | "fill" | "read"; value?: string };
          const r = await page.actStructuredDom(st.selector, st.action, st.value);
          if (!r.ok) throw new Error("browser action did not succeed");
          const postDom = await page.computeDomHash();
          const sig = await signReceiptEs256(env.RECEIPT_SIGNING_PRIVATE_JWK, `${esc.instruction_id}:SEALED:${postDom}`);
          const completed = await env.DB.prepare(`UPDATE browser_action_escrow SET status = 'SEALED_EXECUTED' WHERE escrow_id = ? AND status = 'EXECUTING'`).bind(esc.escrow_id).run();
          if (completed.meta.changes !== 1) throw new Error("escrow completion fence lost");
          return jsonRes({ status: "COMPLETED", modelInvoked: false, screenOutputs: [taintScreen(r.extractedText)], receipt: sig });
        } catch {
          await env.DB.prepare(`UPDATE browser_action_escrow SET status = 'RECOVERY_REQUIRED' WHERE escrow_id = ? AND status = 'EXECUTING'`).bind(esc.escrow_id).run();
          return jsonRes({ error: "FC_BROWSER_EFFECT_RECONCILIATION_REQUIRED" }, 409);
        } finally {
          await page?.close();
        }
      }

      return jsonRes({ error: "NOT_FOUND" }, 404);
    },
  };
}

export default createBrowserPlaneWorker();
