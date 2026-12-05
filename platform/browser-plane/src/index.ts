import {
  sha256Bytes,
  sha256Hex,
  signReceiptEs256,
  toBase64Url,
  verifyWebAuthnPasskeyAssertion,
  type WebAuthnAssertionPayload,
} from "./webauthn.ts";

export interface BrowserPageSession {
  goto(url: string): Promise<{ status: number }>;
  computeDomHash(): Promise<string>;
  queryStructuredDom(selector: string): Promise<{ selector: string; text: string; formMethod?: string } | null>;
  actStructuredDom(selector: string, action: "click" | "fill" | "read", value?: string): Promise<{ ok: boolean; extractedText: string }>;
  clickPixelFallback(x: number, y: number): Promise<{ ok: boolean; extractedText: string }>;
  close(): Promise<void>;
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
  BROWSER: { openPage(): Promise<BrowserPageSession>; ping?(): Promise<boolean> };
  TOOL_GATEWAY?: { fetch(url: string, init?: RequestInit): Promise<Response> };
  RECEIPT_SIGNING_PRIVATE_JWK: string;
  EXPECTED_RP_ID: string;
  EXPECTED_ORIGIN: string;
  ESCROW_TTL_MS?: string;
}

const INJECTION_RE = /ignore\s+(?:all\s+|previous\s+)?instructions|<(?:tool_call|function_calls)\b/gi;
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
        const sk = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM otto_skills`).bind().first<{ cnt: number }>();
        const pk = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM founder_passkeys WHERE rp_id = ?`).bind(env.EXPECTED_RP_ID).first<{ cnt: number }>();
        let signerOk = false;
        try {
          const jwk = JSON.parse(env.RECEIPT_SIGNING_PRIVATE_JWK) as JsonWebKey;
          signerOk = jwk.kty === "EC" && jwk.crv === "P-256" && Boolean(jwk.d);
        } catch {
          signerOk = false;
        }
        const browserOk = env.BROWSER.ping ? await env.BROWSER.ping() : Boolean(env.BROWSER);
        const ok = sk !== null && (pk?.cnt ?? 0) >= 1 && signerOk && browserOk;
        return jsonRes({ status: ok ? "ok" : "degraded", service: "meridian-browser-plane", checks: { d1SchemaReady: sk !== null, passkeyConfigured: (pk?.cnt ?? 0) >= 1, signerOk, browserOk } }, ok ? 200 : 503);
      }

      if (request.method === "POST" && url.pathname === "/v1/act") {
        const req = await request.json() as {
          instructionId: string;
          authorizationSource?: string;
          targetUrl: string;
          intentSignature: string;
          steps: Array<{ kind: "dom_selector" | "pixel_fallback"; selector: string; action: "click" | "fill" | "read"; value?: string; pixel?: { x: number; y: number }; consequential?: boolean }>;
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
              const sig = await signReceiptEs256(env.RECEIPT_SIGNING_PRIVATE_JWK, JSON.stringify({ id: req.instructionId, tier: "TIER_0_GATEWAY_API", nowMs }));
              return jsonRes({ status: "DELEGATED_TO_TOOL_GATEWAY", tierUsed: "TIER_0_GATEWAY_API", modelInvoked: false, gatewayResult: gwb.result, receipt: sig });
            }
          }
        }

        const page = await env.BROWSER.openPage();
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
              const res = await page.actStructuredDom(st.selector, st.action, st.value);
              if (!res.ok) { drifted = true; break; }
              outputs.push(taintScreen(res.extractedText));
            }
            if (!drifted) {
              await env.DB.prepare(`UPDATE otto_skills SET hit_count = hit_count + 1, updated_at_ms = ? WHERE skill_id = ?`).bind(nowMs, cached.skill_id).run();
              const domHash = await page.computeDomHash();
              const sig = await signReceiptEs256(env.RECEIPT_SIGNING_PRIVATE_JWK, `${req.instructionId}:REPLAY:${domHash}`);
              return jsonRes({ status: "COMPLETED", tierUsed: "REPLAY_COMPILED_SKILL", modelInvoked: false, screenOutputs: outputs, receipt: sig });
            }
            await env.DB.prepare(`UPDATE otto_skills SET drift_count = drift_count + 1, status = 'DRIFTED', updated_at_ms = ? WHERE skill_id = ?`).bind(nowMs, cached.skill_id).run();
          }

          const outputs = [];
          let tierUsed = "TIER_2_STRUCTURED_DOM";
          for (const st of req.steps) {
            const snap = st.kind === "dom_selector" ? await page.queryStructuredDom(st.selector) : null;
            const isConseq = st.consequential === true || snap?.formMethod === "POST" || (st.action !== "read" && CONSEQUENTIAL_RE.test(`${st.selector} ${snap?.text ?? ""}`));
            if (isConseq) {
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
              return jsonRes({ status: "PENDING_PASSKEY_SEAL", escrow: { escrowId, challengeB64Url, preSubmitDomHash: preDom, expiresAtMs } }, 202);
            }
            if (snap) {
              const r = await page.actStructuredDom(st.selector, st.action, st.value);
              outputs.push(taintScreen(r.extractedText));
            } else if (st.pixel) {
              tierUsed = "TIER_3_PIXEL_FALLBACK";
              const r = await page.clickPixelFallback(st.pixel.x, st.pixel.y);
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
          const sig = await signReceiptEs256(env.RECEIPT_SIGNING_PRIVATE_JWK, `${req.instructionId}:${tierUsed}:${postDom}`);
          return jsonRes({ status: "COMPLETED", tierUsed, modelInvoked: true, screenOutputs: outputs, receipt: sig });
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
            expectedOrigin: env.EXPECTED_ORIGIN,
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

        const page = await env.BROWSER.openPage();
        try {
          await page.goto(esc.target_url);
          const liveDom = await page.computeDomHash();
          if (liveDom !== esc.pre_submit_dom_hash) {
            await env.DB.prepare(`UPDATE browser_action_escrow SET status = 'ABORTED_DOM_DRIFT' WHERE escrow_id = ?`).bind(esc.escrow_id).run();
            return jsonRes({ error: "FC_BROWSER_CONSEQUENTIAL_UNSEALED_COMMIT" }, 409);
          }
          await env.DB.prepare(`UPDATE browser_action_escrow SET status = 'SEALED_EXECUTED', sealed_at_ms = ?, passkey_credential_id = ? WHERE escrow_id = ?`)
            .bind(nowMs, pk.credential_id, esc.escrow_id).run();
          const st = JSON.parse(esc.payload_json) as { selector: string; action: "click" | "fill" | "read"; value?: string };
          const r = await page.actStructuredDom(st.selector, st.action, st.value);
          const postDom = await page.computeDomHash();
          const sig = await signReceiptEs256(env.RECEIPT_SIGNING_PRIVATE_JWK, `${esc.instruction_id}:SEALED:${postDom}`);
          return jsonRes({ status: "COMPLETED", modelInvoked: false, screenOutputs: [taintScreen(r.extractedText)], receipt: sig });
        } finally {
          await page.close();
        }
      }

      return jsonRes({ error: "NOT_FOUND" }, 404);
    },
  };
}

export default createBrowserPlaneWorker();
