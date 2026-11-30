// The off-host founder-seal signer is retired (2026-11-30). This file used to prove the Worker signed
// a valid X-Idp-Auth trailer. It now proves the Worker's source cannot: index.js imports no signer and
// no file under src/ reads the retired secret names. The route-level falsifier is seal-retired.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const SRC = new URL("../src/", import.meta.url);

test("index.js imports no seal signer", () => {
  const index = readFileSync(new URL("index.js", SRC), "utf8");
  assert.doesNotMatch(index, /import[^;]*\b(handleSeal|signSeal|SEAL_OPTIONS)\b/);
});

test("no lifeboat source reads the retired seal secrets", () => {
  for (const name of readdirSync(SRC).filter((f) => f.endsWith(".js"))) {
    const src = readFileSync(new URL(name, SRC), "utf8");
    assert.doesNotMatch(src, /env\.FOUNDER_SEAL_(KEY_PEM|TOKEN)\b/, `${name} reads a retired seal secret`);
  }
});
