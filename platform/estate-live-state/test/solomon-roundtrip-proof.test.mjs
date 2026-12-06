// The live round-trip proof (scripts/prove-solomon-roundtrip.mjs, idp#8302 #8925 #8430) judged against a
// stand-in gateway: it passes only when every door behaves, and each way a door could be open or
// wrong makes it FAIL. Also pins the vendor lists the proof, the gateway and the Rust door share.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run, canaryPolicyError } from "../scripts/prove-solomon-roundtrip.mjs";
import { VENDOR_TOKENS } from "../src/solomon.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const json = (status, body) => ({ status, json: async () => body });

// A gateway that behaves; `flaws` switches individual doors open.
function standIn(flaws = {}) {
  const state = { revoked: false, leases: new Set(), calls: [] };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const bearer = String(init.headers.authorization ?? "");
    state.calls.push(url);
    if (url.endsWith("/v1/mcp/grants")) return json(201, { ok: true, grant: "mtg1_canary.sig", claims: { gid: "11111111-1111-4111-8111-111111111111" } });
    if (url.endsWith("/v1/mcp/grants/revoke")) { state.revoked = true; return json(200, { ok: true }); }
    const replayRefused = state.revoked && !flaws.revokedStillWorks;
    if (url.endsWith("/v1/mcp")) {
      if (replayRefused) return json(401, { error: { code: -32001 } });
      const { name } = body.params;
      if (name === "web.task.lease") {
        const id = "wtl_test";
        state.leases.add(id);
        return json(200, { result: { structuredContent: { receipt: { output: { lease_id: id } } } } });
      }
      return json(200, { error: { code: flaws.submitAccepted ? -32003 : -32602, message: "PROPOSAL_VALIDATION_FAILED" } });
    }
    if (url.endsWith("/v1/submissions")) {
      if (replayRefused || !bearer.includes("mtg1_")) return json(401, { ok: false });
      return json(flaws.lightspeedDenies ? 403 : 403, { ok: false, error: flaws.lightspeedDenies ? "SOLOMON_DENIED: x" : "TARGET_NOT_ALLOWLISTED" });
    }
    return json(404, {});
  };
  return { fetchImpl, state };
}
const go = (flaws) => {
  const s = standIn(flaws);
  const lines = [];
  return run({ base: "https://live.test", ls: "https://ls.test", ingest: "ingest", sha: "abc", fetchImpl: s.fetchImpl, log: (l) => lines.push(l) }).then((r) => ({ ...r, lines, state: s.state }));
};

test("a healthy gateway: every step holds, the grant is revoked, and the receipt says the fence may close", async () => {
  const r = await go();
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.equal(r.receipt.schema, "SOLOMON-WEB-ROUNDTRIP-PROOF-V1");
  assert.equal(r.receipt.static_token_fence_ready, true);
  assert.ok(r.state.revoked);
  assert.deepEqual(r.receipt.steps.map((s) => s.id), ["mint", "lease", "submit-admitted-and-rejected", "lease-single-use", "lightspeed-admitted-effect-free", "revoke", "replay-mcp-refused", "replay-lightspeed-refused"]);
});

test("a revoked grant that still works fails the proof and leaves the fence open", async () => {
  const r = await go({ revokedStillWorks: true });
  assert.equal(r.code, 1);
  assert.equal(r.receipt.static_token_fence_ready, false);
});

test("LightSpeed refusing the in-scope grant (Solomon not deciding) fails the proof", async () => {
  const r = await go({ lightspeedDenies: true });
  assert.equal(r.code, 1);
  assert.match(r.lines.join("\n"), /FAIL\s+lightspeed-admitted-effect-free/);
});

test("without the ingest credential the proof is BLIND (2), never a pass", async () => {
  const r = await run({ base: "b", ls: "l", ingest: "", fetchImpl: async () => { throw new Error("no call expected"); }, log: () => {} });
  assert.equal(r.code, 2);
});

test("the canary can name no vendor, no foreign namespace and no extra tool", () => {
  assert.equal(canaryPolicyError(), null);
  assert.equal(canaryPolicyError({ principal: "openai-canary", prefix: "chidionyema/idp", tools: ["web.task.lease"] }), "ERR_VENDOR_PRINCIPAL_FORBIDDEN");
  assert.equal(canaryPolicyError({ principal: "canary", prefix: "evil/x", tools: ["web.task.lease"] }), "ERR_HEADLESS_REPO_OUT_OF_PREFIX");
  assert.equal(canaryPolicyError({ principal: "canary", prefix: "chidionyema/idp", tools: ["github.repo.write"] }), "ERR_HEADLESS_TOOL_OUT_OF_SET");
});

test("the vendor list is one list: Solomon, the proof's policy and the Rust door agree", () => {
  const rust = fs.readFileSync(path.join(here, "../../../crates/estate-dsh-door/src/door.rs"), "utf8");
  const block = rust.slice(rust.indexOf("pub const VENDOR_TOKENS"), rust.indexOf("];", rust.indexOf("pub const VENDOR_TOKENS")));
  const door = [...block.matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(door, [...VENDOR_TOKENS]);
  const script = fs.readFileSync(path.join(here, "../scripts/prove-solomon-roundtrip.mjs"), "utf8");
  const line = script.match(/const VENDORS = \[(.*?)\];/)[1];
  assert.deepEqual([...line.matchAll(/"([a-z]+)"/g)].map((m) => m[1]), [...VENDOR_TOKENS]);
});
