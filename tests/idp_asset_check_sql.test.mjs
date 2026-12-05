// D1 migrations are pushable and still judged (idp#9315; class gate-refuses-the-estates-own-file-types).
//
// Before: .githooks/pre-push had no case for .sql, so every D1 migration fell to the unknown
// bucket and was refused "readable as neither shell nor Python" (browser-plane 0002, 2026-12-05).
// Now bin/idp-asset-check, which the hook runs from origin/main's bytes, executes a D1 migration
// against an empty in-memory SQLite database with ATTACH denied; other SQL dialects stay refused.
//
//   node --test tests/idp_asset_check_sql.test.mjs     the falsifiers
//   node tests/idp_asset_check_sql.test.mjs --optimus  optimus.prepush.d1_migration_cases_failing=<n>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const JUDGE = join(ROOT, "bin", "idp-asset-check");
const HOOK = join(ROOT, ".githooks", "pre-push");
const D1_WRANGLER = 'name = "w"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "d"\nmigrations_dir = "migrations"\n';

function judge(dir, rel) {
  const r = spawnSync("python3", ["-I", JUDGE, rel], { cwd: dir, encoding: "utf8" });
  return { rc: r.status, err: r.stderr };
}

function worker(wrangler = D1_WRANGLER) {
  const dir = mkdtempSync(join(tmpdir(), "d1-"));
  mkdirSync(join(dir, "w", "migrations"), { recursive: true });
  writeFileSync(join(dir, "w", "wrangler.toml"), wrangler);
  return dir;
}

function caseRc(sql, { wrangler, rel = "w/migrations/0001.sql" } = {}) {
  const dir = worker(wrangler);
  mkdirSync(join(dir, dirname(rel)), { recursive: true });
  writeFileSync(join(dir, rel), sql);
  return { dir, ...judge(dir, rel) };
}

const CASES = [
  ["valid D1 migration parses (0)", () => caseRc("CREATE TABLE IF NOT EXISTS t (a TEXT PRIMARY KEY, b INTEGER NOT NULL);\n").rc === 0],
  ["syntax error is malformed (1) and named", () => { const r = caseRc("CREATE TABL t (a INT);\n"); return r.rc === 1 && r.err.includes("w/migrations/0001.sql") && r.err.includes("syntax error"); }],
  ["ATTACH is denied (1) and touches no file", () => { const r = caseRc("ATTACH DATABASE 'pwn.db' AS x;\n"); return r.rc === 1 && !existsSync(join(r.dir, "pwn.db")); }],
  ["NUL byte is malformed (1)", () => caseRc("CREATE TABLE t (a INT);\u0000\n").rc === 1],
  ["SQL outside a migrations dir stays unhandled (2)", () => caseRc("SELECT 1;\n", { rel: "w/queries/q.sql" }).rc === 2],
  ["migrations dir without D1 stays unhandled (2)", () => caseRc("CREATE TABLE t (a SERIAL);\n", { wrangler: 'name = "w"\n' }).rc === 2],
  ["every D1 migration on this tree parses", () => {
    const ls = spawnSync("git", ["ls-files", "*/migrations/*.sql"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    const d1 = ls.filter((f) => existsSync(join(ROOT, dirname(dirname(f)), "wrangler.toml")));
    return d1.length >= 5 && d1.every((f) => judge(ROOT, f).rc === 0);
  }],
];

function git(cwd, ...a) {
  const r = spawnSync("git", a, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

// The real pre-push hook, with this judge on origin/main, admits a D1 migration and refuses a broken one.
function hookCase() {
  const t = mkdtempSync(join(tmpdir(), "prepush-d1-"));
  git(t, "init", "-q", "--bare", "-b", "main", join(t, "origin.git"));
  git(t, "clone", "-q", join(t, "origin.git"), join(t, "work"));
  const w = join(t, "work");
  git(w, "config", "user.email", "t@example.com");
  git(w, "config", "user.name", "t");
  mkdirSync(join(t, "hooks"));
  copyFileSync(HOOK, join(t, "hooks", "pre-push"));
  chmodSync(join(t, "hooks", "pre-push"), 0o755);
  git(w, "config", "core.hooksPath", join(t, "hooks"));
  mkdirSync(join(w, "bin"));
  writeFileSync(join(w, "bin", "idp-ci"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(w, "bin", "idp-ci"), 0o755);
  copyFileSync(JUDGE, join(w, "bin", "idp-asset-check"));
  writeFileSync(join(w, "a.txt"), "a\n");
  git(w, "add", "a.txt", "bin/idp-ci", "bin/idp-asset-check");
  git(w, "commit", "-q", "-m", "base");
  git(w, "push", "-q", "origin", "HEAD:main");
  git(w, "fetch", "-q", "origin");
  mkdirSync(join(w, "w", "migrations"), { recursive: true });
  writeFileSync(join(w, "w", "wrangler.toml"), D1_WRANGLER);
  writeFileSync(join(w, "w", "migrations", "0001.sql"), "CREATE TABLE t (a TEXT PRIMARY KEY);\n");
  git(w, "add", "w");
  git(w, "commit", "-q", "-m", "good migration");
  const env = { ...process.env, IDP_SKIP_CI: "1" };
  const good = spawnSync("git", ["push", "-q", "origin", "HEAD:refs/heads/submit/good"], { cwd: w, encoding: "utf8", env });
  writeFileSync(join(w, "w", "migrations", "0002.sql"), "CREATE TABL broken (a INT);\n");
  git(w, "add", "w");
  git(w, "commit", "-q", "-m", "broken migration");
  const bad = spawnSync("git", ["push", "-q", "origin", "HEAD:refs/heads/submit/bad"], { cwd: w, encoding: "utf8", env });
  return { good, bad };
}

if (process.argv.includes("--optimus")) {
  let failing = 0;
  for (const [, fn] of CASES) { try { if (!fn()) failing += 1; } catch { failing += 1; } }
  try {
    const { good, bad } = hookCase();
    if (good.status !== 0) failing += 1;
    if (bad.status === 0) failing += 1;
  } catch { failing += 2; }
  console.log(`optimus.prepush.d1_migration_cases_failing=${failing}`);
} else {
  const { test } = await import("node:test");
  for (const [name, fn] of CASES) test(name, () => assert.equal(fn(), true));
  test("the real pre-push hook admits a D1 migration and refuses a broken one", () => {
    const { good, bad } = hookCase();
    assert.equal(good.status, 0, good.stderr);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /0002\.sql/);
  });
}
