import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("staged mumchimp-deploy workflow verifies falsifiers, preserves live volume DB, and probes live Modal endpoints", () => {
  const wf = readFileSync(new URL("../workflow/mumchimp-deploy.yml", import.meta.url), "utf8");
  assert.match(wf, /SEED_MODAL_TOKEN_ID/);
  assert.match(wf, /SEED_MODAL_TOKEN_SECRET/);
  assert.match(wf, /test_modal_deploy\.py/);
  assert.match(wf, /hydrate_store_db/);
  assert.match(wf, /preserving live data/);
  assert.match(wf, /modal deploy prospector\/store_platform\/deploy\/modal\/modal_app\.py/);
  assert.match(wf, /MUMCHIMP_API_ORIGIN/);
  assert.match(wf, /MUMCHIMP_SHOP_ORIGIN/);
});
