// The git door: pre-work admission and deterministic patch custody, on the tool gateway.
// idp#8925 (LAW 0), founder 2026-12-05 06:55: "Pre-work admission: prove the entire authorised
// delivery path before allocating inference or engineering resources. Deterministic patch custody:
// existing code must reach the trusted signing and verification machinery without another LLM
// invocation."
//
// session.bootstrap  probes every leg of the route from instruction to production for one repo and
//                    a set of paths, LIVE (never declared): repository authority (the App can mint a
//                    contents token), verification (main's required checks are not red, the submit
//                    door is active), executor (GitHub Actions is running work), deploy (no touched
//                    deploying workflow is unrehearsed). All legs proven -> a 30-minute lease bound
//                    to principal, repo, paths and main's sha. Any leg unproven -> no lease, and the
//                    refusal names the leg, so no tokens or engineering are spent on a dead route.
// custody.import     takes an EXISTING candidate (any ref or sha) and re-authors its exact tree as
//                    one commit by the estate's GitHub App on a fresh submit/<name> branch. GitHub
//                    may sign App commits created without custom identity or signature data. Never
//                    assume it did: verify exact immutable commit before publishing a ref. Parent
//                    must equal the leased main, and every changed path must remain inside the lease.

import { importManifest, assessPathFence } from "../../lightspeed-promoter/src/path-fence.mjs";
const enc = new TextEncoder();
export const LEASE_PREFIX = "msl1_";
export const LEASE_TTL_MS = 30 * 60 * 1000;
export const MAX_PATHS = 60;
export const ROUTE_LEGS = Object.freeze(["authority", "verification", "executor", "deploy"]);
const READ_REPO = { contents: "read", metadata: "read" };
const WRITE_CONTENTS = { contents: "write", metadata: "read" };
const READ_CHECKS = { checks: "read", actions: "read", contents: "read", metadata: "read" };
const SHA_RE = /^[0-9a-f]{40}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const SUBMIT_RE = /^submit\/[a-z0-9][a-z0-9._-]{2,80}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const needRepo = (a) => {
  const r = String(a?.repo ?? "");
  if (!REPO_RE.test(r)) throw new DoorInputError("repo must be owner/name");
  return r;
};
const PATH_RE = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+/*-]{0,299}$/;

class DoorInputError extends Error {
  constructor(m) {
    super(m);
    this.inputError = true;
  }
}

const b64u = (bytes) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64uToBytes = (s) => {
  const t = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t + "===".slice((t.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

async function leaseKey(env) {
  const root = env?.LIVE_STATE_INGEST_TOKEN;
  if (typeof root !== "string" || root.length === 0) return null;
  const base = await crypto.subtle.importKey("raw", enc.encode(root), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("estate-tool-gateway"), info: enc.encode("lease/v1") },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** A path glob covers a path: exact, a trailing /** prefix, or a single-segment * wildcard. */
export function globCovers(glob, path) {
  if (glob === path) return true;
  if (glob.endsWith("/**")) return path.startsWith(glob.slice(0, -2));
  if (!glob.includes("*")) return false;
  const re = new RegExp("^" + glob.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
  return re.test(path);
}

export async function mintLease(env, claims) {
  const key = await leaseKey(env);
  if (!key) return { ok: false, error: "LIVE_STATE_INGEST_TOKEN not provisioned: no lease key" };
  const body = b64u(enc.encode(JSON.stringify(claims)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return { ok: true, lease: `${LEASE_PREFIX}${body}.${b64u(sig)}` };
}

/** Verify a lease for a principal at a time; returns {ok, claims} or {ok:false, error}. */
export async function verifyLease(env, lease, principal, nowMs) {
  const s = String(lease ?? "");
  if (!s.startsWith(LEASE_PREFIX)) return { ok: false, error: "no lease: call session.bootstrap first" };
  const [body, sig] = s.slice(LEASE_PREFIX.length).split(".");
  if (!body || !sig) return { ok: false, error: "malformed lease" };
  const key = await leaseKey(env);
  if (!key) return { ok: false, error: "no lease key" };
  let good = false;
  try {
    good = await crypto.subtle.verify("HMAC", key, b64uToBytes(sig), enc.encode(body));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, error: "lease signature invalid" };
  let claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(b64uToBytes(body)));
  } catch {
    return { ok: false, error: "malformed lease" };
  }
  if (claims.sub !== principal) return { ok: false, error: `lease belongs to ${claims.sub}, not ${principal}` };
  if (!Number.isFinite(claims.exp) || claims.exp <= nowMs) return { ok: false, error: "lease expired: bootstrap again" };
  return { ok: true, claims };
}

function needPaths(a) {
  const paths = a?.paths;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_PATHS || paths.some((p) => typeof p !== "string" || !PATH_RE.test(p) || p.includes(".."))) {
    throw new DoorInputError(`paths must be 1-${MAX_PATHS} repository paths or globs (no '..')`);
  }
  return [...new Set(paths)].sort();
}

/** Probe the route's legs live. Each leg: {ok, evidence} or {ok:false, why}. */
export async function probeRoute(gh, repo, paths) {
  const legs = {};
  let mainSha = "";
  try {
    const r = await gh.call(repo, WRITE_CONTENTS, "GET", `/repos/${repo}/branches/main`);
    mainSha = String(r?.commit?.sha ?? "");
    legs.authority = SHA_RE.test(mainSha) ? { ok: true, evidence: `contents:write token minted; main ${mainSha.slice(0, 12)}` } : { ok: false, why: "main has no readable head" };
  } catch (e) {
    legs.authority = { ok: false, why: `the estate App cannot write ${repo}: ${String(e.message).slice(0, 160)}` };
  }
  try {
    const rules = await gh.call(repo, READ_REPO, "GET", `/repos/${repo}/rules/branches/main`);
    const required = (Array.isArray(rules) ? rules : []).filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks ?? []).map((c) => c.context);
    const runs = mainSha ? await gh.call(repo, READ_CHECKS, "GET", `/repos/${repo}/commits/${mainSha}/check-runs?per_page=100`) : { check_runs: [] };
    const red = (runs.check_runs ?? []).filter((c) => required.includes(c.name) && ["failure", "timed_out", "cancelled", "action_required"].includes(c.conclusion)).map((c) => c.name);
    const door = await gh.call(repo, READ_CHECKS, "GET", `/repos/${repo}/actions/workflows/submit-gate.yml`);
    legs.verification = red.length === 0 && door?.state === "active"
      ? { ok: true, evidence: `${required.length} required checks, none red on main; submit-gate ${door.state}` }
      : { ok: false, why: red.length ? `required checks red on main: ${red.join(", ")}` : `submit-gate is ${door?.state ?? "missing"}` };
  } catch (e) {
    legs.verification = { ok: false, why: `verification unreadable: ${String(e.message).slice(0, 160)}` };
  }
  try {
    const running = await gh.call(repo, READ_CHECKS, "GET", `/repos/${repo}/actions/runs?status=in_progress&per_page=1`);
    const queued = await gh.call(repo, READ_CHECKS, "GET", `/repos/${repo}/actions/runs?status=queued&per_page=1`);
    const r = Number(running?.total_count ?? 0), q = Number(queued?.total_count ?? 0);
    legs.executor = r > 0 || q === 0 ? { ok: true, evidence: `${r} runs executing, ${q} queued` } : { ok: false, why: `executor stalled: 0 runs executing, ${q} queued` };
  } catch (e) {
    legs.executor = { ok: false, why: `executor unreadable: ${String(e.message).slice(0, 160)}` };
  }
  try {
    const cat = await gh.call(repo, READ_REPO, "GET", `/repos/${repo}/contents/catalog/deploy-rehearsals.json?ref=main`);
    const doc = JSON.parse(new TextDecoder().decode(b64uToBytes(String(cat?.content ?? "").replace(/\s+/g, ""))));
    const uncovered = (doc.uncovered ?? []).map((u) => (typeof u === "string" ? u : u.workflow)).filter(Boolean);
    const hit = paths.filter((p) => uncovered.includes(p));
    legs.deploy = hit.length ? { ok: false, why: `unrehearsed deploying workflow(s) touched: ${hit.join(", ")}` } : { ok: true, evidence: `${(doc.surfaces ?? []).length} rehearsed surfaces; no unrehearsed deploy touched` };
  } catch (e) {
    legs.deploy = { ok: false, why: `deploy catalogue unreadable: ${String(e.message).slice(0, 160)}` };
  }
  return { legs, mainSha };
}

// A GitHub REST readback must prove the exact immutable object, not a caller's
// trailer or committer email. The App creates it without custom author/committer.
export function verifyCreatedCommit(c, expected) {
  const v = c?.commit?.verification;
  return SHA_RE.test(expected.sha ?? "") && c?.sha === expected.sha &&
    c?.commit?.tree?.sha === expected.tree &&
    Array.isArray(c?.parents) && c.parents.length === 1 &&
    c.parents[0]?.sha === expected.base &&
    c?.commit?.message === expected.message &&
    v?.verified === true && v.reason === "valid" &&
    typeof v.signature === "string" && v.signature.length > 0 &&
    typeof v.payload === "string" && v.payload.length > 0;
}

const messageDigest = async (message) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(message))),
  b => b.toString(16).padStart(2, "0"),
).join("");

export const DOOR_TOOLS = Object.freeze([
  {
    name: "session.bootstrap",
    tier: 0,
    description: "Prove the route to production for a repo and the paths you will change, before any work. Returns the live state (main sha, open pull requests) and, only when every leg is proven, a 30-minute lease that custody.import requires.",
    inputSchema: {
      type: "object",
      required: ["repo", "paths"],
      properties: { repo: { type: "string" }, paths: { type: "array", items: { type: "string" } } },
      additionalProperties: false,
    },
    target: (a) => needRepo(a),
    journal: false,
    async execute(a, ctx) {
      const repo = needRepo(a);
      const paths = needPaths(a);
      const nowMs = ctx.nowMs ?? Date.now();
      const { legs, mainSha } = await probeRoute(ctx.gh, repo, paths);
      let pulls = [];
      try {
        pulls = (await ctx.gh.call(repo, READ_REPO, "GET", `/repos/${repo}/pulls?state=open&per_page=50`)).map((p) => ({ number: p.number, head: p.head?.ref, draft: p.draft }));
      } catch {
        pulls = [];
      }
      const unproven = ROUTE_LEGS.filter((l) => !legs[l]?.ok);
      const packet = { repo, main_sha: mainSha, open_pull_requests: pulls, legs, admitted: unproven.length === 0 };
      if (unproven.length) return { output: { ...packet, lease: null, refused: unproven.map((l) => `${l}: ${legs[l]?.why ?? "unproven"}`) } };
      const claims = { lid: crypto.randomUUID(), sub: ctx.principal, session_id:ctx.sessionId??null, repo, paths, main_sha: mainSha, iat: nowMs, exp: nowMs + LEASE_TTL_MS };
      const m = await mintLease(ctx.env, claims);
      if (!m.ok) return { output: { ...packet, admitted: false, lease: null, refused: [m.error] } };
      return { output: { ...packet, lease: m.lease, lease_id: claims.lid, expires_at: new Date(claims.exp).toISOString() } };
    },
  },
  {
    name: "custody.import",
    tier: 1,
    description: "Re-author an existing candidate (ref or sha) as one GitHub-signed commit by the estate App on a fresh submit/<name> branch: same tree, parent = its merge base with main, no model call. Needs a lease from session.bootstrap covering every changed path, a message carrying Claim: and Agent: lines, and idempotency_key.",
    inputSchema: {
      type: "object",
      required: ["repo", "lease", "source", "branch", "message", "idempotency_key"],
      properties: {
        repo: { type: "string" },
        lease: { type: "string" },
        source: { type: "string" },
        branch: { type: "string" },
        message: { type: "string" },
        idempotency_key: { type: "string" },
      },
      additionalProperties: false,
    },
    target: (a) => needRepo(a),
    async execute(a, ctx) {
      const repo = needRepo(a);
      const nowMs = ctx.nowMs ?? Date.now();
      const v = await verifyLease(ctx.env, a.lease, ctx.principal, nowMs);
      if (!v.ok) throw new DoorInputError(v.error);
      if (v.claims.repo !== repo) throw new DoorInputError(`lease is for ${v.claims.repo}, not ${repo}`);
      if((v.claims.session_id??null)!==(ctx.sessionId??null))throw new DoorInputError("lease session mismatch");
      const source = String(a.source ?? "");
      if (!REF_RE.test(source)) throw new DoorInputError("source must be a branch name or a 40-hex sha");
      const branch = String(a.branch ?? "");
      if (!SUBMIT_RE.test(branch)) throw new DoorInputError("branch must be submit/<name> (lowercase, 3-81 chars)");
      const message = String(a.message ?? "");
      if (!/^Claim: \S+#\d+$/m.test(message) || !/^Agent: [a-z0-9][a-z0-9._-]{1,63}$/m.test(message)) throw new DoorInputError("message needs 'Claim: owner/repo#N' and 'Agent: <name>' lines");
      if (message.length > 20000) throw new DoorInputError("message too long");
      const live=await ctx.gh.call(repo,READ_REPO,"GET",`/repos/${repo}/branches/main`);
      const base=v.claims.main_sha;
      if(!SHA_RE.test(base??"")||live?.commit?.sha!==base)throw new DoorInputError("SOURCE_ADVANCED_REHYDRATION_REQUIRED");
      // Resolve branch once, then compare immutable SHAs. No caller-supplied diff.
      const sourceCommit=await ctx.gh.call(repo,READ_REPO,"GET",`/repos/${repo}/commits/${encodeURIComponent(source)}`);
      const sourceHead=sourceCommit?.sha;
      if(!SHA_RE.test(sourceHead??""))throw new DoorInputError("SOURCE_IDENTITY_UNVERIFIED");
      const cmp=await ctx.gh.call(repo,READ_REPO,"GET",`/repos/${repo}/compare/${base}...${sourceHead}?per_page=100&page=1`);
      const files=importManifest(cmp,base,sourceHead);
      if(!files||!files.length)throw new DoorInputError("CANDIDATE_MANIFEST_UNVERIFIED");
      const outside=files.filter(f=>!v.claims.paths.some(g=>globCovers(g,f)));
      if(outside.length)throw new DoorInputError(`paths outside the lease: ${outside.slice(0,8).join(", ")}`);
      if(!assessPathFence(files).ok)throw new DoorInputError("D1_SEAL_REQUIRED");
      const head=cmp.commits.at(-1);
      const tree=String(head.commit?.tree?.sha??"");
      if(!SHA_RE.test(tree)||sourceCommit?.commit?.tree?.sha!==tree)throw new DoorInputError("SOURCE_TREE_UNVERIFIED");
      const door = `\n\nX-Estate-Door: custody.import principal=${ctx.principal} lease=${v.claims.lid} source=${head.sha}`;
      const current=await ctx.gh.call(repo,READ_REPO,"GET",`/repos/${repo}/branches/main`);
      if(current?.commit?.sha!==base)throw new DoorInputError("SOURCE_ADVANCED_REHYDRATION_REQUIRED");
      const exactMessage = message + door;
      const made = await ctx.gh.call(repo, WRITE_CONTENTS, "POST", `/repos/${repo}/git/commits`, { message: exactMessage, tree, parents: [base] });
      // Creating an immutable object is not publication. No branch may refer to
      // this object until an independent GET proves the exact signed commit.
      if (!SHA_RE.test(made?.sha ?? "")) throw new DoorInputError("COMMIT_IDENTITY_UNVERIFIED");
      const signedCommit = await ctx.gh.call(repo, READ_REPO, "GET", `/repos/${repo}/commits/${made.sha}`);
      if (!verifyCreatedCommit(signedCommit, { sha: made.sha, tree, base, message: exactMessage })) {
        throw new DoorInputError("COMMIT_PROVENANCE_UNVERIFIED");
      }
      const beforePublish = await ctx.gh.call(repo, READ_REPO, "GET", `/repos/${repo}/branches/main`);
      if (beforePublish?.commit?.sha !== base) throw new DoorInputError("SOURCE_ADVANCED_REHYDRATION_REQUIRED");
      if (v.claims.exp <= (ctx.nowMs ?? Date.now())) throw new DoorInputError("lease expired before publication");
      const message_sha256 = await messageDigest(exactMessage);
      await ctx.gh.call(repo, WRITE_CONTENTS, "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: made.sha });
      return { output: { branch, commit: made.sha, tree, base, source_head: head.sha, files: files.length, message_sha256 }, ref: `https://github.com/${repo}/tree/${branch}` };
    },
    async readback(a, out, ctx) {
      const repo = String(a.repo);
      const ref = await ctx.gh.call(repo, READ_REPO, "GET", `/repos/${repo}/git/ref/heads/${out.branch}`);
      const c = await ctx.gh.call(repo, READ_REPO, "GET", `/repos/${repo}/commits/${out.commit}`);
      const onRef = ref?.object?.sha === out.commit;
      const sameTree = c?.commit?.tree?.sha === out.tree;
      const message = c?.commit?.message;
      const sameMessage = typeof message === "string" && await messageDigest(message) === out.message_sha256;
      const signed = sameMessage && verifyCreatedCommit(c, { sha: out.commit, tree: out.tree, base: out.base, message });
      return {
        verified: onRef && sameTree && signed,
        state: { ref: ref?.object?.sha, tree: c?.commit?.tree?.sha, verification: c?.commit?.verification?.reason ?? null, same_message: sameMessage, parent: c?.parents?.[0]?.sha ?? null },
        summary: `ref ${onRef ? "points at" : "does not point at"} the commit; tree ${sameTree ? "identical" : "differs"}; GitHub signature and exact commit ${signed ? "verified" : "NOT verified"}`,
      };
    },
  },
]);
