// The lease-fenced web-task bridge (idp#8430): real ToolGatewayDO fence routes, a fake GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ToolGatewayDO } from "../src/tool-gateway.mjs";
import { issueLease, submitLease, LEASE_MAX_FILES } from "../src/web-task-lease.mjs";

const gitSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const b64 = (text) => Buffer.from(text).toString("base64");
const NOW = 1_800_000_000_000;

function fakeGithub(files) {
  const blobs = new Map();
  const tree = files.map((f) => {
    const sha = gitSha(f.content);
    blobs.set(sha, f.content);
    return { path: f.path.split("/").pop(), type: "blob", mode: f.mode ?? "100644", sha };
  });
  const log = [];
  const gh = {
    log,
    async call(repo, perms, method, path, body) {
      log.push({ method, path, body, perms });
      if (path.endsWith("/git/ref/heads/main")) return { object: { sha: "a".repeat(40) } };
      if (path.endsWith(`/git/commits/${"a".repeat(40)}`)) return { tree: { sha: "b".repeat(40) } };
      if (path.endsWith(`/git/trees/${"b".repeat(40)}`)) return { tree: [{ path: "src", type: "tree", sha: "c".repeat(40) }] };
      if (path.endsWith(`/git/trees/${"c".repeat(40)}`)) return { tree };
      const blob = path.match(/\/git\/blobs\/([0-9a-f]{40})$/);
      if (method === "GET" && blob) return { content: b64(blobs.get(blob[1])) };
      if (method === "POST" && path.endsWith("/git/blobs")) return { sha: gitSha(body.content) };
      if (method === "POST" && path.endsWith("/git/trees")) return { sha: "d".repeat(40) };
      if (method === "POST" && path.endsWith("/git/commits")) return { sha: "e".repeat(40) };
      if (method === "POST" && path.endsWith("/git/refs")) return { ref: body.ref };
      if (method === "POST" && path.endsWith("/comments")) return { id: 777 };
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  return gh;
}

function rig() {
  const store = new Map();
  const storage = { get: async (k) => store.get(k), put: async (k, v) => void store.set(k, v) };
  const doo = new ToolGatewayDO({ storage }, {});
  const journal = async (method, path, body) => {
    const res = await doo.fetch(new Request(`https://do${path}`, { method, body: method === "POST" ? JSON.stringify(body) : undefined }));
    return res.json();
  };
  return { journal, store };
}

const SRC = "export const answer = 41;\n";
const CONTRACT = {
  accept: "GET https://raw.githubusercontent.com/chidionyema/idp/main/src/answer.mjs expect 200 contains \"answer = 42\" within 60m",
  optimus: "tool_gateway.web_binding_failing baseline=UNKNOWN target=0",
  failure_classes: "founder-grant-without-the-founder",
  debug_pack: "DBG-114",
};

async function leased(opts = {}) {
  const { journal, store } = rig();
  const gh = fakeGithub([{ path: "src/answer.mjs", content: SRC }]);
  const lease = await issueLease({ journal, gh, role: "estate-forge", issue: 8430, paths: ["src/answer.mjs"], nowMs: NOW, ...opts });
  return { journal, store, gh, lease };
}

const proposal = (lease, over = {}) => {
  const content = "export const answer = 42;\n";
  return { schema: "MERIDIAN-PATCH-V1", task_id: lease.packet.task_id, base_sha: lease.packet.source_sha, files: [{ path: "src/answer.mjs", mode: "100644", content, sha256: sha256(content) }], ...over };
};

test("a lease carries the exact bytes and mode of main, read one tree level at a time", async () => {
  const { lease, gh } = await leased();
  assert.match(lease.lease_id, /^wtl_/);
  assert.equal(lease.packet.source_files[0].content, SRC);
  assert.equal(lease.packet.source_files[0].source_mode, "100644");
  assert.ok(gh.log.every((c) => !c.path.includes("recursive")), "no ?recursive=1: it truncates");
  assert.ok(gh.log.filter((c) => c.method !== "GET").length === 0, "issuing a lease writes nothing to GitHub");
});

test("more than the packet validator's three files is refused before anything is read", async () => {
  const { journal } = rig();
  const gh = fakeGithub([]);
  await assert.rejects(issueLease({ journal, gh, role: "estate-forge", issue: 8430, paths: ["a", "b", "c", "d"], nowMs: NOW }), { code: "INVALID_PATH_SET" });
  assert.equal(LEASE_MAX_FILES, 3);
  assert.equal(gh.log.length, 0);
});

test("a path that is not on main is refused", async () => {
  const { journal } = rig();
  await assert.rejects(issueLease({ journal, gh: fakeGithub([]), role: "estate-forge", issue: 8430, paths: ["src/missing.mjs"], nowMs: NOW }), { code: "PATH_NOT_FOUND_ON_MAIN" });
  await assert.rejects(issueLease({ journal, gh: fakeGithub([]), role: "estate-forge", issue: 8430, paths: ["src/../x"], nowMs: NOW }), { code: "INVALID_FILE_PATH" });
});

test("a valid proposal becomes a submit ref carrying the claim, the contract and every trailer", async () => {
  const { journal, gh, lease } = await leased();
  const out = await submitLease({ journal, gh, role: "estate-forge", leaseId: lease.lease_id, proposal: proposal(lease), proofCommand: "node --test test/x.test.mjs", shipContract: CONTRACT, nowMs: NOW + 1000 });
  assert.equal(out.submit_ref, `submit/wt-8430-${"e".repeat(8)}`);
  const comment = gh.log.find((c) => c.path.endsWith("/issues/8430/comments")).body.body;
  assert.match(comment, /^CLAIM agent=estate-forge paths=src\/answer\.mjs heartbeat=\d{4}-\d\d-\d\dT/);
  assert.match(comment, /\nSHIP-CONTRACT\naccept: GET https:\/\/raw\.githubusercontent\.com\//);
  assert.match(comment, /\ndebug-pack: DBG-114$/);
  const commit = gh.log.find((c) => c.path.endsWith("/git/commits") && c.method === "POST").body;
  assert.match(commit.message, /\nClaim: chidionyema\/idp#8430\nAgent: estate-forge\nProof-Command: node --test test\/x\.test\.mjs$/);
  assert.deepEqual(commit.parents, ["a".repeat(40)]);
  const tree = gh.log.find((c) => c.path.endsWith("/git/trees") && c.method === "POST").body;
  assert.equal(tree.base_tree, "b".repeat(40));
  assert.equal(tree.tree[0].mode, "100644");
  const ref = gh.log.find((c) => c.path.endsWith("/git/refs")).body;
  assert.equal(ref.ref, `refs/heads/${out.submit_ref}`);
  assert.ok(!ref.ref.startsWith("refs/heads/main") && ref.ref.startsWith("refs/heads/submit/"));
});

test("a lease is single-use: the replay is refused and nothing more is written", async () => {
  const { journal, gh, lease } = await leased();
  const args = { journal, gh, role: "estate-forge", leaseId: lease.lease_id, proposal: proposal(lease), proofCommand: "p", shipContract: CONTRACT, nowMs: NOW + 1000 };
  await submitLease(args);
  const writes = gh.log.length;
  await assert.rejects(submitLease(args), { code: "LEASE_SUBMITTED" });
  assert.equal(gh.log.length, writes);
});

test("another principal cannot spend the lease, and an expired lease is refused", async () => {
  const a = await leased();
  await assert.rejects(submitLease({ journal: a.journal, gh: a.gh, role: "estate-other", leaseId: a.lease.lease_id, proposal: proposal(a.lease), proofCommand: "p", shipContract: CONTRACT, nowMs: NOW + 1 }), { code: "LEASE_PRINCIPAL_MISMATCH" });
  await assert.rejects(submitLease({ journal: a.journal, gh: a.gh, role: "estate-forge", leaseId: a.lease.lease_id, proposal: proposal(a.lease), proofCommand: "p", shipContract: CONTRACT, nowMs: a.lease.expires_at_ms + 1 }), { code: "LEASE_EXPIRED" });
  await assert.rejects(submitLease({ journal: a.journal, gh: a.gh, role: "estate-forge", leaseId: "wtl_nope", proposal: proposal(a.lease), proofCommand: "p", shipContract: CONTRACT, nowMs: NOW }), { code: "LEASE_NOT_FOUND" });
});

test("a proposal outside the lease, on a stale base, or with a changed mode never reaches GitHub", async () => {
  for (const [name, over, code] of [
    ["unleased path", { files: [{ path: "src/other.mjs", mode: "100644", content: "x\n", sha256: sha256("x\n") }] }, "UNAUTHORISED_PATCH_PATH"],
    ["stale base", { base_sha: "f".repeat(40) }, "STALE_OR_UNBOUND_PROPOSAL"],
    ["mode change", { files: [{ path: "src/answer.mjs", mode: "100755", content: "y\n", sha256: sha256("y\n") }] }, "EXECUTABLE_MODE_CHANGED"],
  ]) {
    const { journal, gh, lease, store } = await leased();
    const before = gh.log.length;
    await assert.rejects(submitLease({ journal, gh, role: "estate-forge", leaseId: lease.lease_id, proposal: proposal(lease, over), proofCommand: "p", shipContract: CONTRACT, nowMs: NOW + 1 }), (e) => e.code === code, name);
    assert.equal(gh.log.length, before, `${name}: no GitHub write`);
    assert.equal(store.get(`wtl:${lease.lease_id}`).status, "FAILED", `${name}: the lease is spent, not reusable`);
  }
});

test("a request without a proof command or a contract is refused before the lease is spent", async () => {
  const { journal, gh, lease, store } = await leased();
  await assert.rejects(submitLease({ journal, gh, role: "estate-forge", leaseId: lease.lease_id, proposal: proposal(lease), proofCommand: "", shipContract: CONTRACT, nowMs: NOW }), { code: "INVALID_PROOF_COMMAND" });
  await assert.rejects(submitLease({ journal, gh, role: "estate-forge", leaseId: lease.lease_id, proposal: proposal(lease), proofCommand: "p\nClaim: x#1", shipContract: CONTRACT, nowMs: NOW }), { code: "INVALID_PROOF_COMMAND" }, "a newline cannot smuggle a trailer");
  await assert.rejects(submitLease({ journal, gh, role: "estate-forge", leaseId: lease.lease_id, proposal: proposal(lease), proofCommand: "p", shipContract: { ...CONTRACT, accept: "" }, nowMs: NOW }), { code: "INVALID_SHIP_CONTRACT_ACCEPT" });
  assert.equal(store.get(`wtl:${lease.lease_id}`).status, "ACTIVE");
});

test("a lease cannot cross a repository or a grant boundary, including revocation", async () => {
  const grantId = "11111111-1111-4111-8111-111111111111";
  const a = await leased({grantId});
  const args = {journal:a.journal,gh:a.gh,role:"estate-forge",grantId,leaseId:a.lease.lease_id,
    proposal:proposal(a.lease),proofCommand:"p",shipContract:CONTRACT,nowMs:NOW+1};
  const before=a.gh.log.length;
  await assert.rejects(submitLease({...args,repo:"chidionyema/other"}),{code:"LEASE_RESOURCE_MISMATCH"});
  await assert.rejects(submitLease({...args,grantId:null}),{code:"LEASE_GRANT_MISMATCH"});
  await assert.rejects(submitLease({...args,grantId:"22222222-2222-4222-8222-222222222222"}),{code:"LEASE_GRANT_MISMATCH"});
  assert.equal(a.store.get("wtl:"+a.lease.lease_id).status,"ACTIVE");
  await a.journal("POST","/revoke",{gid:grantId,at:NOW,by:"founder",reason:"fixture"});
  await assert.rejects(submitLease(args),{code:"LEASE_GRANT_REVOKED"});
  assert.equal(a.gh.log.length,before);
});

test("revocation between fence and first write denies the effect",async()=>{
  const grantId="33333333-3333-4333-8333-333333333333";
  const a=await leased({grantId});
  const journal=async(method,path,body)=>{
    if(path.startsWith("/revoked?")) return {revoked:true};
    return a.journal(method,path,body);
  };
  const before=a.gh.log.length;
  await assert.rejects(submitLease({journal,gh:a.gh,role:"estate-forge",grantId,leaseId:a.lease.lease_id,proposal:proposal(a.lease),proofCommand:"p",shipContract:CONTRACT,nowMs:NOW+1}),{code:"LEASE_GRANT_REVOKED_OR_UNKNOWN"});
  assert.equal(a.gh.log.length,before);
});

test("guarded paths are refused before hydration and no network effect",async()=>{
 const {journal}=rig(),gh=fakeGithub([]);
 await assert.rejects(issueLease({journal,gh,role:"estate-forge",issue:8430,paths:[".github/workflows/ci.yml"],nowMs:NOW}),{code:"D1_SEAL_REQUIRED"});
 assert.equal(gh.log.length,0);
});
test("a stale source lease refuses before any GitHub mutation",async()=>{
 const a=await leased(),original=a.gh.call.bind(a.gh);
 a.gh.call=async(...args)=>args[3].endsWith("/git/ref/heads/main")?{object:{sha:"f".repeat(40)}}:original(...args);
 await assert.rejects(submitLease({journal:a.journal,gh:a.gh,role:"estate-forge",leaseId:a.lease.lease_id,proposal:proposal(a.lease),proofCommand:"p",shipContract:CONTRACT,nowMs:NOW+1}),{code:"SOURCE_ADVANCED_REHYDRATION_REQUIRED"});
 assert.equal(a.gh.log.filter(x=>x.method==="POST").length,0);
});
