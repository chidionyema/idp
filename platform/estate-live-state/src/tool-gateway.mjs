// The estate tool gateway: one MCP endpoint at the edge for every agent in the fleet.
//
// POST https://live.<zone>/v1/mcp speaks MCP (JSON-RPC 2.0 over Streamable HTTP, JSON responses):
// initialize, ping, tools/list, tools/call, plus capabilities/request_missing and receipts/get.
// Any MCP client (a GitHub Actions job, a CLI agent, a hosted connector) points its HTTP transport
// here with one Authorization: Bearer credential; no caller ever holds a provider key.
//
// The caller's identity comes from a signature, never from the body:
//   - a GitHub Actions OIDC token from a workflow on main (src/oidc.mjs): identity gha:<workflow>;
//   - the founder's passkey session;
//   - a scoped grant "mtg1_<claims>.<hmac>" minted at POST /v1/mcp/grants by the founder session or
//     the estate's ingest credential. The HMAC key is HKDF-derived from LIVE_STATE_INGEST_TOKEN with
//     its own label (R52: one root, code derives the rest), so no new secret is seeded.
// A grant names its principal, the tools it may call, the resource prefix and a risk ceiling.
// Tier 2 (high impact: visibility, permissions, money, outside mail) is never mintable here and no
// tier-2 tool is registered: those need the founder's Face ID, which is a separate door.
//
// Every call is journalled in ToolGatewayDO (one writer): idempotency by (principal, key), the same
// key with different arguments refused, and each completed call sealed into a hash-chained receipt
// (prev_receipt_hash -> receipt_hash over canonical JSON). A call is VERIFIED only when an
// independent readback (a second request, or a local recomputation such as the git blob hash)
// agrees with the effect; an HTTP 200 alone is RECONCILE_REQUIRED. A tool that does not exist is
// recorded once as a capability gap (deduplicated by name) and answered with a structured error.

import { canonicalJson, sha256Hex, CANONICAL_SURFACES } from "./instruction-custody.mjs";
import { PRESENCE_TOOLS, presenceStats } from "./presence.mjs";
import { DOOR_TOOLS } from "./git-door.mjs";
import { solomonDecide, solomonScope, vendorToken, scopeCovers } from "./solomon.mjs";
import { CORS, handleWebAgentDoor, webAgentJournal, wwwAuthenticate } from "./mcp-oauth.mjs";
import { signGithubAppJwt } from "../../lightspeed-promoter/src/github.ts";
import { issueLease, submitLease, LeaseError } from "./web-task-lease.mjs";

export const GATEWAY_SCHEMA = "estate-tool-gateway.v1";
export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const GRANT_PREFIX = "mtg1_";
export const GENESIS_HASH = "0".repeat(64);
export const MAX_GRANT_DAYS = 30;
export const INFLIGHT_STALE_MS = 5 * 60 * 1000;
export const TIER = Object.freeze({ READ: 0, MUTATE: 1, HIGH: 2 });
export const ENROLL_TTL_MS = 15 * 60 * 1000;
export const ENROLL_MAX_PENDING = 20;
export const ENROLL_MAX_AGENTS = 20;
const GRANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORIGIN = "https://live.meridianlabs.cloud";

const enc = new TextEncoder();
const GITHUB_API = "https://api.github.com";
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const PRINCIPAL_RE = /^[a-z0-9][a-z0-9._:-]{1,63}$/;
const KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_.-]{1,63}$/;
const DEFAULT_PREFIX = "chidionyema/";
const MAX_BODY = 60000;
const MAX_STORED_OUTPUT = 16384;

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

const b64u = (bytes) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64uToBytes = (s) => {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

// ---------------------------------------------------------------------------------------------
// Grants

async function grantKey(env) {
  const root = env?.LIVE_STATE_INGEST_TOKEN;
  if (typeof root !== "string" || root.length === 0) return null;
  const base = await crypto.subtle.importKey("raw", enc.encode(root), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("estate-tool-gateway"), info: enc.encode("grant/v1") },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** Validate grant claims; returns an error string or null. */
export function grantClaimsError(c, nowS) {
  if (!c || typeof c !== "object") return "claims missing";
  if (!PRINCIPAL_RE.test(String(c.sub ?? ""))) return "sub must match ^[a-z0-9][a-z0-9._:-]{1,63}$";
  const vendor = vendorToken(c.sub);
  if (vendor) return `sub names a model vendor ('${vendor}'); estate identities are vendor-neutral (solomon S3)`;
  if (!Array.isArray(c.tools) || c.tools.length === 0 || c.tools.some((t) => t !== "*" && !TOOL_NAME_RE.test(String(t)))) return "tools must be a non-empty list of tool names or *";
  if (typeof c.prefix !== "string" || c.prefix.length > 140) return "prefix must be a string";
  if (c.tier !== TIER.READ && c.tier !== TIER.MUTATE) return "tier must be 0 (read) or 1 (idempotent mutation); tier 2 needs the founder's Face ID";
  if (!Number.isInteger(c.exp) || c.exp <= nowS) return "grant expired";
  if (c.exp - nowS > MAX_GRANT_DAYS * 86400 + 60) return `grant lifetime exceeds ${MAX_GRANT_DAYS} days`;
  return null;
}

export async function mintGrant(env, { sub, tools, prefix = DEFAULT_PREFIX, tier = TIER.READ, ttlDays = 7 }, nowMs = Date.now()) {
  const key = await grantKey(env);
  if (!key) return { ok: false, status: 503, error: "LIVE_STATE_INGEST_TOKEN not provisioned: no grant key" };
  const nowS = Math.floor(nowMs / 1000);
  const days = Math.min(Math.max(Number(ttlDays) || 7, 1), MAX_GRANT_DAYS);
  const claims = { v: 1, gid: crypto.randomUUID(), sub, tools, prefix, tier, iat: nowS, exp: nowS + Math.round(days * 86400) };
  const bad = grantClaimsError(claims, nowS);
  if (bad) return { ok: false, status: 422, error: bad };
  const body = b64u(enc.encode(canonicalJson(claims)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return { ok: true, grant: `${GRANT_PREFIX}${body}.${b64u(sig)}`, claims };
}

export async function verifyGrant(env, token, nowMs = Date.now()) {
  if (typeof token !== "string" || !token.startsWith(GRANT_PREFIX)) return { ok: false, error: "GRANT_MALFORMED" };
  const parts = token.slice(GRANT_PREFIX.length).split(".");
  if (parts.length !== 2) return { ok: false, error: "GRANT_MALFORMED" };
  const key = await grantKey(env);
  if (!key) return { ok: false, error: "GRANT_KEY_NOT_PROVISIONED" };
  let valid = false;
  try {
    valid = await crypto.subtle.verify("HMAC", key, b64uToBytes(parts[1]), enc.encode(parts[0]));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, error: "GRANT_SIGNATURE" };
  let claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(b64uToBytes(parts[0])));
  } catch {
    return { ok: false, error: "GRANT_MALFORMED" };
  }
  const bad = grantClaimsError(claims, Math.floor(nowMs / 1000));
  if (bad) return { ok: false, error: `GRANT_INVALID: ${bad}` };
  return { ok: true, principal: `grant:${claims.sub}`, grant_id: claims.gid, tools: claims.tools, prefix: claims.prefix, tier: claims.tier };
}

// ---------------------------------------------------------------------------------------------
// GitHub transport (the estate GitHub App; installation token scoped to one repository)

function githubClient(env, nowMs) {
  const fetchImpl = env?.__fetch ?? ((u, i) => fetch(u, i));
  const headers = (token) => ({
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "estate-tool-gateway",
  });
  async function token(repo, permissions) {
    if (env?.__githubToken) return env.__githubToken;
    if (!env?.FLEET_GH_APP_ID || !env?.FLEET_GH_APP_PEM) throw new Error("GitHub App not provisioned (FLEET_GH_APP_ID, FLEET_GH_APP_PEM)");
    const jwt = await signGithubAppJwt(String(env.FLEET_GH_APP_ID), env.FLEET_GH_APP_PEM, Math.floor(nowMs / 1000));
    const inst = await fetchImpl(`${GITHUB_API}/repos/${repo}/installation`, { headers: headers(jwt) });
    if (!inst.ok) throw new Error(`App not installed on ${repo} (HTTP ${inst.status})`);
    const id = (await inst.json()).id;
    const r = await fetchImpl(`${GITHUB_API}/app/installations/${id}/access_tokens`, {
      method: "POST",
      headers: { ...headers(jwt), "Content-Type": "application/json" },
      body: JSON.stringify({ repositories: [repo.split("/")[1]], permissions }),
    });
    if (!r.ok) throw new Error(`installation token refused for ${JSON.stringify(permissions)} (HTTP ${r.status})`);
    return (await r.json()).token;
  }
  async function call(repo, permissions, method, path, body) {
    const t = await token(repo, permissions);
    const r = await fetchImpl(`${GITHUB_API}${path}`, {
      method,
      headers: { ...headers(t), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text.slice(0, 500) };
    }
    if (!r.ok) throw new Error(`GitHub ${method} ${path} HTTP ${r.status}: ${String(data?.message ?? "").slice(0, 200)}`);
    return data;
  }
  return { call };
}

async function gitBlobSha(bytes) {
  const head = enc.encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head, 0);
  all.set(bytes, head.length);
  return hex(await crypto.subtle.digest("SHA-1", all));
}

function needRepo(args) {
  const repo = String(args?.repo ?? "");
  if (!REPO_RE.test(repo)) throw new ToolInputError("repo must be owner/name");
  return repo;
}
function needText(args, field, max) {
  const v = args?.[field];
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new ToolInputError(`${field} must be a non-empty string of at most ${max} characters`);
  return v;
}
class ToolInputError extends Error {}

const attribution = (ctx) => `\n\n<!-- estate-tool-gateway principal=${ctx.principal} key=${ctx.key} -->`;

// ---------------------------------------------------------------------------------------------
// The tool registry. Each tool: execute() makes the effect, readback() checks it independently.

const READ = { issues: "read", contents: "read", metadata: "read" };
const ISSUES_WRITE = { issues: "write", metadata: "read" };

export const TOOLS = Object.freeze([
  {
    name: "github.repo.read",
    tier: TIER.READ,
    description: "Read a repository's identity and settings (id, visibility, default branch).",
    inputSchema: { type: "object", required: ["repo"], properties: { repo: { type: "string", description: "owner/name" } }, additionalProperties: false },
    target: (a) => needRepo(a),
    async execute(a, ctx) {
      const repo = needRepo(a);
      const d = await ctx.gh.call(repo, READ, "GET", `/repos/${repo}`);
      return { output: { id: d.id, full_name: d.full_name, private: d.private, visibility: d.visibility, default_branch: d.default_branch, archived: d.archived }, ref: d.html_url };
    },
    async readback(a, out, ctx) {
      const repo = needRepo(a);
      const d = await ctx.gh.call(repo, READ, "GET", `/repos/${repo}`);
      const state = { id: d.id, full_name: d.full_name, private: d.private };
      const verified = d.id === out.id && d.full_name === out.full_name && d.private === out.private;
      return { verified, state, summary: `second GET /repos/${repo}: id ${d.id}, private ${d.private}` };
    },
  },
  {
    name: "github.file.read",
    tier: TIER.READ,
    description: "Read one file at a ref; its git blob hash is recomputed from the bytes before it is returned.",
    inputSchema: {
      type: "object",
      required: ["repo", "path"],
      properties: { repo: { type: "string" }, path: { type: "string" }, ref: { type: "string", description: "branch, tag or sha; default the default branch" } },
      additionalProperties: false,
    },
    target: (a) => needRepo(a),
    async execute(a, ctx) {
      const repo = needRepo(a);
      const path = needText(a, "path", 500);
      if (path.split("/").some((s) => s === ".." || s === "")) throw new ToolInputError("path must be a relative repository path");
      const q = a.ref ? `?ref=${encodeURIComponent(String(a.ref))}` : "";
      const d = await ctx.gh.call(repo, READ, "GET", `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}${q}`);
      if (Array.isArray(d) || d?.type !== "file") throw new ToolInputError("path is not a file");
      if (d.encoding !== "base64" || typeof d.content !== "string") throw new ToolInputError("file too large for the contents API (over 1 MB)");
      const bytes = b64uToBytes(d.content.replace(/\s/g, "").replace(/\+/g, "-").replace(/\//g, "_"));
      return { output: { path: d.path, sha: d.sha, size: d.size, text: new TextDecoder().decode(bytes) }, ref: d.html_url, bytes };
    },
    async readback(_a, out, _ctx, extra) {
      const computed = await gitBlobSha(extra.bytes);
      return { verified: computed === out.sha, state: { blob_sha: computed }, summary: `git blob hash recomputed from the returned bytes: ${computed === out.sha ? "matches" : "DIFFERS FROM"} ${out.sha}` };
    },
  },
  {
    name: "github.issue.comment",
    tier: TIER.MUTATE,
    description: "Comment on an issue or pull request. Requires idempotency_key; the comment is read back and its body hash compared.",
    inputSchema: {
      type: "object",
      required: ["repo", "issue", "body", "idempotency_key"],
      properties: { repo: { type: "string" }, issue: { type: "integer", minimum: 1 }, body: { type: "string" }, idempotency_key: { type: "string" } },
      additionalProperties: false,
    },
    target: (a) => needRepo(a),
    async execute(a, ctx) {
      const repo = needRepo(a);
      const n = Number(a.issue);
      if (!Number.isInteger(n) || n < 1) throw new ToolInputError("issue must be a positive integer");
      const body = needText(a, "body", MAX_BODY) + attribution(ctx);
      const d = await ctx.gh.call(repo, ISSUES_WRITE, "POST", `/repos/${repo}/issues/${n}/comments`, { body });
      return { output: { comment_id: d.id, issue: n, body_sha256: await sha256Hex(body) }, ref: d.html_url };
    },
    async readback(a, out, ctx) {
      const repo = needRepo(a);
      const d = await ctx.gh.call(repo, ISSUES_WRITE, "GET", `/repos/${repo}/issues/comments/${out.comment_id}`);
      const observed = await sha256Hex(String(d.body ?? ""));
      const onIssue = String(d.issue_url ?? "").endsWith(`/issues/${out.issue}`);
      return { verified: observed === out.body_sha256 && onIssue, state: { comment_id: d.id, body_sha256: observed, issue_url: d.issue_url }, summary: `GET comment ${d.id}: body hash ${observed === out.body_sha256 ? "matches" : "differs"}` };
    },
  },
  {
    name: "github.issue.create",
    tier: TIER.MUTATE,
    description: "Open an issue. Requires idempotency_key; the issue is read back and its title and body hashes compared.",
    inputSchema: {
      type: "object",
      required: ["repo", "title", "body", "idempotency_key"],
      properties: { repo: { type: "string" }, title: { type: "string" }, body: { type: "string" }, idempotency_key: { type: "string" } },
      additionalProperties: false,
    },
    target: (a) => needRepo(a),
    async execute(a, ctx) {
      const repo = needRepo(a);
      const title = needText(a, "title", 256);
      const body = needText(a, "body", MAX_BODY) + attribution(ctx);
      const d = await ctx.gh.call(repo, ISSUES_WRITE, "POST", `/repos/${repo}/issues`, { title, body });
      return { output: { number: d.number, title_sha256: await sha256Hex(title), body_sha256: await sha256Hex(body) }, ref: d.html_url };
    },
    async readback(a, out, ctx) {
      const repo = needRepo(a);
      const d = await ctx.gh.call(repo, ISSUES_WRITE, "GET", `/repos/${repo}/issues/${out.number}`);
      const t = await sha256Hex(String(d.title ?? ""));
      const b = await sha256Hex(String(d.body ?? ""));
      return { verified: t === out.title_sha256 && b === out.body_sha256, state: { number: d.number, title_sha256: t, body_sha256: b }, summary: `GET issue #${d.number}: title and body hashes ${t === out.title_sha256 && b === out.body_sha256 ? "match" : "differ"}` };
    },
  },
  {
    name: "instructions.intake",
    tier: TIER.MUTATE,
    description: "Put a founder instruction into the estate's instruction ledger verbatim (any agent surface). Requires idempotency_key; the ledger is read back and the verbatim hash compared.",
    inputSchema: {
      type: "object",
      required: ["verbatim_text", "surface", "idempotency_key"],
      properties: {
        verbatim_text: { type: "string", description: "the founder's words, exactly as given" },
        surface: { type: "string", description: "where he said it: telegram, voice, chatgpt, gemini, pi, ..." },
        provider: { type: "string" },
        said_at: { type: "string", description: "ISO time he said it" },
        idempotency_key: { type: "string" },
      },
      additionalProperties: false,
    },
    target: () => "ledger",
    async execute(a, ctx) {
      return ledgerIntake(ctx.env, { verbatim: needText(a, "verbatim_text", MAX_BODY), surface: needText(a, "surface", 64), provider: a.provider, said_at: a.said_at, actor: ctx.principal, session: ctx.key });
    },
    async readback(a, out, ctx) {
      const rb = await ledgerReadback(ctx.env, out);
      // A surface is ENFORCED by this door only when an agent that belongs to it has just put a prompt through and the
      // ledger read it back by hash. The declared surface and the grant's principal must name the same surface.
      const surface = surfaceFor(a.surface, ctx.principal);
      if (rb.verified && surface) {
        await ledgerPost(ctx.env, "/instructions/coverage", { surface_id: surface.surface_id, provider: surface.provider, status: "ENFORCED", door: `MCP gateway instructions.intake: ${surface.surface_id} -> ledger -> readback by sha256`, falsifier_receipt_sha256: await sha256Hex(`${out.instruction_id}|${out.verbatim_sha256}|${surface.surface_id}`), notes: `principal ${ctx.principal}`.slice(0, 120) }).catch(() => {});
      }
      return rb;
    },
  },
  {
    name: "gateway.receipt.read",
    tier: TIER.READ,
    description: "Read a receipt this gateway issued, with its place in the hash chain.",
    inputSchema: { type: "object", required: ["receipt_id"], properties: { receipt_id: { type: "string" } }, additionalProperties: false },
    target: () => "gateway",
    journal: false,
    async execute(a, ctx) {
      const r = await ctx.journal("GET", `/receipt?id=${encodeURIComponent(String(a?.receipt_id ?? ""))}`);
      if (!receiptVisible(r.receipt, ctx.caller)) throw new ToolInputError("no accessible receipt");
      return { output: r.receipt };
    },
  },
  // Presence core (src/presence.mjs): memory and voice-turn state for every inhabitant.
  ...PRESENCE_TOOLS,
  // The git door (src/git-door.mjs): pre-work admission and deterministic patch custody.
  ...DOOR_TOOLS,
  {
    name: "web.task.lease",
    tier: TIER.MUTATE,
    description: "Lease a MERIDIAN-TASK-V1 packet: exact bytes and modes of up to 3 files on main for an issue. The lease belongs to the calling principal, is single-use and expires.",
    inputSchema: {
      type: "object",
      required: ["repo", "issue", "paths", "idempotency_key"],
      properties: {
        repo: { type: "string" },
        issue: { type: "integer", minimum: 1 },
        paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
        acceptance: { type: "string" },
        ttl_ms: { type: "integer" },
        idempotency_key: { type: "string" },
      },
      additionalProperties: false,
    },
    target: (a) => needRepo(a),
    async execute(a, ctx) {
      const repo = needRepo(a);
      try {
        const l = await issueLease({ journal: ctx.journal, gh: ctx.gh, role: ctx.principal, grantId: ctx.grantId, sessionId:ctx.sessionId, repo, issue: a.issue, paths: a.paths, acceptance: a.acceptance, ttlMs: a.ttl_ms, nowMs: Date.now() });
        return { output: { lease_id: l.lease_id, expires_at_ms: l.expires_at_ms, task_id: l.task_id, payload_sha256: l.payload_sha256, packet: l.packet }, ref: l.lease_id };
      } catch (e) {
        if (e instanceof LeaseError || e?.name === "PacketError") throw new ToolInputError(e.code ?? e.message);
        throw e;
      }
    },
    async readback(a, out, ctx) {
      const r = await ctx.journal("GET", `/wtlease/get?id=${encodeURIComponent(out.lease_id)}`);
      const rec = r.record;
      const verified = !!rec && rec.role === ctx.principal && rec.packet?.payload_sha256 === out.payload_sha256;
      return { verified, state: { status: rec?.status ?? null, payload_sha256: rec?.packet?.payload_sha256 ?? null }, summary: `lease ${out.lease_id}: ${rec?.status ?? "absent"}` };
    },
  },
  {
    name: "web.task.submit",
    tier: TIER.MUTATE,
    description: "Spend a lease: validate a MERIDIAN-PATCH-V1 proposal and push submit/wt-<issue>-<sha> with the Claim, Agent and Proof-Command trailers and a SHIP-CONTRACT claim comment.",
    inputSchema: {
      type: "object",
      required: ["repo", "lease_id", "proposal", "proof_command", "ship_contract", "idempotency_key"],
      properties: {
        repo: { type: "string" },
        lease_id: { type: "string" },
        proposal: { type: "object" },
        proof_command: { type: "string" },
        ship_contract: {
          type: "object",
          required: ["accept", "optimus", "failure_classes", "debug_pack"],
          properties: { accept: { type: "string" }, optimus: { type: "string" }, failure_classes: { type: "string" }, debug_pack: { type: "string" } },
          additionalProperties: false,
        },
        idempotency_key: { type: "string" },
      },
      additionalProperties: false,
    },
    target: (a) => needRepo(a),
    async execute(a, ctx) {
      const repo = needRepo(a);
      try {
        const r = await submitLease({ journal: ctx.journal, gh: ctx.gh, role: ctx.principal, repo, grantId: ctx.grantId, sessionId:ctx.sessionId, leaseId: a.lease_id, proposal: a.proposal, proofCommand: a.proof_command, shipContract: a.ship_contract, nowMs: Date.now() });
        return { output: r, ref: r.submit_ref };
      } catch (e) {
        if (e instanceof LeaseError || e?.name === "PacketError") throw new ToolInputError(e.code ?? e.message);
        throw e;
      }
    },
    async readback(a, out, ctx) {
      const repo = needRepo(a);
      const d = await ctx.gh.call(repo, READ, "GET", `/repos/${repo}/git/ref/heads/${out.submit_ref}`);
      return { verified: d.object?.sha === out.commit_sha, state: { ref: out.submit_ref, sha: d.object?.sha ?? null }, summary: `GET ref ${out.submit_ref}: ${String(d.object?.sha ?? "").slice(0, 8)}` };
    },
  },
]);

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// Receipts contain original output (including source bytes). A receipt id is not
// a bearer capability. Both the RPC alias and the tool use this same authority check.
function receiptVisible(receipt, caller) {
  if (!receipt || !caller) return false;
  if (caller.kind === "founder" && caller.principal === "founder:passkey") return true;
  if (receipt.principal !== caller.principal) return false;
  const original = TOOL_BY_NAME.get(receipt.tool);
  if (!original || !solomonDecide(caller, original, receipt.resource_target).allow) return false;
  return true;
}

/** Tools other estate surfaces decide with this grant (#8925, #9315): they are not served by /v1/mcp, so a
 *  grant may name them without the gateway registering them, and Solomon scopes them by name. */
export const SURFACE_TOOLS = new Set(["lightspeed.submit", "lightspeed.custody", "browser.act", "dsh.session"]);

// ---------------------------------------------------------------------------------------------
// Callers

// Solomon (src/solomon.mjs) decides every caller's scope: a kind or principal no rule names gets
// nothing (default deny), where this used to hand every non-grant caller tools ["*"] at tier 1.
function scopeFor(caller) {
  const s = solomonScope(caller);
  return s.deny ? { tools: [], prefix: "\u0000", tier: -1, deny: s.deny } : s;
}

function allows(scope, tool) {
  return (scope.tools.includes("*") || scope.tools.includes(tool.name)) && tool.tier <= scope.tier;
}

async function identifyCaller(request, env, identify, nowMs) {
  const header = request.headers.get("authorization") ?? "";
  if (header.startsWith(`Bearer ${GRANT_PREFIX}`)) {
    const g = await verifyGrant(env, header.slice(7), nowMs);
    if (!g.ok) return { ok: false, error: g.error };
    // A signature proves who minted the grant, not that it still stands: the journal's revocation
    // set decides, and a journal that cannot answer denies (fail closed, #8302).
    const revoked = await grantRevoked(env, g.grant_id);
    if (revoked) return { ok: false, error: revoked };
    return { ok: true, kind: "grant", principal: g.principal, grant_id: g.grant_id, tools: g.tools, prefix: g.prefix, tier: g.tier };
  }
  const v = await identify(request, env);
  return v.ok ? { ok: true, kind: v.identity === "founder:passkey" ? "founder" : "oidc", principal: v.identity, run_id: v.run_id, run_attempt: v.run_attempt } : { ok: false, error: v.error ?? "unauthorized" };
}

// ---------------------------------------------------------------------------------------------
// JSON-RPC

const rpcOk = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcErr = (id, code, message, data) => ({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });

/** null while the grant stands; otherwise the reason it may not act (revoked, or unknown). */
async function grantRevoked(env, gid) {
  if (!GRANT_ID_RE.test(String(gid ?? ""))) return "GRANT_INVALID: grant id is not a UUID";
  try {
    const r = await journalClient(env)("GET", `/revoked?gid=${gid}`);
    if (r?.revoked === false) return null;
    if (r?.revoked === true) return `GRANT_REVOKED at ${r.at}`;
  } catch {
    // fall through: no answer is not permission
  }
  return "GRANT_REVOCATION_UNKNOWN: the journal did not answer; a grant acts only when it can";
}

function journalClient(env) {
  const stub = env.TOOL_GATEWAY.get(env.TOOL_GATEWAY.idFromName("tool-gateway"));
  return async (method, path, body) => {
    const r = await stub.fetch(new Request(`https://tool-gateway${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return r.json();
  };
}

// Credential-derived execution scope, never supplied by tool arguments or
// request headers. A grant is NOT a physical agent session; a workflow run
// is NOT an individual job. Do not promote either to verified QUAD identity.
export function executionProvenance(caller,admission=null){
 const base={schema:"meridian.execution.provenance.v1",principal:caller.principal,
   authority_kind:caller.kind,agent_session_id:null,agent_session_verified:false};
 if(caller.kind==="grant"&&GRANT_ID_RE.test(caller.grant_id??""))
   return {...base,scope_kind:"GRANT_LIFETIME",scope_id:"grant-"+caller.grant_id,grant_id:caller.grant_id,
     ...(validCredentialAdmission(caller,admission)?{agent_session_id:admission.session_id,
       credential_session_bound:true,session_event_seq:admission.event_seq}:{credential_session_bound:false})};
 if(caller.kind==="oidc"&&/^[1-9][0-9]{0,19}$/.test(String(caller.run_id??""))){
   const attempt=/^[1-9][0-9]{0,9}$/.test(String(caller.run_attempt??""))?String(caller.run_attempt):null;
   return {...base,scope_kind:attempt?"WORKFLOW_RUN_ATTEMPT":"WORKFLOW_RUN",
     scope_id:"gha-"+caller.run_id+(attempt?"-"+attempt:""),run_id:String(caller.run_id),run_attempt:attempt,
     ...(validCredentialAdmission(caller,admission)?{agent_session_id:admission.session_id,
      credential_session_bound:true,session_event_seq:admission.event_seq}:{credential_session_bound:false})};
 }
 return {...base,scope_kind:"PRINCIPAL_ONLY",scope_id:null};
}

export function validCredentialAdmission(caller,a){
 if(a?.ok!==true||a.principal!==caller?.principal||!Number.isSafeInteger(a.event_seq)||a.event_seq<1||a.identity_verified!==false)return false;
 if(caller.kind==="grant")return GRANT_ID_RE.test(caller.grant_id??"")&&a.session_id==="grant-"+caller.grant_id&&a.grant_id===caller.grant_id;
 if(caller.kind==="oidc"){
  const run=String(caller.run_id??""),attempt=/^[1-9][0-9]{0,9}$/.test(String(caller.run_attempt??""))?String(caller.run_attempt):null;
  return /^[1-9][0-9]{0,19}$/.test(run)&&a.kind==="oidc"&&a.run_id===run&&a.run_attempt===attempt&&
   typeof a.session_id==="string"&&a.session_id.startsWith("gha-"+run+"-"+(attempt??"0")+"-")&&/^[a-f0-9]{16}$/.test(a.session_id.split("-").at(-1));
 }
 return false;
}
async function admitGrantSession(caller,env){
 if(!["grant","oidc"].includes(caller.kind)||env.SESSION_BINDING_REQUIRED!=="1")return {ok:true,admission:null};
 if(!env.AGENT_SESSIONS)return {ok:false,error:"SESSION_AUTHORITY_UNAVAILABLE"};
 try{
  let body;
  if(caller.kind==="grant")body={kind:"grant",session_id:"grant-"+caller.grant_id,grant_id:caller.grant_id,principal:caller.principal,tier:caller.tier};
  else{
   const run=String(caller.run_id??""),attempt=/^[1-9][0-9]{0,9}$/.test(String(caller.run_attempt??""))?String(caller.run_attempt):null;
   if(!/^[1-9][0-9]{0,19}$/.test(run))return {ok:false,error:"SIGNED_WORKFLOW_RUN_REQUIRED"};
   const digest=(await sha256Hex(caller.principal)).slice(0,16);
   body={kind:"oidc",session_id:"gha-"+run+"-"+(attempt??"0")+"-"+digest,run_id:run,run_attempt:attempt,principal:caller.principal,tier:1};
  }
  const target=env.AGENT_SESSIONS.get(env.AGENT_SESSIONS.idFromName(body.session_id));
  const res=await target.fetch(new Request("https://agent-session/credential-admit",{method:"POST",
   headers:{"content-type":"application/json"},body:JSON.stringify(body)}));
  const a=await res.json();
  return res.ok&&a.session_id===body.session_id&&validCredentialAdmission(caller,a)?{ok:true,admission:a}:{ok:false,error:a?.error??"SESSION_ADMISSION_REFUSED"};
 }catch{return {ok:false,error:"SESSION_AUTHORITY_UNAVAILABLE"};}
}
async function callTool(params, caller, scope, env, request, nowMs) {
  const name = String(params?.name ?? "");
  const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
  const journal = journalClient(env);
  if (scope.deny) return { error: [-32003, scope.deny] };
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) {
    const gap = await journal("POST", "/gap", { capability: name.slice(0, 64), principal: caller.principal, rationale: "tools/call for an unregistered tool", input_keys: Object.keys(args).slice(0, 20), at: nowMs });
    return { error: [-32044, `tool '${name}' is not registered; recorded as capability gap ${gap.gap?.gap_id ?? "?"}`, { capability_gap: gap.gap }] };
  }
  if (!allows(scope, tool)) return { error: [-32003, `tool '${name}' (tier ${tool.tier}) is outside this caller's grant`] };
  let target;
  try {
    target = tool.target(args);
  } catch (e) {
    return { error: [-32602, e.message] };
  }
  if (target !== "gateway" && target !== "ledger" && target !== "presence" && !scopeCovers(scope.prefix, target)) return { error: [-32003, `resource '${target}' is outside the grant's prefix '${scope.prefix}'`] };
  // Complete mediation: the policy is asked again with the exact tool and resource of this call.
  const solomon = solomonDecide(caller, tool, target);
  if (!solomon.allow) return { error: [-32003, solomon.reason] };

  const binding=await admitGrantSession(caller,env);
  if(!binding.ok)return {error:[-32003,binding.error]};
  const gh = githubClient(env, nowMs);
  if (tool.journal === false) {
    try {
      const { output } = await tool.execute(args, { gh, journal, principal: caller.principal, caller, env });
      return { result: { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output, isError: false } };
    } catch (e) {
      return { error: [e instanceof ToolInputError || e?.inputError ? -32602 : -32010, e.message] };
    }
  }

  const keyGiven = args.idempotency_key ?? request.headers.get("idempotency-key");
  if (tool.tier >= TIER.MUTATE && (typeof keyGiven !== "string" || !KEY_RE.test(keyGiven))) {
    return { error: [-32602, "a mutating tool needs idempotency_key (1-128 of A-Z a-z 0-9 . _ : -), in arguments or the Idempotency-Key header"] };
  }
  const key = typeof keyGiven === "string" && KEY_RE.test(keyGiven) ? keyGiven : `read-${crypto.randomUUID()}`;
  const effective = { ...args };
  delete effective.idempotency_key;
  const argsSha = await sha256Hex(canonicalJson({ tool: name, args: effective }));

  const begin = await journal("POST", "/begin", { principal: caller.principal, grant_id: caller.grant_id ?? null, execution_provenance: executionProvenance(caller,binding.admission), key, tool: name, target, tier: tool.tier, args_sha256: argsSha, at: nowMs });
  if (begin.state === "replay") return { result: toolResult(begin.receipt, true) };
  if (begin.state !== "acquired") return { error: [-32009, begin.error ?? "journal refused the call"] };

  const ctx = { gh, journal, principal: caller.principal, grantId: caller.grant_id ?? null, sessionId:binding.admission?.session_id??null, key, env };
  let done;
  try {
    done = await tool.execute(effective, ctx);
  } catch (e) {
    await journal("POST", "/abort", { principal: caller.principal, key });
    return { error: [e instanceof ToolInputError || e?.inputError ? -32602 : -32010, e.message] };
  }
  let readback;
  try {
    readback = await tool.readback(effective, done.output, ctx, done);
  } catch (e) {
    readback = { verified: false, state: { error: String(e.message).slice(0, 300) }, summary: `readback failed: ${String(e.message).slice(0, 200)}` };
  }
  const outputText = canonicalJson(done.output);
  const commit = await journal("POST", "/commit", {
    principal: caller.principal,
    key,
    output: outputText.length <= MAX_STORED_OUTPUT ? done.output : null,
    output_sha256: await sha256Hex(outputText),
    external_ref: done.ref ?? null,
    readback: { verified: readback.verified === true, observed_state_digest: await sha256Hex(canonicalJson(readback.state ?? null)), summary: String(readback.summary ?? "").slice(0, 300) },
    at: Math.max(nowMs,Date.now()),
  });
  if (!commit.receipt) return { error: [-32603, commit.error ?? "journal could not seal the receipt"] };
  return { result: toolResult({ ...commit.receipt, output: done.output }, false) };
}

function toolResult(receipt, replayed) {
  const verified = receipt.status === "VERIFIED";
  const head = `${verified ? "VERIFIED" : receipt.status}${replayed ? " (replayed, not re-executed)" : ""}: ${receipt.tool} on ${receipt.resource_target}; receipt ${receipt.receipt_id} #${receipt.seq} ${receipt.receipt_hash.slice(0, 16)}; ${receipt.readback?.summary ?? ""}`;
  return {
    content: [{ type: "text", text: head }, { type: "text", text: JSON.stringify(receipt.output ?? null) }],
    structuredContent: { replayed, receipt },
    isError: !verified,
  };
}

async function dispatch(msg, caller, env, request, nowMs) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcErr(msg?.id ?? null, -32600, "invalid JSON-RPC 2.0 request");
  const isNotification = !("id" in msg);
  const id = msg.id ?? null;
  const scope = scopeFor(caller);
  if (scope.deny) return isNotification ? null : rpcErr(id, -32003, scope.deny);
  let out;
  switch (msg.method) {
    case "initialize":
      out = rpcOk(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "estate-tool-gateway", version: String(env.COMMIT_SHA ?? "dev").slice(0, 12) },
        instructions: `You are ${caller.principal}. Every tools/call is journalled and returns a hash-chained receipt; VERIFIED means an independent readback agreed. Mutations need idempotency_key. An unknown tool is recorded as a capability gap.`,
      });
      break;
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      out = rpcOk(id, {});
      break;
    case "tools/list":
      out = rpcOk(id, {
        tools: TOOLS.filter((t) => allows(scope, t)).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.tier === TIER.READ, idempotentHint: true, destructiveHint: false },
        })),
      });
      break;
    case "tools/call": {
      const r = await callTool(msg.params, caller, scope, env, request, nowMs);
      out = r.error ? rpcErr(id, ...r.error) : rpcOk(id, r.result);
      break;
    }
    case "capabilities/request_missing": {
      const p = msg.params ?? {};
      const cap = String(p.capability ?? p.capability_id ?? "");
      if (!TOOL_NAME_RE.test(cap)) {
        out = rpcErr(id, -32602, "capability must be a tool name (^[a-z][a-z0-9_.-]{1,63}$)");
        break;
      }
      if (TOOL_BY_NAME.has(cap)) {
        out = rpcErr(id, -32602, `capability '${cap}' already exists`);
        break;
      }
      const g = await journalClient(env)("POST", "/gap", { capability: cap, principal: caller.principal, rationale: String(p.rationale ?? "").slice(0, 1000), input_schema: p.proposed_input_schema ?? null, at: nowMs });
      out = rpcOk(id, { capability_gap: g.gap });
      break;
    }
    case "receipts/get": {
      const r = await journalClient(env)("GET", `/receipt?id=${encodeURIComponent(String(msg.params?.receipt_id ?? ""))}`);
      out = rpcOk(id, { receipt: receiptVisible(r.receipt, caller) ? r.receipt : null });
      break;
    }
    default:
      out = rpcErr(id, -32601, `unknown method '${msg.method}'`);
  }
  return isNotification ? null : out;
}

// ---------------------------------------------------------------------------------------------
// HTTP

/**
 * Routes: GET /v1/mcp/health (public), POST /v1/mcp (MCP), POST /v1/mcp/grants (mint),
 * GET /v1/mcp/gaps (signed caller). `identify(request, env)` is the worker's fleet identity
 * (OIDC on main or the founder session); `authorizeIngest(request)` checks the ingest credential.
 */
export async function handleToolGateway(request, env, { identify, authorizeIngest, now = () => Date.now() }) {
  const { pathname } = new URL(request.url);
  const nowMs = env.__now ? env.__now() : now();
  if (!env.TOOL_GATEWAY) return json({ ok: false, error: "TOOL_GATEWAY binding not provisioned" }, 503);

  // Web agents bind here through the MCP authorization flow (src/mcp-oauth.mjs, #8302).
  const door = await handleWebAgentDoor(request, env, { json, journal: journalClient(env), identify, mintGrant, origin: ORIGIN, nowMs });
  if (door) return door;

  if (pathname === "/v1/mcp/health" && request.method === "GET") {
    const stats = await journalClient(env)("GET", "/stats");
    return json({
      ok: true,
      schema: GATEWAY_SCHEMA,
      protocol: MCP_PROTOCOL_VERSION,
      commit_sha: env.COMMIT_SHA ?? null,
      endpoint: "/v1/mcp",
      auth: ["github-oidc (audience https://live.meridianlabs.cloud, workflow on main)", "founder passkey session", `scoped grant (${GRANT_PREFIX}...)`],
      tools: TOOLS.map((t) => ({ name: t.name, tier: t.tier })),
      grant_key: (await grantKey(env)) ? "provisioned" : "BLIND",
      revocation: "POST /v1/mcp/grants/revoke",
      introspection: "POST /v1/mcp/grants/introspect",
      web_agents: `${ORIGIN}/.well-known/oauth-protected-resource`,
      github_app: env.FLEET_GH_APP_ID && env.FLEET_GH_APP_PEM ? "provisioned" : "BLIND",
      journal: stats,
      presence: await presenceStats(env),
    });
  }

  if (pathname.startsWith("/v1/mcp/enroll")) return handleEnroll(request, env, identify, pathname, nowMs);

  if (pathname === "/v1/mcp/grants" && request.method === "POST") {
    const founder = await identify(request, env);
    const allowed = (founder.ok && founder.identity === "founder:passkey") || (await authorizeIngest(request)).ok;
    if (!allowed) return json({ ok: false, error: "minting a grant needs the founder session or the estate ingest credential" }, 401);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "body must be JSON" }, 400);
    }
    const tools = Array.isArray(body?.tools) ? body.tools.map(String) : ["*"];
    const unknown = tools.filter((t) => t !== "*" && !TOOL_BY_NAME.has(t) && !SURFACE_TOOLS.has(t));
    if (unknown.length) return json({ ok: false, error: `unknown tools: ${unknown.join(", ")}` }, 422);
    const m = await mintGrant(env, { sub: String(body?.principal ?? ""), tools, prefix: body?.prefix ?? DEFAULT_PREFIX, tier: body?.tier ?? TIER.READ, ttlDays: body?.ttl_days ?? 7 }, nowMs);
    if (!m.ok) return json({ ok: false, error: m.error }, m.status);
    return json({ ok: true, grant: m.grant, claims: m.claims, endpoint: "/v1/mcp" }, 201);
  }

  // Introspection (#8302, #9315): another estate surface (the browser plane) asks whether the
  // grant it was handed still stands, with the grant itself as the bearer. Signature, expiry and the
  // journal's revocation set decide, exactly as for /v1/mcp; only grants are introspected.
  if (pathname === "/v1/mcp/grants/introspect" && request.method === "POST") {
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith(`Bearer ${GRANT_PREFIX}`)) return json({ active: false, error: "only a gateway grant is introspected" }, 401);
    const who = await identifyCaller(request, env, identify, nowMs);
    if (!who.ok) return json({ active: false, error: who.error }, 401);
    // Solomon for the asker (#8925, #8302): with ?tool= and ?target= the surface that was handed the
    // grant gets the SAME default-deny decision /v1/mcp would make, so no surface keeps its own rules.
    const binding=await admitGrantSession(who,env);
    if(!binding.ok)return json({active:false,error:binding.error},403);
    const qs = new URL(request.url).searchParams;
    const tool = qs.get("tool");
    const body = { active: true, principal: who.principal, grant_id: who.grant_id, tools: who.tools, tier: who.tier, prefix: who.prefix, execution_provenance:executionProvenance(who,binding.admission) };
    if (tool) {
      const tier = Number.isInteger(Number(qs.get("tier"))) ? Number(qs.get("tier")) : 1;
      body.solomon = solomonDecide(who, { name: tool, tier }, qs.get("target") ?? "");
    }
    return json(body);
  }

  // Revocation (#8302): the founder session or the ingest credential withdraws one grant by id.
  // Effective on the next request and fenced at the journal's /begin, so a call admitted before
  // the revocation but not yet begun makes no effect.
  if (pathname === "/v1/mcp/grants/revoke" && request.method === "POST") {
    const founder = await identify(request, env);
    const allowed = (founder.ok && founder.identity === "founder:passkey") || (await authorizeIngest(request)).ok;
    if (!allowed) return json({ ok: false, error: "revoking a grant needs the founder session or the estate ingest credential" }, 401);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "body must be JSON" }, 400);
    }
    const gid = String(body?.grant_id ?? "");
    if (!GRANT_ID_RE.test(gid)) return json({ ok: false, error: "grant_id must be the grant's UUID (claims.gid)" }, 422);
    const reason = String(body?.reason ?? "").slice(0, 200);
    const by = founder.ok ? founder.identity : "ingest";
    const r = await journalClient(env)("POST", "/revoke", { gid, reason, by, at: nowMs });
    return json({ ok: true, grant_id: gid, revoked_at: r.at, already: r.already === true }, 200);
  }

  if (pathname === "/v1/mcp/gaps" && request.method === "GET") {
    const who = await identifyCaller(request, env, identify, nowMs);
    if (!who.ok) return json({ ok: false, error: who.error }, 401, { "www-authenticate": wwwAuthenticate(ORIGIN) });
    return json(await journalClient(env)("GET", "/gaps"));
  }

  if (pathname === "/v1/mcp" && request.method === "POST") {
    const caller = await identifyCaller(request, env, identify, nowMs);
    if (!caller.ok) return json(rpcErr(null, -32001, `unauthorized: ${caller.error}`), 401, { ...CORS, "www-authenticate": wwwAuthenticate(ORIGIN) });
    let payload;
    try {
      payload = await request.json();
    } catch {
      return json(rpcErr(null, -32700, "parse error"), 400);
    }
    if (Array.isArray(payload)) {
      if (payload.length === 0 || payload.length > 20) return json(rpcErr(null, -32600, "a batch holds 1 to 20 messages"), 400);
      const outs = [];
      for (const m of payload) {
        const o = await dispatch(m, caller, env, request, nowMs);
        if (o) outs.push(o);
      }
      return outs.length ? json(outs, 200, CORS) : new Response(null, { status: 202, headers: CORS });
    }
    const o = await dispatch(payload, caller, env, request, nowMs);
    return o ? json(o, 200, CORS) : new Response(null, { status: 202, headers: CORS });
  }

  if (pathname === "/v1/mcp" && request.method === "GET") {
    return json({ ok: false, error: "this server answers POST only (no server-initiated stream)" }, 405, { allow: "POST" });
  }
  return json({ ok: false, error: "not found" }, 404);
}

// ---------------------------------------------------------------------------------------------
// The journal: one Durable Object, one writer, so the receipt chain has exactly one head.

// Accounting covers sealed gateway receipts only, not all agent activity.
// Never turn missing provider billing or token measurements into zero.
export function accountSessionReceipt(prior,receipt){
 const p=receipt?.execution_provenance;
 if(p?.credential_session_bound!==true||typeof p.agent_session_id!=="string"||
    !Number.isSafeInteger(receipt.seq)||receipt.seq<1)return prior??null;
 const a=prior??{schema:"meridian.session.gateway-account.v1",session_id:p.agent_session_id,
  first_receipt_seq:receipt.seq,last_receipt_seq:0,sealed_receipts:0,verified_receipts:0,
  reconcile_required_receipts:0,read_receipts:0,mutation_receipts:0,elapsed_ms_sum:0,
  token_count:null,cost_micro:null,scope:"sealed gateway receipts since accounting deployment"};
 if(a.session_id!==p.agent_session_id||receipt.seq<=a.last_receipt_seq)return a;
 const start=Date.parse(receipt.started_at),end=Date.parse(receipt.executed_at);
 return {...a,last_receipt_seq:receipt.seq,last_receipt_hash:receipt.receipt_hash,
  sealed_receipts:a.sealed_receipts+1,verified_receipts:a.verified_receipts+(receipt.status==="VERIFIED"?1:0),
  reconcile_required_receipts:a.reconcile_required_receipts+(receipt.status==="RECONCILE_REQUIRED"?1:0),
  read_receipts:a.read_receipts+(receipt.risk_tier===0?1:0),mutation_receipts:a.mutation_receipts+(receipt.risk_tier>=1?1:0),
  elapsed_ms_sum:Number.isFinite(start)&&Number.isFinite(end)&&end>=start?a.elapsed_ms_sum+end-start:a.elapsed_ms_sum};
}

export class ToolGatewayDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.json() : null;
    const s = this.state.storage;
    const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

    if (url.pathname === "/revoked") {
      const gid = url.searchParams.get("gid") ?? "";
      const rv = await s.get(`rv:${gid}`);
      return reply(rv ? { revoked: true, at: new Date(rv.at).toISOString() } : { revoked: false });
    }

    // The web-task lease fence (idp#8430). A Durable Object serialises these, and no network I/O sits
    // between a read and its write, so a lease is spent exactly once.
    if (url.pathname === "/wtlease/put") {
      await s.put(`wtl:${body.id}`, body.record);
      return reply({ ok: true });
    }
    if (url.pathname === "/wtlease/get") {
      return reply({ record: (await s.get(`wtl:${url.searchParams.get("id") ?? ""}`)) ?? null });
    }
    if (url.pathname === "/wtlease/fence") {
      const k = `wtl:${body.id}`;
      const rec = await s.get(k);
      if (!rec) return reply({ error: "LEASE_NOT_FOUND" });
      if (rec.role !== body.role) return reply({ error: "LEASE_PRINCIPAL_MISMATCH" });
      if (rec.repo !== body.repo) return reply({ error: "LEASE_RESOURCE_MISMATCH" });
      if ((rec.grant_id ?? null) !== (body.grant_id ?? null)) return reply({ error: "LEASE_GRANT_MISMATCH" });
      if(rec.session_id!=null&&rec.session_id!==body.session_id)return reply({error:"LEASE_SESSION_MISMATCH"});
      if (body.grant_id && await s.get(`rv:${body.grant_id}`)) return reply({ error: "LEASE_GRANT_REVOKED" });
      if (rec.status !== "ACTIVE") return reply({ error: `LEASE_${rec.status}` });
      if (rec.expires_at_ms <= body.at) {
        await s.put(k, { ...rec, status: "EXPIRED" });
        return reply({ error: "LEASE_EXPIRED" });
      }
      await s.put(k, { ...rec, status: "CONSUMING" });
      return reply({ record: rec });
    }
    if (url.pathname === "/wtlease/finish") {
      const k = `wtl:${body.id}`;
      const rec = await s.get(k);
      if (!rec) return reply({ error: "LEASE_NOT_FOUND" });
      await s.put(k, { ...rec, status: body.status, submit_ref: body.submit_ref ?? null, commit_sha: body.commit_sha ?? null, error: body.error ?? null });
      return reply({ ok: true });
    }

    if (url.pathname === "/revoke") {
      const k = `rv:${body.gid}`;
      const ex = await s.get(k);
      if (ex) return reply({ ok: true, already: true, at: new Date(ex.at).toISOString() });
      await s.put(k, { gid: body.gid, at: body.at, by: body.by, reason: body.reason });
      await this.bump({ revoked: 1 });
      return reply({ ok: true, at: new Date(body.at).toISOString() });
    }

    if (url.pathname === "/begin") {
      // The fence: one writer, so a revocation stored before this point always wins.
      if (body.grant_id && (await s.get(`rv:${body.grant_id}`))) return reply({ state: "revoked", error: `GRANT_REVOKED: grant ${body.grant_id} was revoked before this call began` });
      const xk = `x:${await sha256Hex(`${body.principal}\u0000${body.key}`)}`;
      const ex = await s.get(xk);
      if (ex) {
        if (ex.args_sha256 !== body.args_sha256) return reply({ state: "conflict", error: `IDEMPOTENCY_CONFLICT: key '${body.key}' was used with different arguments` });
        if (ex.status === "UNCERTAIN") return reply({ state: "uncertain", error: "RECONCILE_REQUIRED: prior mutation may have taken effect; do not resubmit until independently reconciled" });
        if (ex.status === "EXECUTING") {
          const stale = body.at - ex.started_at > INFLIGHT_STALE_MS;
          return reply({ state: "inflight", error: stale ? `RECONCILE_REQUIRED: key '${body.key}' began at ${new Date(ex.started_at).toISOString()} and never committed; independently reconcile the original effect before any further mutation` : `IN_FLIGHT: key '${body.key}' is executing` });
        }
        return reply({ state: "replay", receipt: await s.get(`r:${ex.receipt_id}`) });
      }
      await s.put(xk, { principal: body.principal, key: body.key, tool: body.tool, target: body.target, tier: body.tier, args_sha256: body.args_sha256, execution_provenance: body.execution_provenance ?? null, status: "EXECUTING", started_at: body.at, receipt_id: null });
      return reply({ state: "acquired" });
    }

    if (url.pathname === "/abort") {
      const xk = `x:${await sha256Hex(`${body.principal}\u0000${body.key}`)}`;
      const ex = await s.get(xk);
      if (ex?.status !== "EXECUTING") return reply({ ok: true, already: true });
      // A transport exception does not establish that a remote mutation did not happen.
      if (ex.tier >= TIER.MUTATE) {
        await s.put(xk, { ...ex, status: "UNCERTAIN" });
        await this.bump({ aborted: 1, reconcile_required: 1 });
      } else {
        await s.delete(xk);
        await this.bump({ aborted: 1 });
      }
      return reply({ ok: true });
    }

    if (url.pathname === "/commit") {
      const xk = `x:${await sha256Hex(`${body.principal}\u0000${body.key}`)}`;
      return s.transaction(async txn=>{
      const ex = await txn.get(xk);
      if (!ex || ex.status !== "EXECUTING") return reply({ error: "no executing call for this key" }, 409);
      const head = (await txn.get("head")) ?? { seq: 0, hash: GENESIS_HASH };
      const receipt = {
        schema: GATEWAY_SCHEMA,
        receipt_id: crypto.randomUUID(),
        seq: head.seq + 1,
        principal: ex.principal,
        execution_provenance: ex.execution_provenance ?? null,
        idempotency_key: ex.key,
        tool: ex.tool,
        resource_target: ex.target,
        risk_tier: ex.tier,
        status: body.readback?.verified ? "VERIFIED" : "RECONCILE_REQUIRED",
        args_sha256: ex.args_sha256,
        output_sha256: body.output_sha256,
        external_ref: body.external_ref ?? null,
        readback: body.readback,
        started_at: new Date(ex.started_at).toISOString(),
        executed_at: new Date(body.at).toISOString(),
        prev_receipt_hash: head.hash,
      };
      receipt.receipt_hash = await sha256Hex(canonicalJson(receipt));
      await txn.put(`r:${receipt.receipt_id}`, { ...receipt, output: body.output ?? null });
      await txn.put(xk, { ...ex, status: receipt.status, receipt_id: receipt.receipt_id });
      await txn.put("head", { seq: receipt.seq, hash: receipt.receipt_hash });
      const stats=(await txn.get("stats"))??{};
      stats.receipts=(stats.receipts??0)+1;
      const field=receipt.status==="VERIFIED"?"verified":"reconcile_required";stats[field]=(stats[field]??0)+1;
      await txn.put("stats",stats);
      const p=receipt.execution_provenance;
      if(p?.credential_session_bound===true&&typeof p.agent_session_id==="string"){
        const key="session-account:"+p.agent_session_id;
        const a=accountSessionReceipt(await txn.get(key),receipt);
        if(a)await txn.put(key,a);
      }
      return reply({ receipt });
      });
    }

    if(url.pathname==="/session-account"&&request.method==="GET"){
      const id=url.searchParams.get("id")??"";
      if(!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/.test(id))return reply({error:"invalid session"},422);
      return reply({account:(await s.get("session-account:"+id))??null});
    }

    if (url.pathname === "/receipt") {
      const id = url.searchParams.get("id") ?? "";
      return reply({ receipt: /^[0-9a-f-]{36}$/.test(id) ? ((await s.get(`r:${id}`)) ?? null) : null });
    }

    if (url.pathname === "/gap") {
      const gk = `g:${body.capability}`;
      const ex = await s.get(gk);
      if (ex) {
        const askers = ex.requested_by.includes(body.principal) ? ex.requested_by : [...ex.requested_by, body.principal].slice(-20);
        const next = { ...ex, requests: ex.requests + 1, requested_by: askers, last_at: new Date(body.at).toISOString() };
        await s.put(gk, next);
        return reply({ gap: next });
      }
      const gap = {
        gap_id: crypto.randomUUID(),
        capability: body.capability,
        status: "QUEUED",
        requests: 1,
        requested_by: [body.principal],
        rationale: body.rationale ?? "",
        input_schema: body.input_schema ?? null,
        input_keys: body.input_keys ?? [],
        first_at: new Date(body.at).toISOString(),
        last_at: new Date(body.at).toISOString(),
      };
      await s.put(gk, gap);
      await this.bump({ gaps: 1 });
      return reply({ gap });
    }

    if (url.pathname === "/gaps") {
      const all = await s.list({ prefix: "g:" });
      return reply({ gaps: [...all.values()].sort((a, b) => b.requests - a.requests) });
    }

    if (url.pathname === "/enroll/create") {
      const all = await s.list({ prefix: "e:" });
      const pending = [...all.values()].filter((e) => e.status === "PENDING" && e.expires_at > body.at).length;
      if (pending >= ENROLL_MAX_PENDING) return reply({ error: `ENROLL_FULL: ${pending} requests already wait for the founder` }, 429);
      const rec = { ...body.request, status: "PENDING", created_at: body.at, expires_at: body.at + ENROLL_TTL_MS, decided_by: null, decided_at: null };
      await s.put(`e:${rec.id}`, rec);
      await s.put(`d:${body.device_hash}`, rec.id);
      return reply({ request: rec });
    }

    if (url.pathname === "/enroll/get") {
      const id = url.searchParams.get("id") ?? "";
      const rec = /^[0-9a-f-]{36}$/.test(id) ? await s.get(`e:${id}`) : null;
      return reply({ request: rec ? withExpiry(rec, Number(url.searchParams.get("at"))) : null });
    }

    if (url.pathname === "/enroll/decide") {
      const rec = await s.get(`e:${body.id}`);
      if (!rec) return reply({ error: "no such request" }, 404);
      const cur = withExpiry(rec, body.at);
      if (cur.status !== "PENDING") return reply({ error: `request is ${cur.status}` }, 409);
      const next = { ...rec, status: body.approve ? "APPROVED" : "DENIED", decided_by: body.by, decided_at: body.at };
      await s.put(`e:${rec.id}`, next);
      return reply({ request: next });
    }

    if (url.pathname === "/enroll/consume") {
      const id = await s.get(`d:${body.device_hash}`);
      const rec = id ? await s.get(`e:${id}`) : null;
      if (!rec) return reply({ status: "UNKNOWN" }, 404);
      const cur = withExpiry(rec, body.at);
      if (cur.status !== "APPROVED") return reply({ status: cur.status, request: cur });
      const done = { ...rec, status: "CONSUMED", consumed_at: body.at };
      await s.put(`e:${rec.id}`, done);
      return reply({ status: "APPROVED", request: done });
    }

    if (url.pathname === "/intake/cursor") {
      if (request.method === "POST") {
        await s.put("intake:cursor", body.since);
        return reply({ ok: true });
      }
      return reply({ since: (await s.get("intake:cursor")) ?? null });
    }

    if (url.pathname === "/intake/seen") {
      if (request.method === "POST") {
        await s.put(`seen:${body.id}`, { instruction_id: body.instruction_id, receipt_id: body.receipt_id, at: body.at });
        await this.bump({ instructions_taken: body.instruction_id ? 1 : 0 });
        return reply({ ok: true });
      }
      return reply({ seen: Boolean(await s.get(`seen:${url.searchParams.get("id")}`)) });
    }

    if (url.pathname === "/intake/status") {
      await s.put("intake:status", body);
      return reply({ ok: true });
    }

    if (url.pathname === "/stats") {
      const st = (await s.get("stats")) ?? {};
      const head = (await s.get("head")) ?? { seq: 0, hash: GENESIS_HASH };
      const intake = (await s.get("intake:status")) ?? null;
      return reply({ receipts: st.receipts ?? 0, verified: st.verified ?? 0, reconcile_required: st.reconcile_required ?? 0, aborted: st.aborted ?? 0, revoked: st.revoked ?? 0, oauth_clients: st.oauth_clients ?? 0, oauth_tokens: st.oauth_tokens ?? 0, gaps: st.gaps ?? 0, instructions_taken: st.instructions_taken ?? 0, head_seq: head.seq, head_hash: head.hash, intake_last: intake ? { at: new Date(intake.at).toISOString(), ok: intake.ok, taken: intake.taken ?? 0, error: intake.error ?? null } : null });
    }

    const webAgents = await webAgentJournal(s, url, body, reply, (d) => this.bump(d));
    if (webAgents) return webAgents;

    return reply({ error: "not found" }, 404);
  }

  async bump(delta) {
    const st = (await this.state.storage.get("stats")) ?? {};
    for (const [k, v] of Object.entries(delta)) st[k] = (st[k] ?? 0) + v;
    await this.state.storage.put("stats", st);
  }
}

function withExpiry(rec, at) {
  return rec.status === "PENDING" && Number.isFinite(at) && at > rec.expires_at ? { ...rec, status: "EXPIRED" } : rec;
}

const ENROLL_ID = /^\/v1\/mcp\/enroll\/([0-9a-f-]{36})(\/decision)?$/;

function scopeFromBody(body) {
  const tools = Array.isArray(body?.tools) && body.tools.length ? body.tools.map(String) : ["*"];
  const unknown = tools.filter((t) => t !== "*" && !TOOL_BY_NAME.has(t));
  if (unknown.length) return { error: `unknown tools: ${unknown.join(", ")}` };
  const scope = { sub: String(body?.principal ?? ""), tools, prefix: typeof body?.prefix === "string" ? body.prefix : DEFAULT_PREFIX, tier: body?.tier ?? TIER.READ, ttl_days: Math.min(Math.max(Number(body?.ttl_days) || 30, 1), MAX_GRANT_DAYS) };
  const bad = grantClaimsError({ ...scope, exp: 1e10 }, 1e10 - 86400);
  return bad ? { error: bad } : { scope };
}

function userCode() {
  const alphabet = "BCDFGHJKLMNPQRSTVWXZ23456789";
  // Rejection sampling: 252 is the largest multiple of the alphabet's 28 letters below 256, so a
  // byte at or above it is discarded, never folded onto the first letters (CodeQL: modulo bias).
  const limit = 256 - (256 % alphabet.length);
  let c = "";
  while (c.length < 8) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && c.length < 8) c += alphabet[b % alphabet.length];
    }
  }
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

function enrollPage(rec, signedIn) {
  const pending = rec.status === "PENDING";
  const label = rec.agents.length === 1 ? "Approve" : `Approve all ${rec.agents.length}`;
  const buttons = !pending
    ? `<p class="state">${esc(rec.status)}${rec.decided_by ? ` by ${esc(rec.decided_by)}` : ""}</p>`
    : signedIn
      ? `<button id="yes">${label}</button><button id="no" class="no">Deny</button><p id="out"></p>`
      : `<p><a href="/login">Sign in with Face ID</a>, then reopen this link.</p>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tool access request</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#0b0d10;color:#e8eaed}main{max-width:460px;margin:auto}h1{font-size:20px;margin:0 0 16px}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0 0 20px}dt{color:#9aa0a6}dd{margin:0;word-break:break-word}.code{font:600 22px ui-monospace,monospace;letter-spacing:2px}
button{width:100%;padding:16px;border:0;border-radius:12px;font:600 18px system-ui;margin:6px 0;background:#2e7d32;color:#fff}button.no{background:#3c4043}.state{font-weight:600}</style></head>
<body><main><h1>${rec.agents.length === 1 ? "An agent asks" : `${rec.agents.length} agents ask`} for tool access</h1>
${rec.agents.map((a) => `<dl><dt>Agent</dt><dd><b>${esc(a.sub)}</b></dd><dt>Tools</dt><dd>${esc(a.tools.join(", "))}</dd><dt>Power</dt><dd>${a.tier === 1 ? "read and idempotent changes" : "read only"}</dd><dt>Repos</dt><dd>${esc(a.prefix || "all")}*</dd><dt>Lasts</dt><dd>${esc(a.ttl_days)} days</dd></dl>`).join("")}
<dl><dt>Code</dt><dd class="code">${esc(rec.user_code)}</dd></dl>${buttons}</main>
${pending && signedIn ? `<script>const go=async(a)=>{document.querySelectorAll("button").forEach(b=>b.disabled=true);const r=await fetch(location.pathname+"/decision",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({approve:a})});const j=await r.json();document.getElementById("out").textContent=r.ok?(a?"Approved. The agents collect their grants now.":"Denied."):("Not done: "+(j.error||r.status));};document.getElementById("yes").onclick=()=>go(true);document.getElementById("no").onclick=()=>go(false);</script>` : ""}
</body></html>`;
}

/**
 * Enrollment (device-flow): an agent asks, the founder taps Approve on his phone, the agent
 * collects its grant once. No grant is ever pasted or relayed by a person.
 *   POST /v1/mcp/enroll            {principal, tools, tier, prefix, ttl_days} -> {approve_url, user_code, device_code}
 *   GET  /v1/mcp/enroll/<id>       the founder's approval page (Face ID session to act)
 *   POST /v1/mcp/enroll/<id>/decision {approve}   founder session, same origin only
 *   POST /v1/mcp/enroll/poll       {device_code} -> PENDING | the grant, exactly once | DENIED | EXPIRED
 */
async function handleEnroll(request, env, identify, pathname, nowMs) {
  const journal = journalClient(env);
  if (pathname === "/v1/mcp/enroll" && request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "body must be JSON" }, 400);
    }
    const asked = Array.isArray(body?.agents) ? body.agents : [body];
    if (asked.length === 0 || asked.length > ENROLL_MAX_AGENTS) return json({ ok: false, error: `one request enrolls 1 to ${ENROLL_MAX_AGENTS} agents` }, 422);
    const agents = [];
    for (const a of asked) {
      const { scope, error } = scopeFromBody(a);
      if (error) return json({ ok: false, error: `${String(a?.principal ?? "?")}: ${error}` }, 422);
      if (agents.some((x) => x.sub === scope.sub)) return json({ ok: false, error: `${scope.sub} appears twice` }, 422);
      agents.push(scope);
    }
    const id = crypto.randomUUID();
    const deviceCode = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const rec = { id, agents, user_code: userCode(), note: String(body?.note ?? "").slice(0, 200) };
    const r = await journal("POST", "/enroll/create", { request: rec, device_hash: await sha256Hex(deviceCode), at: nowMs });
    if (!r.request) return json({ ok: false, error: r.error ?? "could not record the request" }, 429);
    return json({ ok: true, request_id: id, user_code: rec.user_code, approve_url: `${ORIGIN}/v1/mcp/enroll/${id}`, device_code: deviceCode, poll_url: `${ORIGIN}/v1/mcp/enroll/poll`, expires_in: ENROLL_TTL_MS / 1000, interval: 5 }, 201);
  }

  if (pathname === "/v1/mcp/enroll/poll" && request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "body must be JSON" }, 400);
    }
    const code = String(body?.device_code ?? "");
    if (code.length < 20) return json({ ok: false, status: "UNKNOWN" }, 404);
    const r = await journal("POST", "/enroll/consume", { device_hash: await sha256Hex(code), at: nowMs });
    if (r.status === "APPROVED") {
      const grants = {};
      for (const q of r.request.agents) {
        const m = await mintGrant(env, { sub: q.sub, tools: q.tools, prefix: q.prefix, tier: q.tier, ttlDays: q.ttl_days }, nowMs);
        if (!m.ok) return json({ ok: false, status: "MINT_FAILED", error: m.error }, m.status);
        grants[q.sub] = { grant: m.grant, claims: m.claims };
      }
      return json({ ok: true, status: "APPROVED", grants, endpoint: `${ORIGIN}/v1/mcp` });
    }
    if (r.status === "PENDING") return json({ ok: true, status: "PENDING", user_code: r.request.user_code }, 202);
    return json({ ok: false, status: r.status ?? "UNKNOWN" }, r.status === "UNKNOWN" ? 404 : 410);
  }

  const m = pathname.match(ENROLL_ID);
  if (!m) return json({ ok: false, error: "not found" }, 404);
  const id = m[1];
  const who = await identify(request, env);
  const founder = who.ok && who.identity === "founder:passkey";

  if (!m[2] && request.method === "GET") {
    const r = await journal("GET", `/enroll/get?id=${id}&at=${nowMs}`);
    if (!r.request) return json({ ok: false, error: "no such request" }, 404);
    return new Response(enrollPage(r.request, founder), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" },
    });
  }

  if (m[2] && request.method === "POST") {
    if (!founder) return json({ ok: false, error: "only the founder's Face ID session can decide" }, 401);
    if (request.headers.get("origin") !== ORIGIN) return json({ ok: false, error: "decisions are taken on the approval page only" }, 403);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "body must be JSON" }, 400);
    }
    const r = await journal("POST", "/enroll/decide", { id, approve: body?.approve === true, by: "founder:passkey", at: nowMs });
    return r.request ? json({ ok: true, status: r.request.status }) : json({ ok: false, error: r.error }, 409);
  }
  return json({ ok: false, error: "method not allowed" }, 405);
}

// ---------------------------------------------------------------------------------------------
// The instruction ledger door (idp#9172 custody, reached from every agent surface).
//
// Two ways in, one ledger (the live-state Durable Object's instruction custody):
//   - the MCP tool instructions.intake, for any agent holding a grant or an OIDC identity;
//   - a GitHub comment, for any surface that can write one (and this is every surface that has
//     GitHub at all): a block
//         FOUNDER-INSTRUCTION
//         surface: <where he said it>
//         said_at: <ISO time>
//         ---
//         <his words, verbatim>
//         END-FOUNDER-INSTRUCTION
//     posted by the repository's owner, a member, a collaborator or a bot. The edge's own clock
//     (every minute) reads new comments, puts each block into the ledger, and answers on the same
//     issue with an INSTRUCTION-RECEIPT comment made through this gateway's own
//     github.issue.comment tool, so the receipt itself is journalled, read back and hash-chained.

export const INTAKE_BLOCK_RE = /^FOUNDER-INSTRUCTION[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*?)\r?\nEND-FOUNDER-INSTRUCTION[ \t]*$/m;
const INTAKE_TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const INTAKE_PRINCIPAL = "edge:instruction-intake";
const INTAKE_REPO = "chidionyema/idp";
const INTAKE_BATCH = 10;
const INTAKE_PAGES = 5;
const INTAKE_CLAIMS = 200;

export function parseInstructionBlock(text) {
  const m = String(text ?? "").match(INTAKE_BLOCK_RE);
  if (!m) return null;
  const head = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (kv) head[kv[1]] = kv[2].trim();
  }
  const verbatim = m[2];
  if (verbatim.trim().length < 4) return null;
  return { surface: (head.surface || "unknown").slice(0, 64), provider: (head.provider || "unknown").slice(0, 64), said_at: head.said_at || null, verbatim };
}

// The surface a gateway caller belongs to: its declared surface and its grant's principal must both name it.
const SURFACE_ALIASES = {
  "surface:telegram": ["telegram", "tg"],
  "surface:antigravity": ["antigravity", "agy"],
  "surface:claude-desktop": ["claude-desktop"],
  "surface:claude-code": ["claude-code"],
  "surface:opencode": ["opencode"],
  "surface:chatgpt": ["chatgpt"],
  "surface:kimi-web": ["kimi"],
  "surface:gemini-web": ["gemini"],
  "surface:live.meridianlabs.cloud": ["founder-surface"],
};
export function surfaceFor(declared, principal) {
  const d = String(declared ?? "").toLowerCase().replace(/^surface:/, "");
  const p = String(principal ?? "").toLowerCase().replace(/^grant:/, "");
  if (!d || !p) return null;
  // Z.ai Web is a separate surface, not the GLM API or a self-named OAuth client.
  // Only a specifically authorised named grant may identify it; generic web-* grants
  // stay unenforced until a trusted adapter binds their actual source.
  if (d === "zai-web") {
    const namedGrant = /^grant:zai-web(?:-[a-z0-9]{1,64})?$/.test(String(principal ?? "").toLowerCase());
    return namedGrant ? CANONICAL_SURFACES.find((s) => s.surface_id === "surface:zai-web") ?? null : null;
  }
  for (const c of CANONICAL_SURFACES) {
    const names = SURFACE_ALIASES[c.surface_id];
    if (!names) continue;
    const named = (x) => names.some((n) => x === n || x.startsWith(`${n}-`) || x.startsWith(`${n}:`) || x.endsWith(`-${n}`));
    if (named(d) && named(p)) return c;
  }
  return null;
}

const PULLS_READ = { issues: "read", contents: "read", metadata: "read", pull_requests: "read" };

/** A claim's path or glob (`**` any depth, `*` within a directory) against a changed file. */
export function pathMatchesClaim(file, globs) {
  const f = String(file ?? "");
  return (globs ?? []).some((g) => {
    const re = new RegExp(`^${String(g).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")}$`);
    return re.test(f);
  });
}

/** Action and progress are what the edge sees on GitHub: a trusted pull request that changes a claimed path, and whether it merged. */
async function observeActions(env, gh) {
  let watch;
  try {
    watch = (await (await ledgerStub(env).fetch(new Request("https://live-state/instructions/action-watch", { method: "GET" }))).json()).watch ?? [];
  } catch {
    return { observed: 0, errors: 1 };
  }
  let observed = 0;
  let errors = 0;
  for (const item of watch) {
    try {
      const prs = new Map();
      for (let page = 1; page <= 5; page++) {
        const tl = await gh.call(INTAKE_REPO, PULLS_READ, "GET", `/repos/${INTAKE_REPO}/issues/${item.issue}/timeline?per_page=100&page=${page}`);
        for (const ev of Array.isArray(tl) ? tl : []) {
          const i = ev?.source?.issue;
          if (ev?.event === "cross-referenced" && i?.pull_request && Number.isInteger(i.number) && i.number !== item.issue && (INTAKE_TRUSTED.has(i.author_association) || i.user?.type === "Bot")) prs.set(i.number, i);
        }
        if (!Array.isArray(tl) || tl.length < 100) break;
      }
      const found = [];
      for (const [n, i] of [...prs].slice(0, 10)) {
        const files = await gh.call(INTAKE_REPO, PULLS_READ, "GET", `/repos/${INTAKE_REPO}/pulls/${n}/files?per_page=100`);
        const matched = (Array.isArray(files) ? files : []).filter((f) => pathMatchesClaim(f.filename, item.paths)).length;
        if (matched > 0 && typeof i.html_url === "string") found.push({ number: n, url: i.html_url, state: i.state === "open" ? "open" : "closed", merged_at: i.pull_request.merged_at ?? null, matched_paths: matched });
      }
      const r = await ledgerPost(env, "/instructions/actions", { issue: item.issue, observed: found });
      if (r.status === 200) observed += found.length;
      else errors += 1;
    } catch {
      errors += 1;
    }
  }
  return { observed, errors };
}

export const CLAIM_RE = /^CLAIM[ \t]+agent=(\S+)[ \t]+paths=(\S+)(?:[ \t]+heartbeat=(\S+))?/m;

/** A claim comment names the agent and the paths it will touch; anything else is not a work packet. */
export function parseClaimComment(text) {
  const m = String(text ?? "").match(CLAIM_RE);
  if (!m) return null;
  const agent = m[1].replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 64);
  const paths = m[2].split(",").map((x) => x.trim()).filter(Boolean).slice(0, 40);
  if (!agent || paths.length === 0) return null;
  return { agent, paths };
}

async function ledgerPost(env, path, body) {
  const r = await ledgerStub(env).fetch(new Request(`https://live-state${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

function ledgerStub(env) {
  if (!env?.LIVE_STATE) throw new Error("LIVE_STATE binding not provisioned: no instruction ledger");
  return env.LIVE_STATE.get(env.LIVE_STATE.idFromName("estate"));
}

async function ledgerIntake(env, { verbatim, surface, provider, said_at, actor, session, source_issue, source_url }) {
  const r = await ledgerStub(env).fetch(new Request("https://live-state/instructions/intake", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ verbatim_text: verbatim, surface, provider: provider || "unknown", issuer: "founder", actor: String(actor).slice(0, 64), session_id: String(session ?? "").slice(0, 96), said_at: said_at ?? null, source_issue: source_issue ?? null, source_url: source_url ?? null, attested_actor: true }),
  }));
  const d = await r.json();
  if (r.status >= 300 || !d.instruction) throw new ToolInputError(`ledger refused the instruction: ${d.error ?? r.status}${d.detail ? ` (${JSON.stringify(d.detail).slice(0, 200)})` : ""}`);
  const i = d.instruction;
  return {
    output: { instruction_id: i.instruction_id ?? i.id, verbatim_sha256: i.verbatim_sha256, status: i.status, scenarios: (i.scenarios ?? []).length, deduplicated: d.deduplicated === true, ledger_url: "https://live.meridianlabs.cloud/instructions" },
  };
}

async function ledgerReadback(env, out) {
  const r = await ledgerStub(env).fetch(new Request("https://live-state/instructions/summary", { method: "GET" }));
  const d = await r.json();
  const found = [...(d.recent_instructions ?? []), ...(d.instructions ?? [])].find((x) => (x.instruction_id ?? x.id) === out.instruction_id);
  const same = Boolean(found) && found.verbatim_sha256 === out.verbatim_sha256;
  return { verified: same, state: { instruction_id: found ? (found.instruction_id ?? found.id) : null, verbatim_sha256: found?.verbatim_sha256 ?? null, status: found?.status ?? null }, summary: `ledger summary read back: ${same ? "instruction present, verbatim hash matches" : "instruction MISSING or hash differs"}` };
}

/** One tick of the GitHub intake: new FOUNDER-INSTRUCTION comments into the ledger, each answered with a receipt. */
export async function runInstructionIntake(env, nowMs = Date.now()) {
  if (!env?.TOOL_GATEWAY || !env?.LIVE_STATE) return { ok: false, skipped: "bindings not provisioned" };
  const journal = journalClient(env);
  const gh = githubClient(env, nowMs);
  const cursor = (await journal("GET", "/intake/cursor")).since ?? new Date(nowMs - 48 * 3600 * 1000).toISOString(); // first tick: the last two days, so nothing said before the deploy is lost
  // Up to INTAKE_PAGES pages of 100 per tick: a busy repository writes hundreds of comments a day
  // (1,000+ in 48 h measured 2026-12-04), and one page of 50 a minute left founder prompts queued
  // behind the backlog for over 20 minutes.
  let comments = [];
  try {
    for (let page = 1; page <= INTAKE_PAGES; page++) {
      const batch = await gh.call(INTAKE_REPO, READ, "GET", `/repos/${INTAKE_REPO}/issues/comments?since=${encodeURIComponent(cursor)}&sort=updated&direction=asc&per_page=100&page=${page}`);
      comments = comments.concat(batch ?? []);
      if (!Array.isArray(batch) || batch.length < 100) break;
    }
  } catch (e) {
    await journal("POST", "/intake/status", { at: nowMs, ok: false, error: String(e.message).slice(0, 300) });
    return { ok: false, error: e.message };
  }
  const results = [];
  let newest = cursor;
  for (const c of comments ?? []) {
    if (c.updated_at && c.updated_at > newest) newest = c.updated_at;
    if (results.length >= INTAKE_BATCH) break;
    const block = parseInstructionBlock(c.body);
    if (!block) continue;
    if (!(INTAKE_TRUSTED.has(c.author_association) || c.user?.type === "Bot")) continue;
    if ((await journal("GET", `/intake/seen?id=${c.id}`)).seen) continue;
    const issue = Number(String(c.issue_url ?? "").split("/").pop());
    let receiptText;
    let entry;
    try {
      entry = (await ledgerIntake(env, { ...block, actor: INTAKE_PRINCIPAL, session: `github-comment-${c.id}`, source_issue: Number.isInteger(issue) && issue > 0 ? issue : null, source_url: c.html_url })).output;
      receiptText = [
        "INSTRUCTION-RECEIPT",
        `instruction: ${entry.instruction_id}`,
        `verbatim_sha256: ${entry.verbatim_sha256}`,
        `status: ${entry.status}${entry.deduplicated ? " (already in the ledger)" : ""}`,
        `scenarios: ${entry.scenarios}`,
        `source: ${c.html_url}`,
        `surface: ${block.surface}`,
        `ledger: ${entry.ledger_url}`,
        "END-INSTRUCTION-RECEIPT",
      ].join("\n");
    } catch (e) {
      receiptText = `INSTRUCTION-REFUSED\nsource: ${c.html_url}\nreason: ${String(e.message).slice(0, 300)}\nEND-INSTRUCTION-REFUSED`;
    }
    const caller = { kind: "edge", principal: INTAKE_PRINCIPAL };
    const scope = { tools: ["github.issue.comment"], prefix: INTAKE_REPO, tier: TIER.MUTATE };
    const posted = Number.isInteger(issue) && issue > 0
      ? await callTool({ name: "github.issue.comment", arguments: { repo: INTAKE_REPO, issue, body: receiptText, idempotency_key: `intake-${c.id}` } }, caller, scope, env, new Request("https://tool-gateway/"), nowMs)
      : { error: [-32602, "comment has no issue"] };
    const receipt = posted.result?.structuredContent?.receipt ?? null;
    // The surface is enforced only while its door has just answered: this instruction went in, and its receipt is on the issue.
    // The falsifier is the hash of the comment as GitHub returned it (the gateway's readback), never of what we meant to post.
    if (entry && receipt?.status === "VERIFIED" && /^[0-9a-f]{64}$/.test(String(receipt.output?.body_sha256 ?? ""))) {
      await ledgerPost(env, "/instructions/coverage", { surface_id: "surface:github", provider: "github", status: "ENFORCED", door: "worker minute clock: FOUNDER-INSTRUCTION comment -> ledger -> INSTRUCTION-RECEIPT", falsifier_receipt_sha256: receipt.output.body_sha256, notes: `receipt ${receipt.receipt_id}` }).catch(() => {});
    }
    await journal("POST", "/intake/seen", { id: c.id, instruction_id: entry?.instruction_id ?? null, receipt_id: receipt?.receipt_id ?? null, at: nowMs });
    results.push({ comment: c.id, instruction_id: entry?.instruction_id ?? null, receipt_status: receipt?.status ?? `ERROR ${posted.error?.[1] ?? ""}`.trim() });
  }
  // Work packets: a trusted agent's CLAIM comment binds to every instruction captured from that issue. Second pass, so a
  // claim written before the instruction in the same tick still binds. Idempotent by claim URL, so overlap is harmless.
  let bound = 0;
  for (const c of comments ?? []) {
    if (bound >= INTAKE_CLAIMS) break;
    if (!(INTAKE_TRUSTED.has(c.author_association) || c.user?.type === "Bot")) continue;
    const claim = parseClaimComment(c.body);
    const issue = Number(String(c.issue_url ?? "").split("/").pop());
    if (!claim || !Number.isInteger(issue) || issue <= 0 || !c.html_url) continue;
    const r = await ledgerPost(env, "/instructions/work-packet", { issue, agent: claim.agent, paths: claim.paths, claim_url: c.html_url }).catch(() => null);
    if (r?.status === 200) bound += r.body.instructions_bound ?? 0;
  }
  await ledgerPost(env, "/instructions/adversarial-backfill", {}).catch(() => {});
  const acted = await observeActions(env, gh);
  await journal("POST", "/intake/cursor", { since: newest });
  await journal("POST", "/intake/status", { at: nowMs, ok: true, taken: results.length, work_packets_bound: bound, actions_observed: acted.observed, action_errors: acted.errors });
  return { ok: true, taken: results, work_packets_bound: bound, actions_observed: acted.observed, action_errors: acted.errors };
}
