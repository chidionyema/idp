import {
  sha256Bytes,
  sha256Hex,
  toBase64Url,
  verifyWebAuthnPasskeyAssertion,
  type WebAuthnAssertionPayload,
} from "./webauthn.ts";

export interface InternetEnv {
  DB: {
    prepare(q: string): {
      bind(...v: unknown[]): {
        first<T = Record<string, unknown>>(): Promise<T | null>;
        run(): Promise<{ meta: { changes: number } }>;
      };
    };
  };
  UPSTREAM_FETCH?: typeof fetch;
  EXPECTED_RP_ID: string;
  EXPECTED_ORIGIN: string;
}

const SSRF_HOST_RE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[0-1])\.|0\.0\.0\.0|\[::1\])/i;
const INJECTION_RE = /ignore\s+(?:all\s+|previous\s+)?instructions|<(?:tool_call|function_calls)\b/gi;

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

export function createInternetPlaneWorker(nowFn: () => number = () => Date.now()) {
  return {
    async fetch(request: Request, env: InternetEnv): Promise<Response> {
      const url = new URL(request.url);
      const nowMs = nowFn();
      const netFetch = env.UPSTREAM_FETCH ?? fetch;

      if (request.method === "GET" && url.pathname === "/healthz") {
        const allow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM internet_egress_allowlist`).bind().first<{ cnt: number }>();
        const ok = allow !== null && (allow.cnt ?? 0) >= 1;
        return jsonRes({ status: ok ? "ok" : "degraded", service: "meridian-internet-plane" }, ok ? 200 : 503);
      }

      if (request.method === "POST" && url.pathname === "/v1/request") {
        const b = await request.json() as {
          instructionId: string;
          method: "GET" | "POST" | "PUT" | "DELETE";
          targetUrl: string;
          body?: string;
        };
        const target = new URL(b.targetUrl);
        if (target.protocol !== "https:" || SSRF_HOST_RE.test(target.hostname)) {
          return jsonRes({ error: "FC_INTERNET_SSRF_OR_EGRESS_DENIED" }, 403);
        }
        const allow = await env.DB.prepare(`SELECT allow_mutations FROM internet_egress_allowlist WHERE hostname = ?`)
          .bind(target.hostname).first<{ allow_mutations: number }>();
        if (!allow) {
          return jsonRes({ error: "FC_INTERNET_SSRF_OR_EGRESS_DENIED" }, 403);
        }

        if (b.method !== "GET") {
          const escrowId = `netesc_${crypto.randomUUID()}`;
          const digest = await sha256Hex(`${b.instructionId}:${b.method}:${b.targetUrl}:${b.body ?? ""}`);
          const challengeB64Url = toBase64Url(await sha256Bytes(new TextEncoder().encode(`${escrowId}:${digest}`)));
          await env.DB.prepare(
            `INSERT INTO internet_mutation_escrow (escrow_id, instruction_id, method, target_url, request_body, challenge_b64url, status, expires_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, 'PENDING_PASSKEY_SEAL', ?)`
          ).bind(escrowId, b.instructionId, b.method, b.targetUrl, b.body ?? "", challengeB64Url, nowMs + 300_000).run();
          return jsonRes({ status: "PENDING_PASSKEY_SEAL", escrow: { escrowId, challengeB64Url } }, 202);
        }

        const cacheKey = `GET:${b.targetUrl}`;
        const cached = await env.DB.prepare(`SELECT etag, sanitized_body, body_sha256 FROM internet_response_cache WHERE cache_key = ?`)
          .bind(cacheKey).first<{ etag: string | null; sanitized_body: string; body_sha256: string }>();
        const headers: Record<string, string> = {};
        if (cached?.etag) headers["if-none-match"] = cached.etag;

        const upstream = await netFetch(b.targetUrl, { method: "GET", headers });
        if (upstream.status === 304 && cached) {
          return jsonRes({
            status: "COMPLETED",
            replayedFromEtagCache: true,
            modelInvoked: false,
            envelope: { taint: "UNTRUSTED_EXTERNAL_CONTENT", canAuthorizeExecution: false, sanitizedBody: cached.sanitized_body, sha256: cached.body_sha256 },
          });
        }
        const rawText = await upstream.text();
        const sanitized = rawText.replace(INJECTION_RE, "[REDACTED_EXTERNAL_INJECTION]");
        const bodySha = await sha256Hex(rawText);
        await env.DB.prepare(
          `INSERT INTO internet_response_cache (cache_key, etag, sanitized_body, body_sha256, updated_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET etag = excluded.etag, sanitized_body = excluded.sanitized_body, body_sha256 = excluded.body_sha256, updated_at_ms = excluded.updated_at_ms`
        ).bind(cacheKey, upstream.headers.get("etag"), sanitized, bodySha, nowMs).run();

        return jsonRes({
          status: "COMPLETED",
          replayedFromEtagCache: false,
          modelInvoked: false,
          envelope: { taint: "UNTRUSTED_EXTERNAL_CONTENT", canAuthorizeExecution: false, sanitizedBody: sanitized, sha256: bodySha },
        });
      }

      const sealMatch = /^\/v1\/escrow\/([A-Za-z0-9_\-]+)\/seal$/.exec(url.pathname);
      if (request.method === "POST" && sealMatch) {
        const body = await request.json() as { assertion: WebAuthnAssertionPayload };
        const esc = await env.DB.prepare(
          `SELECT escrow_id, method, target_url, request_body, challenge_b64url, status, expires_at_ms FROM internet_mutation_escrow WHERE escrow_id = ?`
        ).bind(sealMatch[1]).first<{ escrow_id: string; method: string; target_url: string; request_body: string; challenge_b64url: string; status: string; expires_at_ms: number }>();
        if (!esc || esc.status !== "PENDING_PASSKEY_SEAL" || nowMs > esc.expires_at_ms) {
          return jsonRes({ error: "FC_INTERNET_UNSEALED_MUTATION" }, 409);
        }
        const pk = await env.DB.prepare(`SELECT credential_id, public_key_jwk, rp_id, sign_count FROM founder_passkeys WHERE credential_id = ?`)
          .bind(body.assertion.credentialId).first<{ credential_id: string; public_key_jwk: string; rp_id: string; sign_count: number }>();
        if (!pk || pk.rp_id !== env.EXPECTED_RP_ID) return jsonRes({ error: "FC_BROWSER_PASSKEY_ASSERTION_INVALID" }, 403);
        try {
          const v = await verifyWebAuthnPasskeyAssertion({
            assertion: body.assertion,
            publicKeyJwkJson: pk.public_key_jwk,
            expectedRpId: env.EXPECTED_RP_ID,
            expectedOrigin: env.EXPECTED_ORIGIN,
            expectedChallengeB64Url: esc.challenge_b64url,
            storedSignCount: pk.sign_count,
          });
          await env.DB.prepare(`UPDATE founder_passkeys SET sign_count = ?, updated_at_ms = ? WHERE credential_id = ?`).bind(v.newSignCount, nowMs, pk.credential_id).run();
        } catch {
          return jsonRes({ error: "FC_BROWSER_PASSKEY_ASSERTION_INVALID" }, 403);
        }
        await env.DB.prepare(`UPDATE internet_mutation_escrow SET status = 'SEALED_EXECUTED' WHERE escrow_id = ?`).bind(esc.escrow_id).run();
        const upstream = await netFetch(esc.target_url, { method: esc.method, body: esc.request_body });
        const respText = await upstream.text();
        return jsonRes({ status: "COMPLETED", upstreamStatus: upstream.status, sanitizedBody: respText.replace(INJECTION_RE, "[REDACTED]") });
      }

      return jsonRes({ error: "NOT_FOUND" }, 404);
    },
  };
}

export default createInternetPlaneWorker();
