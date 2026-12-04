#!/usr/bin/env node
// The /v1 receipt-signing key (ES256), derived from the one Cloudflare root the release already holds
// (R52: one root, code mints the rest), the same way the release derives the verifier, webhook, admit
// and promote secrets. Deterministic, so every deploy signs with the same key and any job holding the
// root can recompute the public half to verify a receipt; nothing new to store or rotate by hand.
//
//   SEED_CLOUDFLARE_ROOT_TOKEN=... node scripts/derive-receipt-jwk.mjs            private JWK (pipe it
//                                                                                into `wrangler secret put`)
//   SEED_CLOUDFLARE_ROOT_TOKEN=... node scripts/derive-receipt-jwk.mjs --public   public JWK only
import { createECDH, createHmac, createPrivateKey, createPublicKey, createSign, createVerify } from "node:crypto";
import { pathToFileURL } from "node:url";

const N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"); // P-256 order

export function deriveReceiptJwk(root) {
  if (!root) throw new Error("BLIND   receipt-key  no SEED_CLOUDFLARE_ROOT_TOKEN");
  for (let i = 0; i < 16; i++) {
    const d = createHmac("sha256", root).update(`lightspeed-promoter:receipt-es256:v1:${i}`).digest();
    const k = BigInt(`0x${d.toString("hex")}`);
    if (k === 0n || k >= N) continue;
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(d);
    const pub = ecdh.getPublicKey(); // 0x04 || x || y
    const b64u = (b) => Buffer.from(b).toString("base64url");
    const jwk = { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: b64u(d) };
    // Prove the pair before it leaves: sign and verify one message with it.
    const sig = createSign("SHA256").update("lightspeed-receipt-selfcheck").sign(createPrivateKey({ key: jwk, format: "jwk" }));
    const pubJwk = { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
    if (!createVerify("SHA256").update("lightspeed-receipt-selfcheck").verify(createPublicKey({ key: pubJwk, format: "jwk" }), sig)) {
      throw new Error("FAIL    receipt-key  derived pair does not verify");
    }
    return { jwk, pubJwk };
  }
  throw new Error("FAIL    receipt-key  no valid scalar in 16 counters");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { jwk, pubJwk } = deriveReceiptJwk(process.env.SEED_CLOUDFLARE_ROOT_TOKEN || "");
  process.stdout.write(JSON.stringify(process.argv.includes("--public") ? pubJwk : jwk));
}
