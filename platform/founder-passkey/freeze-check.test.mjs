// idp#9221: a control primitive changes only with the founder's Face ID approval of the exact head.
import test from "node:test";
import assert from "node:assert/strict";
import { BatchGrantDO } from "./batch-grant-do.mjs";
import { protectedTouched, sealCovers } from "./freeze-check.mjs";

const HEAD = "c".repeat(40);
const OTHER = "d".repeat(40);

function grantsDO(now) {
  const m = new Map();
  const storage = { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)), transaction: async (fn) => fn(storage) };
  return new BatchGrantDO({ storage }, { __NOW_MS: () => now });
}

async function mint(do_, now, sealed_by = "cred-1") {
  const manifest = {
    version: "idp-founder-approval-v1",
    requestedAt: new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z"),
    baseSha: "a".repeat(40),
    contentSha256: "b".repeat(64),
    change: "workflow controls",
    targets: [{ pr: 9221, head: HEAD }],
  };
  const r = await do_.fetch(new Request("https://g/grant/mint", { method: "POST", body: JSON.stringify({ manifest, enrollment_commit: "a".repeat(40), ttl_seconds: 600, sealed_by }) }));
  return r;
}

test("F1 only control primitives trigger the freeze", () => {
  assert.deepEqual(protectedTouched([".github/workflows/ci.yml", "bin/x", ".github/CODEOWNERS", "docs/a.md"]), [".github/workflows/ci.yml", ".github/CODEOWNERS"]);
});

test("F2 a Face ID grant is found by {pr, head} and covers exactly that head", async () => {
  const now = Date.now();
  const d = grantsDO(now);
  const minted = await mint(d, now);
  assert.equal(minted.status, 201, await minted.clone().text());
  const found = await (await d.fetch(new Request(`https://g/grant/status?pr=9221&head=${HEAD}`))).json();
  assert.equal(found.ok, true);
  assert.equal(sealCovers(found.grant, 9221, HEAD).ok, true);
  assert.equal(sealCovers(found.grant, 9221, OTHER).ok, false, "a moved head is not approved");
  assert.equal(sealCovers(found.grant, 9222, HEAD).ok, false, "another PR is not approved");
  assert.equal((await d.fetch(new Request(`https://g/grant/status?pr=9221&head=${OTHER}`))).status, 404);
});

test("F3 a grant not minted by a Face ID assertion never passes", async () => {
  const now = Date.now();
  const d = grantsDO(now);
  await mint(d, now, null);
  const found = await (await d.fetch(new Request(`https://g/grant/status?pr=9221&head=${HEAD}`))).json();
  assert.equal(sealCovers(found.grant, 9221, HEAD).ok, false);
});

test("F4 a typed seal line is not an approval: the rule reads no commit message", async () => {
  const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("./freeze-check.mjs", import.meta.url), "utf8"));
  const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.equal(/X-Founder-Passkey-Seal/.test(code), false);
  assert.equal(/--format=%B|log -1/.test(code), false);
});

test("F5 main merged into an approved head keeps the approval only while no control primitive changed", async () => {
  const { approvedHeadFor } = await import("./freeze-check.mjs");
  const grant = { grant_id: "bg-1", sealed_by: "cred-1", revoked: false, targets: { 9221: { pr: 9221, head: HEAD, revoked_at: null } } };
  const LATER = "e".repeat(40);
  assert.equal(approvedHeadFor([grant], 9221, HEAD, () => false).ok, true, "the approved head itself");
  assert.equal(approvedHeadFor([grant], 9221, LATER, () => true).ok, true, "main merged in, primitives unchanged");
  assert.equal(approvedHeadFor([grant], 9221, LATER, () => false).ok, false, "a primitive changed after approval");
  assert.equal(approvedHeadFor([{ ...grant, sealed_by: null }], 9221, HEAD, () => true).ok, false, "not minted by Face ID");
  assert.equal(approvedHeadFor([{ ...grant, revoked: true }], 9221, HEAD, () => true).ok, false, "revoked");
  assert.equal(approvedHeadFor([], 9221, HEAD, () => true).ok, false, "no grant");
});

test("F6 the real git question: an ancestor with byte-identical primitives, and one without", async () => {
  const { ancestorWithSamePrimitives } = await import("./freeze-check.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
  const dir = mkdtempSync("/tmp/freeze-");
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(`${dir}/.github/workflows`, { recursive: true });
  writeFileSync(`${dir}/.github/workflows/a.yml`, "a: 1\n");
  git("add", "-A"); git("commit", "-qm", "approved");
  const approved = git("rev-parse", "HEAD");
  writeFileSync(`${dir}/README`, "main moved\n");
  git("add", "-A"); git("commit", "-qm", "main merged in");
  const merged = git("rev-parse", "HEAD");
  writeFileSync(`${dir}/.github/workflows/a.yml`, "a: 2\n");
  git("add", "-A"); git("commit", "-qm", "workflow edited after approval");
  const edited = git("rev-parse", "HEAD");
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.equal(ancestorWithSamePrimitives(approved, merged), true);
    assert.equal(ancestorWithSamePrimitives(approved, edited), false);
    assert.equal(ancestorWithSamePrimitives(edited, approved), false, "not an ancestor");
  } finally { process.chdir(cwd); }
});

test("F6b a refresh that merges main in does not void the approval; an edit after it does", async () => {
  const { ancestorWithSamePrimitives } = await import("./freeze-check.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
  const dir = mkdtempSync("/tmp/freeze-");
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  const put = (f, v) => { mkdirSync(`${dir}/.github/workflows`, { recursive: true }); writeFileSync(`${dir}/${f}`, v); };
  git("init", "-q", "-b", "main");
  put(".github/workflows/base.yml", "x: 1\n");
  git("add", "-A"); git("commit", "-qm", "base");
  git("checkout", "-qb", "pr");
  put(".github/workflows/pr.yml", "pr: 1\n");
  git("add", "-A"); git("commit", "-qm", "the pull request's workflow");
  const approved = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  put(".github/workflows/other.yml", "main: 1\n");
  git("add", "-A"); git("commit", "-qm", "main changes a workflow of its own");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-q", "pr");
  git("merge", "-q", "--no-ff", "-m", "refresh", "main");
  const refreshed = git("rev-parse", "HEAD");
  put(".github/workflows/pr.yml", "pr: 2\n");
  git("add", "-A"); git("commit", "-qm", "the workflow edited after approval");
  const edited = git("rev-parse", "HEAD");
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.equal(ancestorWithSamePrimitives(approved, refreshed), false, "the whole range reads main's workflow as an edit");
    assert.equal(ancestorWithSamePrimitives(approved, refreshed, base), true, "the pull request's own change is unchanged");
    assert.equal(ancestorWithSamePrimitives(approved, edited, base), false, "an edit after the tap is refused");
  } finally { process.chdir(cwd); }
});

test("F7 the founder's tap wakes the freeze re-run for every head it approved", async () => {
  const sent = [];
  const m = new Map();
  const storage = { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)), transaction: async (fn) => fn(storage) };
  const d = new BatchGrantDO({ storage }, { __sealDispatch: async (type, p) => (sent.push([type, p]), { ok: true }) });
  const now = Date.now();
  const r = await mint(d, now);
  assert.equal(r.status, 201);
  assert.deepEqual(sent.map(([t, p]) => [t, p.pr, p.head]), [["founder-sealed", 9221, HEAD]]);
  const listed = await (await d.fetch(new Request("https://g/grant/status?pr=9221"))).json();
  assert.equal(listed.grants.length, 1);
  sent.length = 0;
  const unsealedDO = new BatchGrantDO({ storage: { get: async () => undefined, put: async () => {}, transaction: async (fn) => fn({ get: async () => undefined, put: async () => {} }) } }, { __sealDispatch: async (t, p) => (sent.push([t, p]), { ok: true }) });
  await mint(unsealedDO, now, null);
  assert.deepEqual(sent, [], "a grant not minted by Face ID wakes nothing");
});

test("every guarded path is covered by the Face ID list, so the typed seal line can be retired (idp#8925)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../../bin/verify_three_proofs.py", import.meta.url), "utf8");
  const block = src.match(/GUARDED_PATHS = \(([\s\S]*?)\)/)[1];
  const guarded = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(guarded.length >= 5);
  for (const g of guarded) assert.deepEqual(protectedTouched([g]), [g], `${g} is guarded but no Face ID would be asked`);
});
