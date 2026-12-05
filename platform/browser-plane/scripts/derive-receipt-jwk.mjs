#!/usr/bin/env node
// The browser plane's ES256 receipt key, derived from the one Cloudflare root the release already
// holds (R52: one root, code mints the rest), with the same construction as
// platform/lightspeed-promoter/scripts/derive-receipt-jwk.mjs under the label browser-plane, so the
// two workers never share a key. Deterministic: any job holding the root recomputes the public half.
//
//   SEED_CLOUDFLARE_ROOT_TOKEN=... node scripts/derive-receipt-jwk.mjs            private JWK
//   SEED_CLOUDFLARE_ROOT_TOKEN=... node scripts/derive-receipt-jwk.mjs --public   public JWK only
import { createECDH, createHmac, createPrivateKey, createPublicKey, createSign, createVerify } from "node:crypto";
import { pathToFileURL } from "node:url";

const N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"); // P-256 order

export function deriveReceiptJwk(root, label = "browser-plane:receipt-es256:v1") {
  if (!root) throw new Error("BLIND   receipt-key  no SEED_CLOUDFLARE_ROOT_TOKEN");
  for (let i = 0; i < 16; i++) {
    const d = createHmac("sha256", root).update(`${label}:${i}`).digest();
    const k = BigInt(`0x${d.toString("hex")}`);
    if (k === 0n || k >= N) continue;
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(d);
    const pub = ecdh.getPublicKey();
    const b64u = (b) => Buffer.from(b).toString("base64url");
    const jwk = { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: b64u(d) };
    const sig = createSign("SHA256").update("browser-plane-receipt-selfcheck").sign(createPrivateKey({ key: jwk, format: "jwk" }));
    const pubJwk = { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
    if (!createVerify("SHA256").update("browser-plane-receipt-selfcheck").verify(createPublicKey({ key: pubJwk, format: "jwk" }), sig)) {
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
