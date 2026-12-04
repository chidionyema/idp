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
