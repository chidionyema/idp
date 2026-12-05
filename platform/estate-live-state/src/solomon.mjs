// Solomon: the estate's one authority policy, decided at the live door every agent action crosses
// (the tool gateway, POST /v1/mcp). idp#8925 (LAW 0: one signed default-deny policy for every
// guard), idp#8302 (a web agent reaches the estate through a door or not at all), certification
// obligation O09 (Solomon / DoF).
//
// Founder 2026-12-05 06:22: "Solomon must become a mandatory, non-bypassable authority boundary for
// every estate-connected web and app agent. Not a prompt, voluntary convention, browser extension
// alone or dashboard category."
//
// What it closes (measured on main, 2026-12-05): scopeFor() gave EVERY non-grant caller
// tools ["*"] at tier 1, so any identity kind added later would have held full authority by default;
// and nothing stopped a grant naming a model vendor, against the founder's vendor-neutral identity
// rule (2026-12-04). Here a caller is admitted only by a rule that names its kind and principal, a
// tool and tier inside that rule, and a resource inside its prefix; anything else is DENIED and
// names the reason. "Signed" is how the estate signs code: this file is a control primitive
// (platform/founder-passkey/freeze-check.mjs PROTECTED), so it changes only with the founder's
// Face ID approval of the exact pull request head.

export const SOLOMON_VERSION = "solomon.v1";

// Model and vendor names an estate identity may not carry (founder 2026-12-04). A principal is
// split on . _ : - and refused when any token starts with one of these.
export const VENDOR_TOKENS = Object.freeze([
  "claude", "anthropic", "openai", "chatgpt", "gpt", "codex", "gemini", "google", "bard",
  "deepseek", "kimi", "moonshot", "zai", "glm", "minimax", "mistral", "llama", "meta", "grok",
  "xai", "qwen", "copilot", "cursor", "cline",
]);

const WORKFLOW_ON_MAIN = /^gha:chidionyema\/idp\/\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const GRANT_PRINCIPAL = /^grant:[a-z0-9][a-z0-9._:-]{1,63}$/;

// Every rule the door admits by. Order is irrelevant: kinds are disjoint.
export const SOLOMON_RULES = Object.freeze([
  Object.freeze({ id: "S1-founder", kind: "founder", principal: /^founder:passkey$/, tools: ["*"], max_tier: 1, prefix: "chidionyema/" }),
  Object.freeze({ id: "S2-workflow-on-main", kind: "oidc", principal: WORKFLOW_ON_MAIN, tools: ["*"], max_tier: 1, prefix: "chidionyema/" }),
  // A grant's own tools, tier and prefix apply inside this ceiling (verifyGrant already enforces
  // its HMAC, expiry and 30-day cap).
  Object.freeze({ id: "S3-scoped-grant", kind: "grant", principal: GRANT_PRINCIPAL, tools: ["*"], max_tier: 1, prefix: "chidionyema/", vendor_neutral: true }),
  Object.freeze({ id: "S4-instruction-intake", kind: "edge", principal: /^edge:instruction-intake$/, tools: ["github.issue.comment"], max_tier: 1, prefix: "chidionyema/idp" }),
  // The Generaliser may wake exactly one fleet resource, merge-when-green, which applies its own
  // gates before it merges anything (#8415, founder 2026-12-05 07:54). Nothing else, nowhere else.
  Object.freeze({ id: "S5-generaliser", kind: "edge", principal: /^edge:generaliser$/, tools: ["github.workflow.dispatch"], max_tier: 1, prefix: "chidionyema/idp/.github/workflows/merge-when-green.yml" }),
  // The edge watchdog may wake exactly the second home (the release workflow, which attests the DoF
  // lease and verifies yield) when it is silent or owes a verification (#8415). Nothing else.
  Object.freeze({ id: "S6-watchdog", kind: "edge", principal: /^edge:watchdog$/, tools: ["github.workflow.dispatch"], max_tier: 1, prefix: "chidionyema/idp/.github/workflows/estate-live-state-release.yml" }),
]);

/** The vendor token a principal carries, or "" when it is vendor-neutral. */
export function vendorToken(principal) {
  const body = String(principal ?? "").replace(/^[a-z]+:/, "");
  for (const tok of body.toLowerCase().split(/[._:/-]+/)) {
    const hit = VENDOR_TOKENS.find((v) => tok.startsWith(v));
    if (hit) return hit;
  }
  return "";
}

// Scopes are compared on path components, never on characters (review of #9364, 07:52: a grant
// scoped to chidionyema/idp admitted chidionyema/idp-other through a raw startsWith).
//   "owner/"              the owner's namespace: every repository of that owner
//   "owner/repo"          exactly that repository, and paths inside it ("owner/repo/...")
//   "owner/repo/a/b.yml"  exactly that path, and paths below it
// Anything else (empty, a leading slash, "//", ".." or ".", whitespace, a bare owner without its
// slash) is malformed, and a malformed scope admits nothing.
const SEGMENT = /^[A-Za-z0-9_.-]+$/;

/** The scope's canonical form, or null when it is malformed. */
export function parseScope(scope) {
  if (typeof scope !== "string" || scope.length === 0 || scope.length > 300) return null;
  const namespace = scope.endsWith("/");
  const parts = (namespace ? scope.slice(0, -1) : scope).split("/");
  if (parts.some((p) => !SEGMENT.test(p) || p === "." || p === "..")) return null;
  if (namespace ? parts.length !== 1 : parts.length < 2) return null;
  return { parts, namespace };
}

/** Does `scope` cover `target`, component by component? A malformed side covers nothing. */
export function scopeCovers(scope, target) {
  const s = parseScope(scope);
  const t = parseScope(target);
  if (!s || !t || t.namespace) return false;
  if (t.parts.length < s.parts.length) return false;
  return s.parts.every((p, i) => p === t.parts[i]);
}

/** Is scope `inner` (a grant) within scope `outer` (its rule)? Equal or strictly narrower only. */
export function scopeWithin(inner, outer) {
  const i = parseScope(inner);
  const o = parseScope(outer);
  if (!i || !o) return false;
  if (o.namespace) return i.parts[0] === o.parts[0];
  if (i.namespace) return false;
  return i.parts.length >= o.parts.length && o.parts.every((p, k) => p === i.parts[k]);
}

/** The rule that admits this caller, or null. */
export function solomonRule(caller, rules = SOLOMON_RULES) {
  if (!caller || typeof caller.kind !== "string" || typeof caller.principal !== "string") return null;
  return rules.find((r) => r.kind === caller.kind && r.principal.test(caller.principal)) ?? null;
}

/**
 * The scope a caller may use, or {deny} with the reason. Grants are intersected with their rule:
 * a grant can narrow Solomon, never widen it.
 */
export function solomonScope(caller, rules = SOLOMON_RULES) {
  const rule = solomonRule(caller, rules);
  if (!rule) return { deny: `solomon: no rule admits ${String(caller?.kind ?? "?")} principal '${String(caller?.principal ?? "?").slice(0, 80)}' (default deny)` };
  if (rule.vendor_neutral) {
    const v = vendorToken(caller.principal);
    if (v) return { deny: `solomon ${rule.id}: principal '${caller.principal}' names a model vendor ('${v}'); estate identities are vendor-neutral` };
  }
  let tools = rule.tools, tier = rule.max_tier, prefix = rule.prefix;
  if (caller.kind === "grant") {
    // Narrow only. Review of #9364 (2026-12-05): an out-of-rule grant prefix used to fall back to
    // the rule's own wider prefix, so invalid input EXPANDED authority. Any grant field that is
    // missing, malformed or outside its rule is now a denial, never a substitution.
    const own = caller.tools;
    if (!Array.isArray(own) || own.length === 0 || own.some((t) => typeof t !== "string")) return { deny: `solomon ${rule.id}: grant names no tools` };
    if (!Number.isInteger(caller.tier) || caller.tier < 0) return { deny: `solomon ${rule.id}: grant tier is missing or invalid` };
    if (!scopeWithin(caller.prefix, rule.prefix)) {
      return { deny: `solomon ${rule.id}: grant prefix '${String(caller.prefix).slice(0, 80)}' is outside '${rule.prefix}'; a grant can only narrow` };
    }
    tools = rule.tools.includes("*") ? own : own.includes("*") ? rule.tools : own.filter((t) => rule.tools.includes(t));
    tier = Math.min(rule.max_tier, caller.tier);
    prefix = caller.prefix;
  }
  return { rule: rule.id, tools: [...tools], tier, prefix };
}

/** The decision for one call, after the target is known. */
export function solomonDecide(caller, tool, target, rules = SOLOMON_RULES) {
  const s = solomonScope(caller, rules);
  if (s.deny) return { allow: false, reason: s.deny };
  if (!(s.tools.includes("*") || s.tools.includes(tool.name))) return { allow: false, reason: `solomon ${s.rule}: tool '${tool.name}' is not in this caller's scope` };
  if (!(Number.isInteger(tool.tier) && tool.tier <= s.tier)) return { allow: false, reason: `solomon ${s.rule}: tool '${tool.name}' is tier ${tool.tier}, above this caller's ${s.tier}` };
  const internal = target === "gateway" || target === "ledger" || target === "presence";
  if (!internal && !scopeCovers(s.prefix, target)) return { allow: false, reason: `solomon ${s.rule}: resource '${String(target).slice(0, 120)}' is outside '${s.prefix}'` };
  return { allow: true, rule: s.rule };
}
