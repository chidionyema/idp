// /seal is retired (2026-11-30): it signed the founder's X-Idp-Auth trailer for any holder of a
// bearer an agent could read. The falsifier: even with the old key and the matching bearer in the
// environment, every method answers 410 and no trailer is ever produced.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

import worker from "../src/index.js";

const { privateKey } = generateKeyPairSync("ed25519");
const ENV = {
  FOUNDER_SEAL_KEY_PEM: privateKey.export({ type: "pkcs8", format: "pem" }),
  FOUNDER_SEAL_TOKEN: "retired-bearer-for-test",
};

for (const method of ["POST", "GET", "OPTIONS", "PUT"]) {
  test(`/seal ${method} is refused with 410 even when the old key and bearer are set`, async () => {
    const init = { method, headers: { Authorization: `Bearer ${ENV.FOUNDER_SEAL_TOKEN}` } };
    if (method === "POST" || method === "PUT") {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify({ reason: "forge", paths: ["bin/idp-auth"], head: "0".repeat(40) });
    }
    const res = await worker.fetch(new Request("https://lifeboat.example/seal", init), ENV, {});
    assert.equal(res.status, 410);
    const body = await res.text();
    assert.doesNotMatch(body, /X-Idp-Auth/);
    assert.match(body, /passkey/);
  });
}
