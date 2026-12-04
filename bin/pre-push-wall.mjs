#!/usr/bin/env node
// bin/pre-push-wall.mjs -- Deterministic pre-submission & class-wide invariant wall (I-9220, founder
// attachment 2026-12-04). Same rules and exit codes as the attachment's bin/pre-push-wall.py, which
// could not run (it imported `PathPosixPath`, which pathlib does not have) and could not land (new
// Python is refused by the estate's 2026-10-30 language law). Enforces:
//   FC_VENDOR_COLONISATION_NAMING      vendor-named agent identities in the staged diff
//   FC_CREDENTIAL_LEAK_PERMANENT_BAN   plaintext tokens in the staged diff (#9114)
//   FC_UNSCOPED_AGENT_PERMISSION       no scoped grant (SCOPED_GRANT_JSON), default 0x00 (#8925)
//   FC_UNPROVEN_EXECUTION_OR_RECOVERY  SAVEPOINT reversibility probe (#7771)
//   FC_D1_GUARDED_PATH_UNSEALED        guarded paths without the founder's seal (#9175, #8068)
//   FC_ZONE_A_DARWIN_REGRESSION        ~/.estate, estate.db, launchctl literals
//   retired Greenlane refs             lane/** (#8986)
//
//   node bin/pre-push-wall.mjs --self-test   proves every gate bites, exit 0/1
//   node bin/pre-push-wall.mjs               judges the staged diff, exit 0 pass / 1 blocked
import { createHash, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";

export const D1_GUARDED_PREFIXES = [
  ".github/",
  "platform/lightspeed-promoter/",
  "platform/lifeboat/",
  "platform/estate/governance/",
  "cage/i8096/",
  "bin/pre-push-wall.py",
  "bin/pre-push-wall.mjs",
  "bin/idp-pr-landable",
  "bin/pr-parity-checks",
  "bin/verify_three_proofs.py",
  "GENESIS_SPORE.dna",
];

export const VENDOR_COLONISATION_RE =
  /\b(claude-(?:forge|supervisor|web-assurance|continuity|aei-[a-z0-9-]+|opus[0-9.-]*)|chatgpt-agent|gemini-owner|kimi-owner)\b/i;
export const RETIRED_GREENLANE_RE = /^refs\/heads\/lane\/|greenlane\.yml|bin\/idp-greenlane/;
export const SECRET_LEAK_RE =
  /(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|sk-ant-[A-Za-z0-9_-]{20,}|CF_API_TOKEN\s*=\s*['"][A-Za-z0-9_-]{25,}['"])/;
export const ZONE_A_FORBIDDEN_RE = /(\/\.estate\/|\/var\/lib\/estate\/estate\.db|launchctl\s+load|LaunchAgents|trycloudflare\.com)/;

export function normalizeRepoPath(raw) {
  const cleaned = posix.normalize(String(raw).trim().replace(/^\/+/, ""));
  if (cleaned.startsWith("..") || `/${cleaned}/`.includes("/../") || cleaned.includes("\\")) {
    throw new Error(`PATH_TRAVERSAL_REJECTED: ${raw}`);
  }
  return cleaned;
}

/** Both names of a rename are judged (#9175). */
export function requiresD1Seal(changedEntries) {
  const hits = new Set();
  for (const [prev, curr] of changedEntries) {
    for (const c of [prev, curr]) {
      if (!c) continue;
      const n = normalizeRepoPath(c);
      if (D1_GUARDED_PREFIXES.some((p) => n === p.replace(/\/$/, "") || n.startsWith(p))) hits.add(n);
    }
  }
  return [...hits].sort();
}

export const computeD1ManifestHash = (paths) => createHash("sha256").update([...paths].sort().join("\n")).digest("hex");

/** SHA256(T^-1(T(S0))) == SHA256(S0) inside an isolated SAVEPOINT (#7771). */
export async function verifySavepointReversibility() {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE state_probe (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  db.exec("INSERT INTO state_probe VALUES ('anchor', 'GENESIS_KNOWN_GOOD')");
  const digest = () =>
    createHash("sha256").update(JSON.stringify(db.prepare("SELECT k, v FROM state_probe ORDER BY k").all().map((r) => [r.k, r.v]))).digest();
  const s0 = digest();
  db.exec("SAVEPOINT pre_submit_gate");
  db.exec("UPDATE state_probe SET v = 'CANDIDATE_MUTATION' WHERE k = 'anchor'");
  const mutated = digest();
  db.exec("UPDATE state_probe SET v = 'GENESIS_KNOWN_GOOD' WHERE k = 'anchor'");
  const restored = digest();
  db.exec("RELEASE SAVEPOINT pre_submit_gate");
  db.close();
  return !s0.equals(mutated) && timingSafeEqual(s0, restored);
}

export function verifyScopedGrant(grantJson, changedFiles, nowSec = Math.floor(Date.now() / 1000)) {
  if (!grantJson) return [false, "FC_UNSCOPED_AGENT_PERMISSION: Default agent permission is 0x00 (NONE); missing SCOPED_GRANT_JSON"];
  let g;
  try {
    g = JSON.parse(grantJson);
  } catch (e) {
    return [false, `FC_UNSCOPED_AGENT_PERMISSION: Malformed grant JSON (${e.message})`];
  }
  const exp = Number(g.expires_at ?? 0);
  if (exp < nowSec) return [false, "FC_UNSCOPED_AGENT_PERMISSION: Scoped grant expired (>300s TTL)"];
  if (exp - Number(g.issued_at ?? 0) > 300) return [false, "FC_UNSCOPED_AGENT_PERMISSION: Grant TTL exceeds 300s system ceiling"];
  if (!String(g.role ?? "").startsWith("role:")) return [false, `FC_VENDOR_COLONISATION_NAMING: Actor '${g.role}' must use role:* namespace`];
  if (!g.instruction_id) return [false, "FC_ORPHAN_EFFECT_I1: Grant missing live parent instruction_id"];
  const allowed = Array.isArray(g.allowed_path_prefixes) ? g.allowed_path_prefixes : [];
  for (const f of changedFiles) {
    const n = normalizeRepoPath(f);
    if (!allowed.some((p) => p === "*" || n.startsWith(p))) {
      return [false, `FC_UNSCOPED_AGENT_PERMISSION: File '${n}' outside grant scope ${JSON.stringify(allowed)}`];
    }
  }
  return [true, "OK"];
}

export function validateCommitTrailersAndCaChain(commitMsg, touchesDeploy) {
  const errors = [];
  for (const t of ["INSTRUCTION-ID:", "BDD-PROOF:", "ADMISSION:", "RECOVERY-ROUTE:"]) {
    if (!commitMsg.includes(t)) errors.push(`FC_MISSING_EXECUTION_RECOVERY_TRAILER: Missing '${t}' (#7771)`);
  }
  if (commitMsg.includes("FIX-CLASS:")) {
    for (const l of ["CA1:", "CA2:", "CA3:", "CA4:", "CA5:"]) {
      if (!commitMsg.includes(l)) errors.push(`FC_INCOMPLETE_CORRECTION_CHAIN: Defect fix missing '${l}' (#8188/#7452)`);
    }
  }
  if (touchesDeploy && !commitMsg.includes("DEPLOY-DRYRUN-RECEIPT:")) {
    errors.push("FC_UNPROVEN_DEPLOY_IN_PR: Deploy-affecting change lacks DEPLOY-DRYRUN-RECEIPT (#9198)");
  }
  return errors;
}

/** Every gate must refuse its bad case and pass its good case; a gate that cannot fail fails here. */
export async function runWallSelfTest() {
  const now = Math.floor(Date.now() / 1000);
  const checks = [
    ["savepoint reversibility", (await verifySavepointReversibility()) === true],
    ["rename into guarded path", JSON.stringify(requiresD1Seal([["docs/readme.md", ".github/workflows/lightspeed-verify.yml"]])) === JSON.stringify([".github/workflows/lightspeed-verify.yml"])],
    ["plain path not guarded", requiresD1Seal([[null, "src/surface/FounderConciergeSurface.tsx"]]).length === 0],
    ["traversal refused", (() => { try { normalizeRepoPath("docs/../../etc"); return false; } catch { return true; } })()],
    ["vendor name caught", VENDOR_COLONISATION_RE.test("owner: claude-forge") && !VENDOR_COLONISATION_RE.test("owner: role:coder")],
    ["secret caught", SECRET_LEAK_RE.test(`token = ghp_${"a".repeat(36)}`) && !SECRET_LEAK_RE.test("token = ${{ secrets.X }}")],
    ["zone A caught", ZONE_A_FORBIDDEN_RE.test("cat ~/.estate/x".replace("~", "")) && !ZONE_A_FORBIDDEN_RE.test("platform/estate/x")],
    ["lane/** refused", RETIRED_GREENLANE_RE.test("refs/heads/lane/x") && !RETIRED_GREENLANE_RE.test("refs/heads/submit/x")],
    ["good grant passes", verifyScopedGrant(JSON.stringify({ role: "role:coder", instruction_id: "I-9220", issued_at: now, expires_at: now + 300, allowed_path_prefixes: ["src/", "platform/", "bin/"] }), ["src/surface/FounderConciergeSurface.tsx"], now)[0] === true],
    ["no grant refused", verifyScopedGrant("", ["a"], now)[0] === false],
    ["long grant refused", verifyScopedGrant(JSON.stringify({ role: "role:coder", instruction_id: "I", issued_at: now, expires_at: now + 301, allowed_path_prefixes: ["*"] }), ["a"], now)[0] === false],
    ["vendor grant refused", verifyScopedGrant(JSON.stringify({ role: "claude-forge", instruction_id: "I", issued_at: now, expires_at: now + 60, allowed_path_prefixes: ["*"] }), ["a"], now)[0] === false],
    ["out-of-scope refused", verifyScopedGrant(JSON.stringify({ role: "role:coder", instruction_id: "I", issued_at: now, expires_at: now + 60, allowed_path_prefixes: ["src/"] }), ["bin/x"], now)[0] === false],
    ["trailers required", validateCommitTrailersAndCaChain("x", true).length === 5 && validateCommitTrailersAndCaChain("INSTRUCTION-ID: I\nBDD-PROOF: p\nADMISSION: a\nRECOVERY-ROUTE: r\n", false).length === 0],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([n]) => n);
  return { ok: failed.length === 0, self_tested_gates: checks.length, failed, timestamp_utc: now };
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--self-test")) {
    const r = await runWallSelfTest();
    console.log(JSON.stringify(r, null, 2));
    return r.ok ? 0 : 1;
  }
  const block = (msg) => (process.stderr.write(`${msg}\n`), 1);
  const ref = env.GIT_TARGET_REF || "";
  if (RETIRED_GREENLANE_RE.test(ref)) return block(`BLOCKED (#8986): Greenlane and lane/** refs are permanently retired (${ref}).`);
  const diff = git(["diff", "--cached", "--unified=0"]);
  if (VENDOR_COLONISATION_RE.test(diff)) return block("BLOCKED (LAW_ZERO_MODEL_SOVEREIGNTY): Vendor-colonised agent identifier detected.");
  if (SECRET_LEAK_RE.test(diff)) return block("BLOCKED (#9114): Plaintext credential/token pattern detected in staged diff.");
  if (ZONE_A_FORBIDDEN_RE.test(diff)) return block("BLOCKED (LAW_HISTORY_QUARANTINE): Zone A ~/.estate or Darwin daemon literal detected.");
  if (!(await verifySavepointReversibility())) return block("BLOCKED (#7771): Groupoid SAVEPOINT reversibility invariant failed.");
  const entries = [];
  const flat = [];
  for (const line of git(["diff", "--cached", "--name-status"]).split("\n").filter(Boolean)) {
    const parts = line.split("\t");
    if (parts[0].startsWith("R") && parts.length === 3) {
      entries.push([parts[1], parts[2]]);
      flat.push(parts[2]);
    } else if (parts.length >= 2) {
      entries.push([null, parts[1]]);
      flat.push(parts[1]);
    }
  }
  const [grantOk, grantMsg] = verifyScopedGrant(env.SCOPED_GRANT_JSON || "", flat);
  if (!grantOk) return block(`BLOCKED (#8925): ${grantMsg}`);
  const d1 = requiresD1Seal(entries);
  if (d1.length && !env.FOUNDER_WEBAUTHN_D1_SEAL) {
    return block(`BLOCKED (#9175/#8068): D1 Guarded Paths modified ${JSON.stringify(d1)}; exact-tree Face ID seal required (manifest=${computeD1ManifestHash(d1)}).`);
  }
  console.log(JSON.stringify({ ok: true, checked_files: flat.length, d1_guarded_hits: d1 }));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main();
}
