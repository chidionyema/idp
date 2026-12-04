// Real-crypto RSA-2048 tests & falsifiers for durable GitHub App authentication inside
// platform/lightspeed-promoter (PKCS#1 + PKCS#8 PEM, RS256 JWT verification, installation token
// minting, caching, refresh, and CAS force:false advance).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey } from "node:crypto";
import { githubAppClient, signGithubAppJwt, wrapPkcs1ToPkcs8 } from "../src/github.ts";

function derToPem(der: Uint8Array, label: string): string {
  const b64 = Buffer.from(der).toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

async function generateTestRsaKeypair() {
  const kp = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8Der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const pkcs8Pem = derToPem(pkcs8Der, "PRIVATE KEY");
  // Also export genuine PKCS#1 (`-----BEGIN RSA PRIVATE KEY-----`, GitHub App format)
  const nodeKey = createPrivateKey({ key: Buffer.from(pkcs8Der), format: "der", type: "pkcs8" });
  const pkcs1Pem = nodeKey.export({ format: "pem", type: "pkcs1" }) as string;
  return { publicKey: kp.publicKey, pkcs8Pem, pkcs1Pem };
}

test("G01 signGithubAppJwt signs valid RS256 JWTs for BOTH PKCS#8 and GitHub-App PKCS#1 PEMs", async () => {
  const { publicKey, pkcs8Pem, pkcs1Pem } = await generateTestRsaKeypair();
  const nowSec = 1_796_280_000;

  for (const [kind, pem] of [["pkcs8", pkcs8Pem], ["pkcs1", pkcs1Pem]] as const) {
    const jwt = await signGithubAppJwt("123456", pem, nowSec);
    const parts = jwt.split(".");
    assert.equal(parts.length, 3, `${kind} JWT must have 3 segments`);
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
    assert.equal(payload.iss, "123456");
    assert.equal(payload.iat, nowSec - 60);
    assert.equal(payload.exp, nowSec + 540);

    const sig = Buffer.from(parts[2], "base64url");
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      sig,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    assert.equal(valid, true, `${kind} RS256 JWT signature must verify cryptographically`);
  }
});

test("G02 githubAppClient mints installation token, caches it, refreshes on expiry, and advances main with force:false", async () => {
  const { pkcs1Pem } = await generateTestRsaKeypair();
  let now = 1_796_280_000_000;
  let mintCount = 0;
  const calls: Array<{ url: string; method: string; auth: string; body?: string }> = [];

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? "";
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, method, auth, body });

    if (url.endsWith("/repos/chidionyema/idp/installation")) {
      assert.match(auth, /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      return new Response(JSON.stringify({ id: 98765 }), { status: 200 });
    }
    if (url.endsWith("/app/installations/98765/access_tokens")) {
      mintCount += 1;
      const exp = new Date(now + 60 * 60 * 1000).toISOString();
      return new Response(JSON.stringify({ token: `ghs_tok_${mintCount}`, expires_at: exp }), { status: 201 });
    }
    if (url.endsWith("/repos/chidionyema/idp/git/ref/heads/main")) {
      return new Response(JSON.stringify({ object: { sha: "a".repeat(40) } }), { status: 200 });
    }
    if (url.endsWith("/repos/chidionyema/idp/git/refs/heads/main") && method === "PATCH") {
      return new Response("{}", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const gh = githubAppClient({
    repo: "chidionyema/idp",
    appId: "123456",
    privateKeyPem: pkcs1Pem,
    fetchImpl,
    nowMs: () => now,
  });

  // First call discovers installation & mints ghs_tok_1
  assert.equal(await gh.getRef("main"), "a".repeat(40));
  assert.equal(mintCount, 1);

  // Second call within cache window reuses ghs_tok_1 (zero extra mint)
  const adv = await gh.advance("main", "b".repeat(40));
  assert.deepEqual(adv, { ok: true });
  assert.equal(mintCount, 1);
  const patchCall = calls.at(-1)!;
  assert.equal(patchCall.auth, "Bearer ghs_tok_1");
  assert.deepEqual(JSON.parse(patchCall.body!), { sha: "b".repeat(40), force: false });

  // Advance clock 56 minutes -> triggers automatic refresh to ghs_tok_2
  now += 56 * 60 * 1000;
  assert.equal(await gh.getRef("main"), "a".repeat(40));
  assert.equal(mintCount, 2);
  assert.equal(calls.at(-1)!.auth, "Bearer ghs_tok_2");
});

test("G03 falsifiers: malformed PEM and wrapPkcs1ToPkcs8 shape check", async () => {
  await assert.rejects(() => signGithubAppJwt("123456", "not-a-pem"), /PKCS#1 or PKCS#8/);
  await assert.rejects(() => signGithubAppJwt("", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"), /GITHUB_APP_ID/);
  const wrapped = wrapPkcs1ToPkcs8(new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]));
  assert.equal(wrapped[0], 0x30);
});
