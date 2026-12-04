// idp#9200: mumchimp-deploy printed the Modal origins and nothing carried them to the edge
// (vars.MUMCHIMP_* empty on run 47198936967), so mumchimp.com never reached the store. The edge
// now resolves the pair itself: repo variable first, else the live Modal app, 200-gated, exported
// through GITHUB_ENV, and rolled out on a green mumchimp-deploy.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const active = readFileSync(new URL("../../../.github/workflows/public-sites-edge.yml", import.meta.url), "utf8");
const staged = readFileSync(new URL("../workflow/public-sites-edge.yml", import.meta.url), "utf8");

function step(id) {
  const at = active.indexOf(`        id: ${id}\n`);
  assert.ok(at > 0, `step ${id} exists`);
  const start = active.lastIndexOf("      - name:", at);
  const next = active.indexOf("\n      - ", at);
  return active.slice(start, next < 0 ? undefined : next);
}

test("the staged copy is the active workflow", () => {
  assert.equal(staged, active);
});

test("origins resolve before the first probe, from the variable else the live Modal app", () => {
  assert.ok(active.indexOf("id: origins") < active.indexOf("id: probe1"));
  const s = step("origins");
  assert.match(s, /modal\.Function\.from_name\("mumchimp-store", fn\)\.get_web_url\(\)/);
  assert.match(s, /\("shop", "store_web", "\/"\), \("api", "store_api", "\/catalog"\)/);
  assert.match(s, /if status != 200:/);
  assert.match(s, /echo "MUMCHIMP_SHOP_ORIGIN=\$shop"; echo "MUMCHIMP_API_ORIGIN=\$api"; \} >> "\$GITHUB_ENV"/);
  assert.match(s, /BLIND   origins/);
});

test("no job or later step env masks the resolved pair", () => {
  const outside = active.replace(step("origins"), "");
  assert.doesNotMatch(outside, /^\s+MUMCHIMP_(SHOP|API)_ORIGIN:/m);
});

test("a green mumchimp-deploy triggers the edge and forces the rollout", () => {
  assert.match(active, /workflows: \[[^\]]*\bmumchimp-deploy\b[^\]]*\]/);
  const p = step("probe1");
  assert.match(p, /WR_NAME: \$\{\{ github\.event\.workflow_run\.name \}\}/);
  assert.match(p, /\[ "\$WR_NAME" = "mumchimp-deploy" \]/);
  assert.match(p, /\[ "\$WR_CONCLUSION" = "success" \] && \[ "\$ORIGINS" = "yes" \]/);
});
