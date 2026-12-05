// Falsifiers for Solomon, the one authority policy at the tool gateway (founder 2026-12-05 06:22:
// "a mandatory, non-bypassable authority boundary for every estate-connected web and app agent").
import test from "node:test";
import assert from "node:assert/strict";
import { SOLOMON_RULES, solomonDecide, solomonScope, vendorToken } from "../src/solomon.mjs";
import { TOOLS, TIER } from "../src/tool-gateway.mjs";

const tool = (name) => TOOLS.find((t) => t.name === name);
const REPO = "chidionyema/idp";

test("default deny: a caller kind or principal no rule names gets nothing", () => {
  for (const caller of [
    { kind: "apikey", principal: "apikey:x" },
    { kind: "oidc", principal: "gha:someone-else/repo/.github/workflows/x.yml" },
    { kind: "oidc", principal: "gha:chidionyema/idp/.github/workflows/x.yml@refs/heads/feature" },
    { kind: "founder", principal: "founder:someone" },
    { kind: "edge", principal: "edge:anything-else" },
    {},
    null,
  ]) {
    const s = solomonScope(caller);
    assert.match(String(s.deny), /default deny/, JSON.stringify(caller));
    assert.equal(solomonDecide(caller, tool("github.repo.read"), REPO).allow, false);
  }
});

test("the founder and workflows on main are admitted, inside tier 1 and the estate's prefix", () => {
  for (const caller of [{ kind: "founder", principal: "founder:passkey" }, { kind: "oidc", principal: `gha:${REPO}/.github/workflows/fleet-agent.yml` }]) {
    assert.equal(solomonDecide(caller, tool("github.issue.comment"), REPO).allow, true);
    assert.match(solomonDecide(caller, tool("github.issue.comment"), "someone/else").reason, /outside 'chidionyema\/'/);
    assert.match(solomonDecide(caller, { name: "x.high", tier: TIER.HIGH }, REPO).reason, /tier 2, above/);
  }
});

test("a grant narrows Solomon and never widens it", () => {
  const caller = { kind: "grant", principal: "grant:scout-agent", tools: ["github.repo.read"], tier: 1, prefix: "evil/" };
  const s = solomonScope(caller);
  assert.equal(s.prefix, "chidionyema/", "a prefix outside the estate falls back to the rule's ceiling");
  assert.equal(solomonDecide(caller, tool("github.issue.comment"), REPO).allow, false, "a tool the grant does not name");
  assert.equal(solomonDecide(caller, tool("github.repo.read"), REPO).allow, true);
  assert.equal(solomonScope({ ...caller, tier: 7 }).tier, 1, "a grant tier above the rule is clamped");
});

test("vendor-named identities are refused; neutral ones pass", () => {
  for (const p of ["grant:claude-web", "grant:fleet-gpt5", "grant:kimi-agent", "grant:gemini.argon", "grant:ops_deepseek", "grant:cline-metrics", "grant:zai-glm"]) {
    assert.ok(vendorToken(p), p);
    assert.match(String(solomonScope({ kind: "grant", principal: p, tools: ["*"], tier: 1, prefix: "chidionyema/" }).deny), /names a model vendor/, p);
  }
  for (const p of ["grant:scout-agent", "grant:fleet-worker-1", "grant:pi-coder-1", "grant:metrics-worker", "grant:opencode-ops", "grant:agy-builder"]) {
    assert.equal(vendorToken(p), "", p);
  }
});

test("instruction intake may only comment on idp", () => {
  const edge = { kind: "edge", principal: "edge:instruction-intake" };
  assert.equal(solomonDecide(edge, tool("github.issue.comment"), REPO).allow, true);
  assert.equal(solomonDecide(edge, tool("github.issue.create"), REPO).allow, false);
  assert.equal(solomonDecide(edge, tool("github.issue.comment"), "chidionyema/argon").allow, false);
});

test("no rule reaches tier 2 and every registered tool is decided by a rule", () => {
  assert.ok(SOLOMON_RULES.every((r) => r.max_tier <= TIER.MUTATE));
  const founder = { kind: "founder", principal: "founder:passkey" };
  for (const t of TOOLS) assert.equal(typeof solomonDecide(founder, t, REPO).allow, "boolean", t.name);
});
