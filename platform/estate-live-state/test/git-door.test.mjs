// Falsifiers for the git door (founder 2026-12-05 06:55: pre-work admission and deterministic
// patch custody). A fake GitHub answers exactly the calls the door makes.
import test from "node:test";
import assert from "node:assert/strict";
import { DOOR_TOOLS, ROUTE_LEGS, globCovers, verifyLease } from "../src/git-door.mjs";
import { TOOLS } from "../src/tool-gateway.mjs";
import { solomonDecide } from "../src/solomon.mjs";

const REPO = "chidionyema/idp";
const MAIN = "a".repeat(40), BASE = "b".repeat(40), HEAD = "c".repeat(40), TREE = "d".repeat(40), MADE = "e".repeat(40);
const env = { LIVE_STATE_INGEST_TOKEN: "i-secret" };
const tool = (n) => DOOR_TOOLS.find((t) => t.name === n);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

function fakeGh(over = {}) {
  const calls = [];
  const state = { refs: new Map(), commits: new Map(), signed: true, ...over };
  const routes = [
    [/rules\/branches\/main$/, () => [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "fast-gate / fast-gate" }, { context: "ci-success" }] } }]],
    [/\/branches\/main$/, () => (state.noAuthority ? Promise.reject(new Error("HTTP 403")) : { commit: { sha: state.main??MAIN } })],
    [/check-runs/, () => ({ check_runs: [{ name: "fast-gate / fast-gate", conclusion: state.redMain ? "failure" : "success" }, { name: "pr-age", conclusion: "failure" }] })],
    [/workflows\/submit-gate\.yml$/, () => ({ state: "active" })],
    [/runs\?status=in_progress/, () => ({ total_count: state.stalled ? 0 : 12 })],
    [/runs\?status=queued/, () => ({ total_count: state.stalled ? 16 : 3 })],
    [/deploy-rehearsals\.json/, () => ({ content: b64({ surfaces: [{ name: "x" }], uncovered: [{ workflow: ".github/workflows/unrehearsed.yml" }] }) })],
    [/pulls\?state=open/, () => [{ number: 9364, head: { ref: "lane/solomon-gateway" }, draft: true }]],
    [/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}/, () => ({status:"ahead",base_commit:{sha:MAIN},merge_base_commit:{sha:state.base??MAIN},behind_by:0,ahead_by:1,total_commits:1, commits:[{sha:HEAD,commit:{tree:{sha:TREE}}}],files:(state.files??["platform/estate-live-state/src/a.mjs"]).map(f=>typeof f==="string"?{filename:f,status:"modified"}:f)})],
    [/\/commits\/submit%2F/i, () => ({sha:HEAD,commit:{tree:{sha:TREE}}})],
    [/git\/commits$/, (b) => { state.commits.set(MADE, b); return { sha: MADE }; }],
    [/git\/refs$/, (b) => { state.refs.set(b.ref, b.sha); return { ref: b.ref }; }],
    [/git\/ref\/heads\//, (_b, p) => ({ object: { sha: state.refs.get("refs/heads/" + p.split("/git/ref/heads/")[1]) } })],
    [/commits\/e{40}$/, () => {
      const made = state.commits.get(MADE);
      if (state.advanceAfterSign) state.main = BASE;
      return {
        sha: state.returnSha ?? MADE,
        parents: (state.returnParents ?? made?.parents ?? []).map(sha => ({ sha })),
        commit: {
          tree: { sha: state.returnTree ?? made?.tree },
          message: state.returnMessage ?? made?.message,
          verification: state.verification ?? {
            verified: state.signed, reason: state.signed ? "valid" : "unsigned",
            signature: state.signed ? "fixture-signature" : null,
            payload: state.signed ? "fixture-payload" : null,
          },
        },
      };
    }],
  ];
  return {
    calls,
    state,
    async call(repo, perms, method, path, body) {
      calls.push([method, path, perms]);
      const hit = routes.find(([re]) => re.test(path));
      if (!hit) throw new Error(`unrouted ${method} ${path}`);
      return hit[1](body, path);
    },
  };
}

const ctx = (gh, principal = "grant:scout-agent") => ({ gh, env, principal, key: "k1", nowMs: Date.now() });
const boot = (gh, paths = ["platform/estate-live-state/src/**"], principal) => tool("session.bootstrap").execute({ repo: REPO, paths }, ctx(gh, principal));

test("every leg proven live: a 30-minute lease bound to principal, repo, paths and main", async () => {
  const gh = fakeGh();
  const { output } = await boot(gh);
  assert.equal(output.admitted, true);
  assert.deepEqual(Object.keys(output.legs).sort(), [...ROUTE_LEGS].sort());
  assert.ok(output.lease?.startsWith("msl1_"));
  assert.equal(output.main_sha, MAIN);
  assert.equal(output.open_pull_requests[0].number, 9364);
  const v = await verifyLease(env, output.lease, "grant:scout-agent", Date.now());
  assert.equal(v.ok, true);
  assert.deepEqual(v.claims.paths, ["platform/estate-live-state/src/**"]);
  assert.equal((await verifyLease(env, output.lease, "grant:someone-else", Date.now())).ok, false, "a lease is not transferable");
  assert.match((await verifyLease(env, output.lease, "grant:scout-agent", Date.now() + 31 * 60000)).error, /expired/);
  assert.match((await verifyLease(env, output.lease.slice(0, -2) + "AA", "grant:scout-agent", Date.now())).error, /signature/);
  assert.ok(gh.calls.some(([, , p]) => p.contents === "write"), "authority is proven by minting a write token, not assumed");
});

test("any unproven leg refuses the lease before work starts, naming the leg", async () => {
  for (const [over, leg, paths] of [
    [{ noAuthority: true }, "authority"],
    [{ redMain: true }, "verification"],
    [{ stalled: true }, "executor"],
    [{}, "deploy", [".github/workflows/unrehearsed.yml"]],
  ]) {
    const { output } = await boot(fakeGh(over), paths);
    assert.equal(output.admitted, false, leg);
    assert.equal(output.lease, null, leg);
    assert.ok(output.refused.some((r) => r.startsWith(leg + ":")), `${leg}: ${output.refused}`);
  }
  const { output } = await boot(fakeGh());
  assert.equal(output.admitted, true, "a red check that main does not require (pr-age) does not close the route");
});

test("custody.import re-authors the candidate's exact tree on its own merge base, with no model call", async () => {
  const gh = fakeGh();
  const { output: b } = await boot(gh);
  const imp = tool("custody.import");
  const args = { repo: REPO, lease: b.lease, source: "submit/9172-instruction-span-integrity-20261205", branch: "submit/9172-isi-door", message: "fix: carried\n\nClaim: chidionyema/idp#9172\nAgent: instruction-integrity" };
  const done = await imp.execute(args, ctx(gh));
  const made = gh.state.commits.get(MADE);
  assert.equal(made.tree, TREE, "the same tree");
  assert.deepEqual(made.parents, [MAIN], "parent is the immutable leased base");
  assert.match(made.message, /X-Estate-Door: custody\.import principal=grant:scout-agent lease=[0-9a-f-]{36} source=c{40}/);
  assert.equal(gh.state.refs.get("refs/heads/submit/9172-isi-door"), MADE);
  const rb = await imp.readback(args, done.output, ctx(gh));
  assert.equal(rb.verified, true, rb.summary);
  gh.state.signed = false;
  const unsigned = await imp.readback(args, done.output, ctx(gh));
  assert.equal(unsigned.verified, false, "an unsigned result is never VERIFIED");
  assert.match(unsigned.summary, /NOT verified/);
});

test("custody.import refuses without a lease, outside the lease, off submit/*, or without Claim and Agent", async () => {
  const gh = fakeGh();
  const { output: b } = await boot(gh);
  const imp = tool("custody.import");
  const ok = { repo: REPO, lease: b.lease, source: "submit/x", branch: "submit/x-door", message: "m\n\nClaim: chidionyema/idp#1\nAgent: scout-agent" };
  await assert.rejects(imp.execute({ ...ok, lease: "" }, ctx(gh)), /session\.bootstrap/);
  await assert.rejects(imp.execute(ok, ctx(gh, "grant:other-agent")), /belongs to/);
  await assert.rejects(imp.execute({ ...ok, branch: "main" }, ctx(gh)), /submit\//);
  await assert.rejects(imp.execute({ ...ok, message: "no trailers" }, ctx(gh)), /Claim:/);
  gh.state.files = ["platform/estate-live-state/src/a.mjs", "bin/claim-gate"];
  await assert.rejects(imp.execute(ok, ctx(gh)), /outside the lease: bin\/claim-gate/);
  assert.equal(gh.state.commits.size, 0, "no refusal writes anything");
});

test("the door is registered on the gateway and decided by Solomon like every other tool", () => {
  for (const n of ["session.bootstrap", "custody.import"]) assert.ok(TOOLS.some((t) => t.name === n), n);
  const imp = TOOLS.find((t) => t.name === "custody.import");
  assert.equal(solomonDecide({ kind: "founder", principal: "founder:passkey" }, imp, REPO).allow, true);
  assert.equal(solomonDecide({ kind: "edge", principal: "edge:instruction-intake" }, imp, REPO).allow, false);
  assert.equal(solomonDecide({ kind: "grant", principal: "grant:scout-agent", tools: ["session.bootstrap"], tier: 0, prefix: "chidionyema/" }, imp, REPO).allow, false, "a read grant cannot import");
});

test("globs: exact, /** prefix and one-segment *", () => {
  assert.ok(globCovers("bin/claim-gate", "bin/claim-gate"));
  assert.ok(globCovers("platform/x/**", "platform/x/a/b.mjs"));
  assert.ok(globCovers("tests/test_*.py", "tests/test_a.py"));
  assert.ok(!globCovers("tests/test_*.py", "tests/sub/test_a.py"));
  assert.ok(!globCovers("platform/x/**", "platform/xy/a.mjs"));
});

test("import rejects stale main and guarded rename sources without writing",async()=>{
 const gh=fakeGh(),{output:b}=await boot(gh),imp=tool("custody.import");
 const a={repo:REPO,lease:b.lease,source:"submit/x",branch:"submit/x-door",message:"m\n\nClaim: chidionyema/idp#1\nAgent: scout-agent"};
 gh.state.main=BASE;await assert.rejects(imp.execute(a,ctx(gh)),/SOURCE_ADVANCED/);
 gh.state.main=MAIN;gh.state.files=[{filename:"platform/estate-live-state/src/a.mjs",previous_filename:".github/workflows/x.yml",status:"renamed"}];
 await assert.rejects(imp.execute(a,ctx(gh)),/outside the lease/);
 assert.equal(gh.state.commits.size,0);
});


test("no ref is published until the exact candidate has independently verified provenance", async () => {
  const imp = tool("custody.import");
  for (const [over, reason] of [
    [{ signed: false }, /COMMIT_PROVENANCE_UNVERIFIED/],
    [{ verification: { verified: true, reason: "valid" } }, /COMMIT_PROVENANCE_UNVERIFIED/],
    [{ verification: { verified: true, reason: "unknown_key", signature: "s", payload: "p" } }, /COMMIT_PROVENANCE_UNVERIFIED/],
    [{ returnSha: HEAD }, /COMMIT_PROVENANCE_UNVERIFIED/],
    [{ returnTree: BASE }, /COMMIT_PROVENANCE_UNVERIFIED/],
    [{ returnParents: [BASE] }, /COMMIT_PROVENANCE_UNVERIFIED/],
    [{ returnParents: [MAIN, BASE] }, /COMMIT_PROVENANCE_UNVERIFIED/],
    [{ returnMessage: "changed message" }, /COMMIT_PROVENANCE_UNVERIFIED/],
    [{ advanceAfterSign: true }, /SOURCE_ADVANCED_REHYDRATION_REQUIRED/],
  ]) {
    const gh = fakeGh(over);
    const { output: b } = await boot(gh);
    const a = { repo: REPO, lease: b.lease, source: "submit/x", branch: "submit/x-door",
      message: "m\n\nClaim: chidionyema/idp#7770\nAgent: scout-agent" };
    await assert.rejects(imp.execute(a, ctx(gh)), reason);
    assert.equal(gh.state.refs.size, 0, JSON.stringify(over));
    assert.ok(!gh.calls.some(([method, path]) => method === "POST" && path.endsWith("/git/refs")));
  }
  const gh = fakeGh();
  const { output: b } = await boot(gh);
  const a = { repo: REPO, lease: b.lease, source: "submit/x", branch: "submit/x-door",
    message: "m\n\nClaim: chidionyema/idp#7770\nAgent: scout-agent" };
  const done = await imp.execute(a, ctx(gh));
  const read = gh.calls.findIndex(([method, path]) => method === "GET" && path.endsWith("/commits/" + MADE));
  const publish = gh.calls.findIndex(([method, path]) => method === "POST" && path.endsWith("/git/refs"));
  assert.ok(read >= 0 && publish > read, "independent signed commit proof precedes publication");
  assert.equal((await imp.readback(a, done.output, ctx(gh))).verified, true);
  gh.state.returnParents = [BASE];
  assert.equal((await imp.readback(a, done.output, ctx(gh))).verified, false);
});
