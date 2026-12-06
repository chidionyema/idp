import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PASSKEY_PAGE } from "../src/passkey-page.mjs";

test("private estate login uses canonical Meridian Axis and full identity", () => {
  const canonical = readFileSync(new URL("../../../web/public/brand/meridian-axis-dark.svg", import.meta.url), "utf8");
  const mark = PASSKEY_PAGE.match(/<svg class="axis-mark"[^>]*>[\s\S]*?<\/svg>/)?.[0];
  assert.ok(mark);
  const geometry = svg => [...svg.matchAll(/<(?:circle|ellipse|path)\b[^>]*>/g)].map(m => m[0].replace(/(?:stroke|fill)="[^"]*"/g, "").replace(/\s+/g, " ").trim());
  assert.deepEqual(geometry(mark), geometry(canonical));
  assert.match(PASSKEY_PAGE, /Autonomous Intelligence Estate/);
  assert.match(PASSKEY_PAGE, /Private &#xB7; VIP Access/);
  assert.match(PASSKEY_PAGE, /class="brand-descriptor">Intelligence</);
  assert.doesNotMatch(PASSKEY_PAGE, /class="orb"/);
  assert.match(PASSKEY_PAGE, /id="faceIdBtn"/);
  assert.match(PASSKEY_PAGE, /id="recoveryDetails"/);
});
