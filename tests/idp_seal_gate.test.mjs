// The control-primitive-freeze seal is the founder's Face ID grant for the exact head (idp#9141).
import test from "node:test";
import assert from "node:assert/strict";
import { grantIdsFrom, grantSeals, judge, prFromQueueRef, run } from "../bin/idp-seal-gate.mjs";
import { buildManifest, grantIdFor, grantIndexLine } from "../bin/idp-founder-seal-link.mjs";

const HEAD = "2".repeat(40);
const OTHER = "3".repeat(40);
const grant = (over = {}, t = {}) => ({
  grant_id: "bg-0123456789abcdef",
  revoked: false,
  targets: { 9217: { pr: 9217, head: HEAD, consumed: false, revoked_at: null, ...t } },
  ...over,
});

test("a typed trailer line is not a seal: no grant, no pass", () => {
  assert.equal(judge({ pr: 9217, head: HEAD, grants: [] }).verdict, "UNSEALED");
  assert.equal(judge({ pr: 9217, head: HEAD, grants: [] }).code, 1);
});

test("the founder's grant for this exact head seals it", () => {
  const out = judge({ pr: 9217, head: HEAD, grants: [grant()] });
  assert.equal(out.verdict, "SEALED");
  assert.equal(out.code, 0);
});

test("a head that moved after the tap is not covered", () => {
  assert.equal(judge({ pr: 9217, head: OTHER, grants: [grant()] }).verdict, "UNSEALED");
});

test("a grant for another PR does not seal this one", () => {
  assert.equal(judge({ pr: 9218, head: HEAD, grants: [grant()] }).verdict, "UNSEALED");
});

test("revoked without use seals nothing; consumed (used as approved) still seals", () => {
  assert.equal(grantSeals(grant({ revoked: true }, { revoked_at: "x" }), 9217, HEAD), false);
  assert.equal(grantSeals(grant({ revoked: true }, { consumed: true, revoked_at: "x" }), 9217, HEAD), true);
});

test("no PR or a malformed head is BLIND, never a pass", () => {
  assert.equal(judge({ pr: null, head: null, grants: [grant()] }).code, 2);
  assert.equal(judge({ pr: 9217, head: "abc", grants: [grant()] }).code, 2);
});

test("the index line the button posts is the one the gate reads, with the worker's grant id", () => {
  const m = buildManifest({ change: "Land #9217", targets: [{ pr: 9217, head: HEAD }], baseSha: "a".repeat(40) });
  const id = grantIdFor(m);
  assert.match(id, /^bg-[0-9a-f]{16}$/);
  assert.deepEqual(grantIdsFrom([{ body: grantIndexLine(m, 9217) }, { body: "noise" }]), [id]);
});

test("merge-queue refs name their PR", () => {
  assert.equal(prFromQueueRef(`gh-readonly-queue/main/pr-9217-${HEAD}`), 9217);
  assert.equal(prFromQueueRef("main"), null);
});

const io = (grants, pulls = []) => ({
  comments: async () => [{ body: "founder-seal grant=bg-0123456789abcdef pr=9217" }, { body: "founder-seal grant=bg-ffffffffffffffff" }],
  grant: async (id) => grants[id] ?? null,
  pull: async () => ({ head: { sha: HEAD } }),
  pullsForCommit: async () => pulls,
});

test("end to end: the gate reads the grant the index names, from the worker", async () => {
  const out = await run({ event: "pull_request", pr: 9217, head: HEAD }, io({ "bg-0123456789abcdef": grant() }));
  assert.equal(out.verdict, "SEALED");
  const none = await run({ event: "pull_request", pr: 9217, head: HEAD }, io({}));
  assert.equal(none.verdict, "UNSEALED");
});

test("on main, the merged PR's sealed head is what counts", async () => {
  const pulls = [{ number: 9217, merged_at: "t", merge_commit_sha: "m".repeat(40), head: { sha: HEAD } }];
  const out = await run({ event: "push", sha: "m".repeat(40) }, io({ "bg-0123456789abcdef": grant() }, pulls));
  assert.equal(out.verdict, "SEALED");
  const direct = await run({ event: "push", sha: "m".repeat(40) }, io({ "bg-0123456789abcdef": grant() }, []));
  assert.equal(direct.code, 2);
});
