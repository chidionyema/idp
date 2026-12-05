// Falsifiers for Solomon, the one authority policy at the tool gateway (founder 2026-12-05 06:22:
// "a mandatory, non-bypassable authority boundary for every estate-connected web and app agent").
import test from "node:test";
import assert from "node:assert/strict";
import { parseScope, scopeCovers, scopeWithin, SOLOMON_RULES, solomonDecide, solomonScope, vendorToken } from "../src/solomon.mjs";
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
  const prefixes = ["chidionyema/", "chidionyema/idp", "chidionyema/argon", "chidionyema/idp-other", "evil/", "", "chidionyem", "chidionyema", "chidionyema//idp", "chidionyema/../idp", "/chidionyema/idp", undefined, 7];
  const targets = ["chidionyema/idp", "chidionyema/idp-other", "chidionyema/idpx", "chidionyema/argon", "chidionyema/idp/.github/workflows/x.yml", "chidionyem/idp", "evil/idp"];
  const toolSets = [["*"], ["github.repo.read"], ["github.issue.comment", "github.repo.read"], [], undefined, ["nope.tool"]];
  const tiers = [0, 1, 2, 9, -1, undefined, 0.5];
  let admitted = 0;
  for (let i = 0; i < 2000; i++) {
    const g = { kind: "grant", principal: "grant:scout-agent", tools: pick(toolSets), tier: pick(tiers), prefix: pick(prefixes) };
    const s = solomonScope(g);
    if (s.deny) continue;
    admitted++;
    assert.ok(typeof g.prefix === "string" && s.prefix === g.prefix && scopeWithin(s.prefix, "chidionyema/"), JSON.stringify(g));
    assert.ok(s.tier <= g.tier && s.tier <= 1, JSON.stringify(g));
    assert.ok(g.tools.includes("*") || s.tools.every((t) => g.tools.includes(t)), JSON.stringify(g));
    for (const t of TOOLS) {
      for (const target of targets) {
        const d = solomonDecide(g, t, target);
        if (d.allow) assert.ok((g.tools.includes("*") || g.tools.includes(t.name)) && t.tier <= g.tier && scopeCovers(g.prefix, target), `${t.name} ${target} ${JSON.stringify(g)}`);
      }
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

// Review of #9364 at d798d06 (07:52): component boundaries, never characters.
test("an exact repository scope never admits a sibling that shares its leading characters", () => {
  const g = { kind: "grant", principal: "grant:scout-agent", tools: ["*"], tier: 1, prefix: "chidionyema/idp" };
  assert.equal(solomonDecide(g, tool("github.repo.read"), "chidionyema/idp").allow, true, "the exact repository");
  assert.equal(solomonDecide(g, tool("github.repo.read"), "chidionyema/idp/.github/workflows/ci.yml").allow, true, "a path inside it");
  for (const sibling of ["chidionyema/idp-other", "chidionyema/idpx", "chidionyema/idp.git", "chidionyema/id", "chidionyema/argon"]) {
    assert.equal(solomonDecide(g, tool("github.repo.read"), sibling).allow, false, sibling);
  }
});

test("an owner namespace (trailing slash) admits that owner's repositories and no other owner", () => {
  const g = { kind: "grant", principal: "grant:scout-agent", tools: ["*"], tier: 1, prefix: "chidionyema/" };
  assert.equal(solomonDecide(g, tool("github.repo.read"), "chidionyema/argon").allow, true);
  assert.equal(solomonDecide(g, tool("github.repo.read"), "chidionyema-evil/idp").allow, false);
  assert.equal(solomonDecide(g, tool("github.repo.read"), "chidionyem/idp").allow, false);
});

test("malformed or partial scopes admit nothing, as grants and as targets", () => {
  for (const bad of ["", "chidionyema", "chidionyema//idp", "chidionyema/../idp", "/chidionyema/idp", "chidionyema/ idp", "chidionyema/./idp", "chidionyema/idp/"]) {
    assert.equal(parseScope(bad), null, bad);
    const g = { kind: "grant", principal: "grant:scout-agent", tools: ["*"], tier: 1, prefix: bad };
    assert.ok(solomonScope(g).deny, `grant prefix '${bad}'`);
  }
  const ok = { kind: "grant", principal: "grant:scout-agent", tools: ["*"], tier: 1, prefix: "chidionyema/idp" };
  for (const bad of ["chidionyema/idp/../argon", "chidionyema//idp", "", "chidionyema/"]) assert.equal(solomonDecide(ok, tool("github.repo.read"), bad).allow, false, `target '${bad}'`);
});

test("internal resources are decided apart from repository scopes", () => {
  const g = { kind: "grant", principal: "grant:scout-agent", tools: ["*"], tier: 1, prefix: "chidionyema/idp" };
  for (const internal of ["gateway", "ledger", "presence"]) assert.equal(solomonDecide(g, tool("github.repo.read"), internal).allow, true, internal);
  assert.equal(scopeCovers("chidionyema/idp", "gateway"), false, "an internal name is not a repository path");
});

test("read versus mutation: a read-only grant never reaches a tier-1 mutation, inside its own repository", () => {
  const g = { kind: "grant", principal: "grant:scout-agent", tools: ["github.repo.read"], tier: 0, prefix: "chidionyema/idp" };
  assert.equal(solomonDecide(g, { name: "github.repo.read", tier: 0 }, "chidionyema/idp").allow, true);
  assert.equal(solomonDecide(g, { name: "github.issue.comment", tier: 1 }, "chidionyema/idp").allow, false);
  assert.equal(solomonDecide({ ...g, tools: ["*"] }, { name: "github.issue.comment", tier: 1 }, "chidionyema/idp").allow, false, "tier 0 caps a wildcard");
});

test("a legitimate narrow grant keeps exactly its narrowing", () => {
  const s = solomonScope({ kind: "grant", principal: "grant:scout-agent", tools: ["github.repo.read"], tier: 1, prefix: "chidionyema/idp/docs" });
  assert.deepEqual([s.prefix, s.tools, s.tier], ["chidionyema/idp/docs", ["github.repo.read"], 1]);
  assert.equal(scopeWithin("chidionyema/idp/docs", "chidionyema/"), true);
  assert.equal(scopeWithin("chidionyema/", "chidionyema/idp"), false, "a namespace is wider than a repository");
  assert.equal(scopeWithin("chidionyema/idp-other", "chidionyema/idp"), false);
});
