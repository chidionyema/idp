// #9284: the edge re-observes each production contract with its own network and identity.
import test from "node:test";
import assert from "node:assert/strict";
import { observe, runObserver } from "../src/production-observer.mjs";

const SHA = "a".repeat(40);
const contract = {
  sha: SHA,
  identity: { url: "https://live.example/health", field: "commit_sha" },
  probes: [{ url: "https://live.example/health", contains: '"ok":true' }],
};
const snap = (value) => ({ subjects: { "production:estate-live-state": { status: "DIRECT", value }, "other:x": { value: {} } } });
const fetchWith = (body, status = 200) => async () => new Response(body, { status });

test("production running the shipped commit and carrying its effect is DIRECT at the edge", async () => {
  const [e] = await observe(snap(contract), fetchWith(JSON.stringify({ ok: true, commit_sha: SHA })), 1);
  assert.equal(e.source, "edge-observer");
  assert.equal(e.kind, "observed");
  assert.equal(e.subject, "estate-live-state");
  assert.equal(e.status, "DIRECT");
});

test("another commit at the edge is FAIL and says what the edge saw", async () => {
  const [e] = await observe(snap(contract), fetchWith(JSON.stringify({ ok: true, commit_sha: "b".repeat(40) })), 1);
  assert.equal(e.status, "FAIL");
  assert.match(e.reason, /the edge sees b{40}/);
});

test("an answer without its effect is FAIL", async () => {
  const [e] = await observe(snap(contract), fetchWith(JSON.stringify({ ok: false, commit_sha: SHA })), 1);
  assert.equal(e.status, "FAIL");
  assert.match(e.reason, /does not carry/);
});

test("unreachable is FAIL, never silence", async () => {
  const [e] = await observe(snap(contract), async () => { throw new TypeError("network"); }, 1);
  assert.equal(e.status, "FAIL");
});

test("a contract with no identity is never DIRECT", async () => {
  const [e] = await observe(snap({ sha: SHA, probes: [{ url: "https://x/" }] }), fetchWith("hi"), 1);
  assert.equal(e.status, "FAIL");
  assert.match(e.reason, /cannot say what production runs/);
});

test("the scheduled entry observes every 15 minutes and appends what it saw", async () => {
  const calls = [];
  const stub = {
    fetch: async (req) => {
      calls.push(new URL(req.url).pathname);
      if (new URL(req.url).pathname === "/snapshot") return new Response(JSON.stringify(snap(contract)));
      return new Response(JSON.stringify({ accepted: 1 }));
    },
  };
  const at = 15 * 60000 * 1000;
  const r = await runObserver(stub, fetchWith(JSON.stringify({ ok: true, commit_sha: SHA })), at);
  assert.deepEqual(calls, ["/snapshot", "/append"]);
  assert.equal(r.observed, 1);
  assert.deepEqual(await runObserver(stub, fetchWith("{}"), at + 60000), { skipped: true });
});
