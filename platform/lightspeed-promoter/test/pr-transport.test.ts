// idp#8986: LightSpeed lands through the pull request. main's ruleset (required-checks-main)
// requires a pull request and has no bypass actor, so a ref update to main is refused for every
// identity: the promoter merges the PR, still exact-tree (the head carries the certified tree and
// already contains live main, so the squash merge's tree is the certified tree).
import assert from "node:assert/strict";
import test from "node:test";

import { type Candidate, certificateSig } from "../src/core.ts";
import { Engine, type EngineConfig, type State, type Store } from "../src/engine.ts";
import type { Gh } from "../src/github.ts";
import { githubClient } from "../src/github.ts";

const KEY = "vector-key";
const MAIN = "a".repeat(40);
const TREE = "b".repeat(40);
const HEAD = "c".repeat(40);
const OTHER = "d".repeat(40);

class MemStore implements Store {
  rows = new Map<string, { candidate: Candidate; state: State; detail: string }>();
  nonces = new Set<string>();
  main: string | null = null;
  kv = new Map<string, string>();
  getKv(key: string) { return this.kv.get(key) ?? null; }
  setKv(key: string, value: string) { this.kv.set(key, value); }
  getCandidate(id: string) { return this.rows.get(id) ?? null; }
  putCandidate(c: Candidate, state: State, detail: string) { this.rows.set(c.candidate_id, { candidate: c, state, detail }); }
  setState(id: string, state: State, detail: string) { const r = this.rows.get(id); if (r) { r.state = state; r.detail = detail; } }
  nonceBurned(n: string) { return this.nonces.has(n); }
  burnNonce(n: string) { this.nonces.add(n); }
  deliverySeen() { return false; }
  markDelivery() {}
  getMain() { return this.main; }
  setMain(sha: string) { this.main = sha; }
}

async function cand(over: Partial<Candidate> = {}): Promise<Candidate> {
  const c: Candidate = {
    candidate_id: `pr-9196-${HEAD}`, base_main_sha: MAIN, tree_sha: TREE, commit_sha: HEAD,
    producer_id: "claude-forge", verifier_id: "gha-verifier", cert_sig: "", paths: ["docs/x.md"], pr: 9196, ...over,
  };
  c.cert_sig = over.cert_sig ?? (await certificateSig(KEY, c));
  return c;
}

function fakeGh(opts: { tree?: string; contains?: boolean; merge?: { ok: true; sha: string } | { ok: false; status: number; body: string } } = {}) {
  const calls = { merges: [] as [number, string][], advances: [] as string[] };
  let live = MAIN;
  let merged = false;
  const gh: Gh = {
    async getPull() { return { head: HEAD, baseRef: "main", state: merged ? "closed" : "open", merged, mergeSha: merged ? live : null }; },
    async getRef() { return live; },
    async getCommit(sha) {
      return { tree: opts.tree ?? TREE, parents: sha === HEAD ? [OTHER, MAIN] : [MAIN] };
    },
    async advance(_b, sha) { calls.advances.push(sha); return { ok: false, status: 422, body: "ruleset" }; },
    async contains() { return opts.contains ?? true; },
    async mergePull(pr, head) {
      calls.merges.push([pr, head]);
      const result = opts.merge ?? { ok: true as const, sha: "e".repeat(40) };
      if (result.ok) { live = result.sha; merged = true; }
      return result;
    },
  };
  return { gh, calls };
}

const cfg = (mode: string): EngineConfig => ({ mode, targetBranch: "main", verifierKey: KEY, founderPublicKeyPem: "" });

test("P01 production: a certified PR candidate is merged at its exact head, never a ref update", async () => {
  const { gh, calls } = fakeGh();
  const store = new MemStore();
  const eng = new Engine(cfg("production"), store, gh);
  assert.ok(eng.admit(await cand()).ok);
  const r = await eng.promote(`pr-9196-${HEAD}`, "lightspeed-edge");
  assert.ok(r.ok && r.state === "PROMOTED", JSON.stringify(r));
  assert.deepEqual(calls.merges, [[9196, HEAD]]);
  assert.deepEqual(calls.advances, []);
  assert.equal(store.main, "e".repeat(40));
});

test("P02 a head that does not contain live main is refused: its merge tree was never tested", async () => {
  const { gh, calls } = fakeGh({ contains: false });
  const eng = new Engine(cfg("production"), new MemStore(), gh);
  eng.admit(await cand());
  const r = await eng.promote(`pr-9196-${HEAD}`, "lightspeed-edge");
  assert.ok(!r.ok && r.code === "FC_PR_BEHIND_MAIN");
  assert.deepEqual(calls.merges, []);
});

test("P03 a head whose tree is not the certified tree is refused", async () => {
  const { gh, calls } = fakeGh({ tree: OTHER });
  const eng = new Engine(cfg("production"), new MemStore(), gh);
  eng.admit(await cand());
  const r = await eng.promote(`pr-9196-${HEAD}`, "lightspeed-edge");
  assert.ok(!r.ok && r.code === "FC_COMMIT_NOT_THE_CERTIFIED_TREE");
  assert.deepEqual(calls.merges, []);
});

test("P04 a candidate id that does not bind its PR and head is refused", async () => {
  const { gh, calls } = fakeGh();
  const eng = new Engine(cfg("production"), new MemStore(), gh);
  eng.admit(await cand({ candidate_id: "pr-1-x" }));
  const r = await eng.promote("pr-1-x", "lightspeed-edge");
  assert.ok(!r.ok && r.code === "FC_PR_NOT_BOUND");
  assert.deepEqual(calls.merges, []);
});

test("P05 shadow decides and merges nothing", async () => {
  const { gh, calls } = fakeGh();
  const eng = new Engine({ ...cfg("shadow") }, new MemStore(), gh);
  eng.admit(await cand());
  const r = await eng.promote(`pr-9196-${HEAD}`, "lightspeed-edge");
  assert.ok(r.ok && r.state === "SHADOW_WOULD_PROMOTE");
  assert.deepEqual(calls.merges, []);
});

test("P06 a refused merge is named with GitHub's status, and the candidate is not promoted", async () => {
  const { gh } = fakeGh({ merge: { ok: false, status: 409, body: "Head branch was modified" } });
  const store = new MemStore();
  const eng = new Engine(cfg("production"), store, gh);
  eng.admit(await cand());
  const r = await eng.promote(`pr-9196-${HEAD}`, "lightspeed-edge");
  assert.ok(!r.ok && r.code === "FC_GITHUB_MERGE_HTTP_409");
  assert.equal(store.rows.get(`pr-9196-${HEAD}`)?.state, "REFUSED");
});

test("P07 the GitHub client merges with the head sha guard and reads containment from compare", async () => {
  const seen: { url: string; method: string; body: string }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    seen.push({ url, method: init?.method ?? "GET", body: String(init?.body ?? "") });
    if (url.includes("/compare/")) return new Response(JSON.stringify({ status: "ahead", behind_by: 0 }), { status: 200 });
    return new Response(JSON.stringify({ sha: "f".repeat(40), merged: true }), { status: 200 });
  };
  const gh = githubClient({ repo: "chidionyema/idp", token: "t", fetchImpl });
  assert.equal(await gh.contains!(MAIN, HEAD), true);
  const m = await gh.mergePull!(9196, HEAD);
  assert.deepEqual(m, { ok: true, sha: "f".repeat(40) });
  assert.equal(seen[1].method, "PUT");
  assert.match(seen[1].url, /\/pulls\/9196\/merge$/);
  assert.deepEqual(JSON.parse(seen[1].body), { sha: HEAD, merge_method: "squash" });
});

test("P08 HTTP success without an affirmative valid merge receipt is ambiguous", async () => {
  for (const body of [{ merged: false, sha: HEAD }, { merged: true }, { sha: HEAD }, { merged: true, sha: "bad" }]) {
    const gh = githubClient({ repo: "chidionyema/idp", token: "t", fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }) });
    await assert.rejects(gh.mergePull!(9196, HEAD), /affirmative merge receipt/);
  }
});

test("P09 a lost merge response persists uncertainty and prevents a second write", async () => {
  const { gh, calls } = fakeGh();
  gh.mergePull = async (pr, head) => { calls.merges.push([pr, head]); throw new Error("lost response"); };
  const store = new MemStore();
  const c = await cand();
  const eng = new Engine(cfg("production"), store, gh);
  eng.admit(c);
  const first = await eng.promote(c.candidate_id, "lightspeed-edge");
  assert.ok(!first.ok && first.code === "FC_PROMOTION_RECONCILIATION_REQUIRED");
  assert.equal(store.getCandidate(c.candidate_id)?.state, "PROMOTION_UNKNOWN");
  const restarted = new Engine(cfg("production"), store, gh);
  const second = await restarted.promote(c.candidate_id, "lightspeed-edge");
  assert.ok(!second.ok && second.code === "FC_PROMOTION_RECONCILIATION_REQUIRED");
  assert.equal(calls.merges.length, 1);
});

test("P10 a merge with a different resulting tree cannot settle", async () => {
  const { gh } = fakeGh();
  const get = gh.getCommit.bind(gh);
  gh.getCommit = async (sha) => sha === HEAD ? get(sha) : { tree: OTHER, parents: [MAIN] };
  const store = new MemStore();
  const c = await cand();
  const eng = new Engine(cfg("production"), store, gh);
  eng.admit(c);
  const r = await eng.promote(c.candidate_id, "lightspeed-edge");
  assert.ok(!r.ok && r.code === "FC_PROMOTION_RECONCILIATION_REQUIRED");
  assert.equal(store.getCandidate(c.candidate_id)?.state, "PROMOTION_UNKNOWN");
  assert.equal(store.main, null);
});

test("P11 main advancing before the write refuses without mutation", async () => {
  const { gh, calls } = fakeGh();
  let reads = 0;
  gh.getRef = async () => ++reads === 1 ? MAIN : OTHER;
  const c = await cand();
  const eng = new Engine(cfg("production"), new MemStore(), gh);
  eng.admit(c);
  const r = await eng.promote(c.candidate_id, "lightspeed-edge");
  assert.ok(!r.ok && r.code === "FC_STALE_BASE_PROMOTION_BLOCKED");
  assert.equal(calls.merges.length, 0);
});

test("P12 an unresolved write fences distinct candidates even after restart", async () => {
  const { gh, calls } = fakeGh();
  gh.mergePull = async (pr, head) => { calls.merges.push([pr, head]); throw new Error("lost response"); };
  const store = new MemStore();
  const a = await cand();
  const b = await cand({ pr: 9197, candidate_id: `pr-9197-${HEAD}` });
  const eng = new Engine(cfg("production"), store, gh);
  eng.admit(a); eng.admit(b);
  assert.ok(!(await eng.promote(a.candidate_id, "lightspeed-edge")).ok);
  assert.equal(store.getKv("promotion_writer"), a.candidate_id);
  const restarted = new Engine(cfg("production"), store, gh);
  const r = await restarted.promote(b.candidate_id, "lightspeed-edge");
  assert.ok(!r.ok && r.code === "FC_WRITER_RESERVED");
  assert.equal(calls.merges.length, 1);
});

test("P13 lost receipt is reconciled read-only from the exact merged PR and reachable certified tree", async () => {
  const { gh, calls } = fakeGh();
  const merge = gh.mergePull!;
  gh.mergePull = async (pr, head) => { await merge(pr, head); throw new Error("lost response after effect"); };
  const store = new MemStore();
  const c = await cand();
  const eng = new Engine(cfg("production"), store, gh);
  eng.admit(c);
  assert.ok(!(await eng.promote(c.candidate_id, "lightspeed-edge")).ok);
  const restarted = new Engine(cfg("production"), store, gh);
  const r = await restarted.promote(c.candidate_id, "lightspeed-edge");
  assert.ok(r.ok && r.state === "PROMOTED", JSON.stringify(r));
  assert.equal(calls.merges.length, 1);
  assert.equal(store.getKv("promotion_writer"), "");
});

test("P14 a PR retargeted away from the certified branch cannot be merged", async () => {
  const { gh, calls } = fakeGh();
  gh.getPull = async () => ({ head: HEAD, baseRef: "other", state: "open", merged: false, mergeSha: null });
  const c = await cand();
  const eng = new Engine(cfg("production"), new MemStore(), gh);
  eng.admit(c);
  const r = await eng.promote(c.candidate_id, "lightspeed-edge");
  assert.ok(!r.ok && r.code === "FC_PR_IDENTITY_CHANGED");
  assert.equal(calls.merges.length, 0);
});

test("P15 incomplete comparison evidence cannot certify containment", async () => {
  const gh = githubClient({ repo: "chidionyema/idp", token: "t", fetchImpl: async () => new Response(JSON.stringify({status: "ahead"}), {status: 200}) });
  assert.equal(await gh.contains!(MAIN, HEAD), false);
});
