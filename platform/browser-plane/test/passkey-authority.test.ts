// The browser plane's founder passkeys come from the one passkey authority, estate-live-state
// (idp#9315): enrolment there reaches the plane, revocation there removes the key here, and a
// sign count the plane has recorded survives the mirror. An unreadable authority changes nothing.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createBrowserPlaneWorker, syncFounderPasskeys } from "../src/index.ts";
import { toBase64Url } from "../src/webauthn.ts";
import { makeSqliteD1 } from "./browser-plane.integration.test.ts";

const here = dirname(fileURLToPath(import.meta.url));
const NOW = 1764880000000;

async function credential() {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey)));
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  return { credentialId: toBase64Url(crypto.getRandomValues(new Uint8Array(16))), publicKeySpki: spki, rpId: "meridianlabs.cloud", x: jwk.x, y: jwk.y };
}

function env(authority: { status: number; credentials: unknown[] }, seen: string[]) {
  const db = makeSqliteD1(join(here, "../migrations/0001_browser_plane.sql"), join(here, "../migrations/0002_agent_grants.sql"));
  return {
    DB: db,
    EXPECTED_RP_ID: "meridianlabs.cloud",
    EXPECTED_ORIGIN: "https://live.meridianlabs.cloud",
    RECEIPT_SIGNING_PRIVATE_JWK: "{}",
    BROWSER: { async openPage() { throw new Error("no browser in this test"); } },
    LIVE_STATE_READ_TOKEN: "read-token",
    LIVE_STATE_HTTP: {
      async fetch(req: Request) {
        seen.push(`${new URL(req.url).pathname} ${req.headers.get("authorization")}`);
        return new Response(JSON.stringify({ credentials: authority.credentials }), { status: authority.status });
      },
    },
  };
}

describe("founder passkeys from the one authority (idp#9315)", () => {
  it("mirrors enrolment, keeps recorded sign counts, removes revoked keys, ignores other rpIds", async () => {
    const a = await credential();
    const b = await credential();
    const other = { ...(await credential()), rpId: "example.com" };
    const authority = { status: 200, credentials: [a, b, other] };
    const seen: string[] = [];
    const e = env(authority, seen);
    assert.equal(await syncFounderPasskeys(e, NOW), true);
    assert.deepEqual(seen, ["/auth/passkey/credentials Bearer read-token"]);
    const rows = await e.DB.prepare(`SELECT credential_id, public_key_jwk, rp_id, sign_count FROM founder_passkeys ORDER BY credential_id`).bind().all<{ credential_id: string; public_key_jwk: string; rp_id: string; sign_count: number }>();
    assert.deepEqual(rows.results.map((r) => r.credential_id).sort(), [a.credentialId, b.credentialId].sort());
    const ja = JSON.parse(rows.results.find((r) => r.credential_id === a.credentialId)!.public_key_jwk);
    assert.deepEqual(ja, { kty: "EC", crv: "P-256", x: a.x, y: a.y });

    await e.DB.prepare(`UPDATE founder_passkeys SET sign_count = 7 WHERE credential_id = ?`).bind(a.credentialId).run();
    authority.credentials = [a];
    assert.equal(await syncFounderPasskeys(e, NOW + 1), true);
    const after = await e.DB.prepare(`SELECT credential_id, sign_count FROM founder_passkeys`).bind().all<{ credential_id: string; sign_count: number }>();
    assert.deepEqual(after.results.map((r) => ({ ...r })), [{ credential_id: a.credentialId, sign_count: 7 }]);
  });

  it("an unreadable authority changes nothing and /healthz says so", async () => {
    const a = await credential();
    const authority = { status: 200, credentials: [a] };
    const e = env(authority, []);
    await syncFounderPasskeys(e, NOW);
    authority.status = 500;
    assert.equal(await syncFounderPasskeys(e, NOW), false);
    const n = await e.DB.prepare(`SELECT COUNT(*) AS cnt FROM founder_passkeys`).bind().first<{ cnt: number }>();
    assert.equal(n?.cnt, 1);
    const h = await createBrowserPlaneWorker(() => NOW).fetch(new Request("https://browser-plane.meridianlabs.cloud/healthz"), e);
    assert.equal(h.status, 503);
    const body = (await h.json()) as { checks: { passkeyAuthorityOk: boolean; passkeyConfigured: boolean } };
    assert.equal(body.checks.passkeyAuthorityOk, false);
    assert.equal(body.checks.passkeyConfigured, true);
  });

  it("/healthz reports the founder's passkey configured from the authority alone", async () => {
    const e = env({ status: 200, credentials: [await credential()] }, []);
    const h = await createBrowserPlaneWorker(() => NOW).fetch(new Request("https://browser-plane.meridianlabs.cloud/healthz"), e);
    const body = (await h.json()) as { checks: { passkeyAuthorityOk: boolean; passkeyConfigured: boolean } };
    assert.equal(body.checks.passkeyAuthorityOk, true);
    assert.equal(body.checks.passkeyConfigured, true);
  });
});
