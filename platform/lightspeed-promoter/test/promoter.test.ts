// Falsifiers for the promoter (idp#8986). Each test has a known-bad input the gate must refuse and
// a known-good it must accept. The test holds the founder key; the Worker only ever holds the
// public half.
import assert from "node:assert/strict";
import test from "node:test";

import {
  type Candidate,
  PINNED_TOOLCHAIN_SHA256,
  canonicalJson,
  certificateSig,
  isGuardedPath,
  normalizePath,
  parseExtraGuarded,
  changedPaths,
  sealPayload,
} from "../src/core.ts";
import { Engine, type EngineConfig, type State, type Store } from "../src/engine.ts";
import type { Gh } from "../src/github.ts";
import { githubClient } from "../src/github.ts";
import { webhookSignatureOk } from "../src/index.ts";

const KEY = "vector-key";
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);

class MemStore implements Store {
  rows = new Map<string, { candidate: Candidate; state: State; detail: string }>();
  nonces = new Set<string>();
  deliveries = new Set<string>();
  main: string | null = null;
  getCandidate(id: string) { return this.rows.get(id) ?? null; }
  putCandidate(c: Candidate, state: State, detail: string) { this.rows.set(c.candidate_id, { candidate: c, state, detail }); }
  setState(id: string, state: State, detail: string) { const r = this.rows.get(id); if (r) { r.state = state; r.detail = detail; } }
  nonceBurned(n: string) { return this.nonces.has(n); }
  burnNonce(n: string) { this.nonces.add(n); }
  deliverySeen(id: string) { return this.deliveries.has(id); }
  markDelivery(id: string) { this.deliveries.add(id); }
  getMain() { return this.main; }
  setMain(sha: string) { this.main = sha; }
}

async function founder() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pem = `-----BEGIN PUBLIC KEY-----\n${btoa(String.fromCharCode(...spki))}\n-----END PUBLIC KEY-----\n`;
  const sign = async (id: string, tree: string, nonce: string) => {
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(sealPayload(id, tree, nonce))));
    return { nonce, sig: btoa(String.fromCharCode(...sig)) };
  };
  return { pem, sign };
}

async function cand(over: Partial<Candidate> = {}): Promise<Candidate> {
  const c: Candidate = {
    candidate_id: "c-1", base_main_sha: A, tree_sha: B, commit_sha: C,
    producer_id: "writer-1", verifier_id: "verifier-1", cert_sig: "", paths: ["docs/x.md"], ...over,
  };
  c.cert_sig = over.cert_sig ?? (await certificateSig(KEY, c));
  return c;
}

/** A GitHub fake: head is the branch tip, commits map sha -> {tree, parents}; advance is a
 *  fast-forward CAS that answers 422 when the commit's parent is not the current tip. */
function fakeGh(head: string, commits: Record<string, { tree: string; parents: string[] }>) {
  const state = { head, advances: [] as string[] };
  const gh: Gh = {
    async getRef() { return state.head; },
    async getCommit(sha) { const c = commits[sha]; if (!c) throw new Error("no commit"); return c; },
    async advance(_b, sha) {
      state.advances.push(sha);
      if (commits[sha]?.parents[0] !== state.head) return { ok: false, status: 422, body: "not a fast forward" };
      state.head = sha;
      return { ok: true };
    },
  };
  return { gh, state };
}

async function engine(mode: string, gh: Gh | null, store = new MemStore(), pem = "") {
  const cfg: EngineConfig = { mode, targetBranch: "canary/lightspeed", verifierKey: KEY, founderPublicKeyPem: pem };
  return { eng: new Engine(cfg, store, gh), store };
}

test("F01 cross-language: the certificate matches Python sign_hmac byte for byte", async () => {
  const c = await cand({ candidate_id: "c-1", base_main_sha: A, tree_sha: B, verifier_id: "verifier-1" });
  assert.equal(PINNED_TOOLCHAIN_SHA256.length, 71);
  const sig = await certificateSig("vector-key", c);
  // produced by greenlane/lightspeed.py sign_hmac(b"vector-key", {...}) on 2026-12-01
  assert.equal(sig, "2ec322b12dc865a996c4bd943b293b81536f958995b64185406f2ad27076e6ec");
});

test("F01b canonicalJson sorts keys and refuses non-ASCII (Python would escape it)", () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, "x"] }), '{"a":[true,null,"x"],"b":1}');
  assert.throws(() => canonicalJson({ a: "é" }));
});

test("F02 guarded paths are the Python plane's set", () => {
  for (const p of ["bin/x", ".github/workflows/a.yml", "policy/p.json", "platform/lifeboat/s.js", "rulesets/r.json", "AGENTS.md"]) assert.ok(isGuardedPath(p), p);
  for (const p of ["docs/a.md", "tests/t.py", "platform/concierge/x.ts"]) assert.ok(!isGuardedPath(p), p);
});

test("F03 shadow: a good candidate would promote and nothing is written to GitHub", async () => {
  const { gh, state } = fakeGh(A, { [C]: { tree: B, parents: [A] } });
  const { eng } = await engine("shadow", gh);
  assert.equal(eng.admit(await cand()).ok, true);
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(r.ok && r.state === "SHADOW_WOULD_PROMOTE");
  assert.deepEqual(state.advances, []);
});

test("F04 stale base refused, never written", async () => {
  const { gh, state } = fakeGh(D, { [C]: { tree: B, parents: [A] } });
  const { eng } = await engine("canary", gh);
  eng.admit(await cand());
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(!r.ok && r.code === "FC_STALE_BASE_PROMOTION_BLOCKED");
  assert.deepEqual(state.advances, []);
});

test("F05 forged certificate refused", async () => {
  const { gh, state } = fakeGh(A, { [C]: { tree: B, parents: [A] } });
  const { eng } = await engine("canary", gh);
  eng.admit(await cand({ cert_sig: "0".repeat(64) }));
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(!r.ok && r.code === "FC_INVALID_EXACT_TREE_CERT");
  assert.deepEqual(state.advances, []);
});

test("F06 role separation: the verifier cannot promote its own certificate", async () => {
  const { gh } = fakeGh(A, { [C]: { tree: B, parents: [A] } });
  const { eng } = await engine("canary", gh);
  eng.admit(await cand());
  const r = await eng.promote("c-1", "verifier-1");
  assert.ok(!r.ok && r.code === "FC_ROLE_SEPARATION_VIOLATION");
});

test("F07 the commit published must carry the certified tree", async () => {
  const { gh, state } = fakeGh(A, { [C]: { tree: D, parents: [A] } });
  const { eng } = await engine("canary", gh);
  eng.admit(await cand());
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(!r.ok && r.code === "FC_COMMIT_NOT_THE_CERTIFIED_TREE");
  assert.deepEqual(state.advances, []);
});

test("F08 canary: fresh base advances once; the same id is idempotent", async () => {
  const { gh, state } = fakeGh(A, { [C]: { tree: B, parents: [A] } });
  const { eng } = await engine("canary", gh);
  eng.admit(await cand());
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(r.ok && r.state === "PROMOTED");
  const again = await eng.promote("c-1", "promoter-1");
  assert.ok(again.ok && again.state === "PROMOTED");
  assert.deepEqual(state.advances, [C]);
});

test("F09 GitHub 422 on the ref update is recorded as a CAS rejection", async () => {
  // head moves between our read and our write: the read says A, the write meets D
  const commits = { [C]: { tree: B, parents: [A] } };
  const { gh } = fakeGh(A, commits);
  const racing: Gh = { ...gh, async advance(b, s) { (await gh.advance(b, D)); return gh.advance(b, s); } };
  commits[D] = { tree: D, parents: [A] };
  const { eng } = await engine("canary", racing);
  eng.admit(await cand());
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(!r.ok && r.code === "FC_CAS_REJECTED_422");
});

test("F10 guarded path: no seal refused; valid seal lands once; replay and wrong tree refused", async () => {
  const f = await founder();
  const guarded = { paths: ["bin/x"] };
  const commits = { [C]: { tree: B, parents: [A] } };

  let { gh } = fakeGh(A, commits);
  let { eng } = await engine("canary", gh, new MemStore(), f.pem);
  eng.admit(await cand(guarded));
  let r = await eng.promote("c-1", "promoter-1");
  assert.ok(!r.ok && r.code === "FC_GUARDED_PATH_REQUIRES_FOUNDER_SEAL");

  const wrongTree = await f.sign("c-1", D, "n-wrong");
  r = await eng.promote("c-1", "promoter-1", wrongTree);
  assert.ok(!r.ok && r.code === "FC_INVALID_FOUNDER_SEAL_SIG");

  const seal = await f.sign("c-1", B, "n-1");
  r = await eng.promote("c-1", "promoter-1", seal);
  assert.ok(r.ok && r.state === "PROMOTED" && r.guarded);

  // a second candidate with the same, already burned nonce
  ({ gh } = fakeGh(A, { [C]: { tree: B, parents: [A] } }));
  const store2 = new MemStore();
  store2.nonces.add("n-1");
  ({ eng } = await engine("canary", gh, store2, f.pem));
  eng.admit(await cand(guarded));
  r = await eng.promote("c-1", "promoter-1", seal);
  assert.ok(!r.ok && r.code === "FC_SEAL_REPLAY_REJECTED");
});

test("F11 shadow never spends a seal", async () => {
  const f = await founder();
  const { gh } = fakeGh(A, { [C]: { tree: B, parents: [A] } });
  const { eng, store } = await engine("shadow", gh, new MemStore(), f.pem);
  eng.admit(await cand({ paths: ["bin/x"] }));
  const r = await eng.promote("c-1", "promoter-1", await f.sign("c-1", B, "n-9"));
  assert.ok(r.ok && r.state === "SHADOW_WOULD_PROMOTE");
  assert.equal(store.nonces.size, 0);
});

test("F12 the mutable runtime path is refused unless recovery work", async () => {
  const { gh } = fakeGh(A, { [C]: { tree: B, parents: [A] } });
  const { eng } = await engine("canary", gh);
  eng.admit(await cand({ paths: ["docs/scheduling/CLOCKS.md"] }));
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(!r.ok && r.code === "FC_MUTABLE_RUNTIME_PATH");
});

test("F13 canary refuses main, production refuses non-main, unknown modes and missing GitHub fail closed", () => {
  const base = { verifierKey: KEY, founderPublicKeyPem: "" };
  const { gh } = fakeGh(A, {});
  assert.throws(() => new Engine({ ...base, mode: "canary", targetBranch: "main" }, new MemStore(), gh), /not a canary/);
  assert.throws(() => new Engine({ ...base, mode: "production", targetBranch: "canary/x" }, new MemStore(), gh), /must be main/);
  assert.throws(() => new Engine({ ...base, mode: "production", targetBranch: "main" }, new MemStore(), null), /needs a GitHub/);
  assert.throws(() => new Engine({ ...base, mode: "live", targetBranch: "canary/x" }, new MemStore(), null), /unknown mode/);
  assert.throws(() => new Engine({ ...base, mode: "canary", targetBranch: "canary/x" }, new MemStore(), null), /needs a GitHub/);
});

test("F14 no verifier key is BLIND, not a pass", async () => {
  const { gh } = fakeGh(A, { [C]: { tree: B, parents: [A] } });
  const eng = new Engine({ mode: "shadow", targetBranch: "canary/lightspeed", verifierKey: "", founderPublicKeyPem: "" }, new MemStore(), gh);
  eng.admit(await cand());
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(!r.ok && r.code === "FC_SYSTEM_BLIND_NO_VERIFIER_KEY");
});

test("F15 webhook: signature checked, push applied once, replayed delivery is a duplicate", async () => {
  const body = JSON.stringify({ ref: "refs/heads/canary/lightspeed", after: C });
  const { createHmac } = await import("node:crypto");
  const good = `sha256=${createHmac("sha256", "whsec").update(body).digest("hex")}`;
  assert.equal(await webhookSignatureOk("whsec", body, good), true);
  assert.equal(await webhookSignatureOk("whsec", body, `sha256=${"0".repeat(64)}`), false);
  assert.equal(await webhookSignatureOk("whsec", body, null), false);
  assert.equal(await webhookSignatureOk("", body, good), false);

  const { eng, store } = await engine("shadow", null);
  assert.equal(eng.observePush("d-1", "refs/heads/canary/lightspeed", C), "applied");
  assert.equal(store.main, C);
  assert.equal(eng.observePush("d-1", "refs/heads/canary/lightspeed", D), "duplicate");
  assert.equal(eng.observePush("d-2", "refs/heads/main", D), "ignored");
  assert.equal(store.main, C);
});

test("F16 the real client sends force:false and reports 422", async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  const gh = githubClient({
    repo: "o/r", token: "t",
    fetchImpl: async (url, init) => { seen.push({ url, init }); return new Response("Update is not a fast forward", { status: 422 }); },
  });
  const r = await gh.advance("canary/lightspeed", C);
  assert.deepEqual(r.ok, false);
  assert.equal(seen[0].url, "https://api.github.com/repos/o/r/git/refs/heads/canary/lightspeed");
  assert.equal(seen[0].init?.method, "PATCH");
  assert.deepEqual(JSON.parse(String(seen[0].init?.body)), { sha: C, force: false });
});

test("F17 production mode promotes a verified exact-tree candidate directly to main via CAS", async () => {
  const { gh, state } = fakeGh(A, { [C]: { tree: B, parents: [A] } });
  const seenBranches: string[] = [];
  const origAdvance = gh.advance;
  gh.advance = async (branch, sha) => { seenBranches.push(branch); return origAdvance(branch, sha); };
  const store = new MemStore();
  const eng = new Engine({ mode: "production", targetBranch: "main", verifierKey: KEY, founderPublicKeyPem: "" }, store, gh);
  eng.admit(await cand());
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(r.ok && r.state === "PROMOTED", JSON.stringify(r));
  assert.deepEqual(seenBranches, ["main"]);
  assert.deepEqual(state.advances, [C]);
  assert.equal(store.main, C);
});

test("F18 production mode refuses CAS 422 race on main without mutating state to PROMOTED", async () => {
  const { gh } = fakeGh(A, { [C]: { tree: B, parents: [A] } });
  gh.advance = async () => ({ ok: false, status: 422, body: "non-ff" });
  const store = new MemStore();
  const eng = new Engine({ mode: "production", targetBranch: "main", verifierKey: KEY, founderPublicKeyPem: "" }, store, gh);
  eng.admit(await cand());
  const r = await eng.promote("c-1", "promoter-1");
  assert.ok(!r.ok && r.code === "FC_CAS_REJECTED_422", JSON.stringify(r));
  assert.equal(store.getCandidate("c-1")?.state, "REFUSED");
});


// -- the guarded-path floor (idp#8986, design v2 and both wrangler.toml reviews, 2026-12-04) ------
test("the floor: actions, every gate script, Lightspeed itself, governance and the cage are guarded", () => {
  for (const p of [".github/actions/setup/action.yml", ".github/CODEOWNERS", "bin/idp-pr-landable",
    "bin/pr-parity-checks", "bin/verify_three_proofs.py", "platform/lightspeed-promoter/src/core.ts",
    "platform/lightspeed-promoter/wrangler.toml", "platform/estate/governance/x.rego", "cage/i8096/a",
    "GENESIS_SPORE.dna"]) assert.ok(isGuardedPath(p), p);
});

test("one canonical spelling: ./ and // cannot dodge the floor", () => {
  assert.equal(normalizePath("./bin//x"), "bin/x");
  for (const p of ["./bin/x", "bin//x", ".//.github/workflows/a.yml"]) assert.ok(isGuardedPath(p), p);
});

test("a path that cannot be normalised is guarded (unknown input is a refusal, never a pass)", () => {
  for (const p of ["../bin/x", "docs/../bin/x", "/etc/passwd", "docs\\a.md", "docs/a\0.md", ""]) {
    assert.equal(normalizePath(p), null, JSON.stringify(p));
    assert.ok(isGuardedPath(p), JSON.stringify(p));
  }
});

test("configuration can add guarded prefixes, never remove one", () => {
  const extra = parseExtraGuarded("platform/concierge, ../evil ,docs/keys/");
  assert.deepEqual(extra, ["platform/concierge/", "docs/keys/"]);
  assert.ok(isGuardedPath("platform/concierge/x.ts", extra));
  // a narrower list in configuration has no way to shrink the floor
  assert.ok(isGuardedPath("policy/p.json", parseExtraGuarded("docs/")));
  assert.ok(isGuardedPath("bin/x", []));
});

test("a rename touches both names: moving a gate out of bin/ still needs the seal", () => {
  const paths = changedPaths([{ filename: "tools/gate.py", previous_filename: "bin/gate.py" }, { filename: "docs/a.md" }]);
  assert.deepEqual(paths, ["bin/gate.py", "docs/a.md", "tools/gate.py"]);
  assert.ok(paths.some((p) => isGuardedPath(p)));
});
