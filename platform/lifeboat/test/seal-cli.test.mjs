// The off-host seal signer is retired (2026-11-30). This file used to prove the Worker's trailer
// verified under bin/idp-auth-verify. It now proves the opposite: the module exports no signer and
// its source reads no Worker secret, so nothing in the lifeboat can produce a founder seal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as seal from "../src/seal.js";

test("seal.js exports no signer", () => {
  assert.equal(typeof seal.signSeal, "undefined");
  assert.equal(typeof seal.handleSeal, "undefined");
  assert.equal(seal.SEAL_RETIRED.status, 410);
});

test("seal.js reads no Worker secret", () => {
  const src = readFileSync(new URL("../src/seal.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /env\.[A-Z]/);
});
