import {
  sha256Bytes,
  signReceiptEs256,
  toBase64Url,
  verifyWebAuthnPasskeyAssertion,
  type WebAuthnAssertionPayload,
} from "./webauthn.ts";

export interface PhoneEnv {
  DB: {
    prepare(q: string): {
      bind(...v: unknown[]): {
        first<T = Record<string, unknown>>(): Promise<T | null>;
        all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
        run(): Promise<{ meta: { changes: number } }>;
      };
    };
  };
  ENVELOPE_SIGNING_PRIVATE_JWK: string;
  EXPECTED_RP_ID: string;
  EXPECTED_ORIGIN: string;
  HEARTBEAT_MAX_AGE_MS?: string;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

export function createPhonePlaneWorker(nowFn: () => number = () => Date.now()) {
  return {
    async fetch(request: Request, env: PhoneEnv): Promise<Response> {
      const url = new URL(request.url);
      const nowMs = nowFn();

      if (request.method === "GET" && url.pathname === "/healthz") {
        const hb = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM hardware_heartbeats`).bind().first<{ cnt: number }>();
        return jsonRes({ status: hb !== null ? "ok" : "degraded", service: "meridian-phone-plane" }, hb !== null ? 200 : 503);
      }

      if (request.method === "POST" && url.pathname === "/v1/heartbeat") {
        const b = await request.json() as { deviceId: string; ownerNamespace: string; platform: "IOS_PWA_SHORTCUTS" | "ANDROID_COMPANION"; supportedIntents: string[] };
        await env.DB.prepare(
          `INSERT INTO hardware_heartbeats (device_id, owner_namespace, platform, app_intents_json, last_seen_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(device_id) DO UPDATE SET owner_namespace = excluded.owner_namespace, platform = excluded.platform, app_intents_json = excluded.app_intents_json, last_seen_ms = excluded.last_seen_ms`
        ).bind(b.deviceId, b.ownerNamespace, b.platform, JSON.stringify(b.supportedIntents), nowMs).run();
        return jsonRes({ status: "HEARTBEAT_RECORDED", deviceId: b.deviceId });
      }

      if (request.method === "POST" && url.pathname === "/v1/dispatch-intent") {
        const b = await request.json() as {
          instructionId: string;
          deviceId: string;
          intentName: string;
          params: Record<string, unknown>;
          consequential?: boolean;
        };
        const dev = await env.DB.prepare(`SELECT app_intents_json, last_seen_ms FROM hardware_heartbeats WHERE device_id = ?`)
          .bind(b.deviceId).first<{ app_intents_json: string; last_seen_ms: number }>();
        const maxAge = Number(env.HEARTBEAT_MAX_AGE_MS ?? "120000");
        if (!dev || nowMs - dev.last_seen_ms > maxAge) {
          return jsonRes({ error: "FC_PHONE_HEARTBEAT_STALE_OR_MISSING" }, 503);
        }
        const intents = JSON.parse(dev.app_intents_json) as string[];
        if (!intents.includes(b.intentName)) {
          return jsonRes({ error: "FC_PHONE_INTENT_NOT_REGISTERED" }, 422);
        }
        const envelopeId = `ph_${crypto.randomUUID()}`;
        const canonical = JSON.stringify({ envelopeId, instructionId: b.instructionId, deviceId: b.deviceId, intentName: b.intentName, params: b.params });
        const sig = await signReceiptEs256(env.ENVELOPE_SIGNING_PRIVATE_JWK, canonical);

        if (b.consequential === true) {
          const challengeB64Url = toBase64Url(await sha256Bytes(new TextEncoder().encode(`${envelopeId}:${sig.receiptHashSha256}`)));
          await env.DB.prepare(
            `INSERT INTO phone_action_outbox (envelope_id, instruction_id, device_id, intent_name, params_json, consequential, challenge_b64url, es256_envelope_sig, status, created_at_ms)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'PENDING_PASSKEY_SEAL', ?)`
          ).bind(envelopeId, b.instructionId, b.deviceId, b.intentName, JSON.stringify(b.params), challengeB64Url, sig.signatureB64Url, nowMs).run();
          return jsonRes({ status: "PENDING_PASSKEY_SEAL", envelopeId, challengeB64Url }, 202);
        }

        await env.DB.prepare(
          `INSERT INTO phone_action_outbox (envelope_id, instruction_id, device_id, intent_name, params_json, consequential, challenge_b64url, es256_envelope_sig, status, created_at_ms)
           VALUES (?, ?, ?, ?, ?, 0, NULL, ?, 'READY_FOR_DEVICE_PULL', ?)`
        ).bind(envelopeId, b.instructionId, b.deviceId, b.intentName, JSON.stringify(b.params), sig.signatureB64Url, nowMs).run();
        return jsonRes({ status: "READY_FOR_DEVICE_PULL", envelopeId, es256SignatureB64Url: sig.signatureB64Url });
      }

      const sealMatch = /^\/v1\/envelope\/([A-Za-z0-9_\-]+)\/seal$/.exec(url.pathname);
      if (request.method === "POST" && sealMatch) {
        const body = await request.json() as { assertion: WebAuthnAssertionPayload };
        const envRow = await env.DB.prepare(`SELECT envelope_id, challenge_b64url, es256_envelope_sig, status FROM phone_action_outbox WHERE envelope_id = ?`)
          .bind(sealMatch[1]).first<{ envelope_id: string; challenge_b64url: string; es256_envelope_sig: string; status: string }>();
        if (!envRow || envRow.status !== "PENDING_PASSKEY_SEAL") {
          return jsonRes({ error: "FC_PHONE_UNSEALED_COMMIT" }, 409);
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
            expectedChallengeB64Url: envRow.challenge_b64url,
            storedSignCount: pk.sign_count,
          });
          await env.DB.prepare(`UPDATE founder_passkeys SET sign_count = ?, updated_at_ms = ? WHERE credential_id = ?`).bind(v.newSignCount, nowMs, pk.credential_id).run();
        } catch {
          return jsonRes({ error: "FC_BROWSER_PASSKEY_ASSERTION_INVALID" }, 403);
        }
        await env.DB.prepare(`UPDATE phone_action_outbox SET status = 'READY_FOR_DEVICE_PULL' WHERE envelope_id = ?`).bind(envRow.envelope_id).run();
        return jsonRes({ status: "READY_FOR_DEVICE_PULL", envelopeId: envRow.envelope_id, es256SignatureB64Url: envRow.es256_envelope_sig });
      }

      return jsonRes({ error: "NOT_FOUND" }, 404);
    },
  };
}

export default createPhonePlaneWorker();
