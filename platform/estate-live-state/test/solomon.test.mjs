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

test("a grant narrows Solomon and never widens it: invalid input is denial, never substitution", () => {
  const ok = { kind: "grant", principal: "grant:scout-agent", tools: ["github.repo.read"], tier: 1, prefix: "chidionyema/idp" };
  const s = solomonScope(ok);
  assert.equal(s.prefix, "chidionyema/idp");
  assert.equal(solomonDecide(ok, tool("github.repo.read"), "chidionyema/argon").allow, false, "the grant's own narrower prefix holds");
  assert.equal(solomonDecide(ok, tool("github.issue.comment"), REPO).allow, false, "a tool the grant does not name");
  assert.equal(solomonDecide(ok, tool("github.repo.read"), REPO).allow, true);
  assert.equal(solomonScope({ ...ok, tier: 7 }).tier, 1, "a grant tier above the rule is clamped down");
  for (const bad of [{ prefix: "evil/" }, { prefix: "" }, { prefix: undefined }, { prefix: 42 }, { tools: [] }, { tools: undefined }, { tools: [1] }, { tier: -1 }, { tier: undefined }, { tier: 0.5 }]) {
    const d = solomonScope({ ...ok, ...bad });
    assert.ok(d.deny, `must deny ${JSON.stringify(bad)}`);
    assert.equal(solomonDecide({ ...ok, ...bad }, tool("github.repo.read"), REPO).allow, false, JSON.stringify(bad));
  }
});

test("property: over 2,000 random grants the admitted scope is always inside both the grant and its rule", () => {
  let seed = 9364;
  const r = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const prefixes = ["chidionyema/", "chidionyema/idp", "chidionyema/argon", "evil/", "", "chidionyem", undefined, 7];
  const toolSets = [["*"], ["github.repo.read"], ["github.issue.comment", "github.repo.read"], [], undefined, ["nope.tool"]];
  const tiers = [0, 1, 2, 9, -1, undefined, 0.5];
  let admitted = 0;
  for (let i = 0; i < 2000; i++) {
    const g = { kind: "grant", principal: "grant:scout-agent", tools: pick(toolSets), tier: pick(tiers), prefix: pick(prefixes) };
    const s = solomonScope(g);
    if (s.deny) continue;
    admitted++;
    assert.ok(typeof g.prefix === "string" && s.prefix.startsWith(g.prefix) && s.prefix.startsWith("chidionyema/"), JSON.stringify(g));
    assert.ok(s.tier <= g.tier && s.tier <= 1, JSON.stringify(g));
    assert.ok(g.tools.includes("*") || s.tools.every((t) => g.tools.includes(t)), JSON.stringify(g));
    for (const t of TOOLS) {
      const d = solomonDecide(g, t, "chidionyema/idp");
      if (d.allow) assert.ok((g.tools.includes("*") || g.tools.includes(t.name)) && t.tier <= g.tier && "chidionyema/idp".startsWith(g.prefix), `${t.name} ${JSON.stringify(g)}`);
    }
  }
  assert.ok(admitted > 50, "the property was exercised on admitted grants");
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
