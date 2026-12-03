// Falsifiers proving submit, beast, and mcp.meridianlabs.cloud terminate cleanly at the
// Cloudflare edge (zero HTTP 525) without creating an 11th memory store or faking 200.
import test from "node:test";
import assert from "node:assert/strict";
import { handleEdgeDoor, parseUpstreamMemoryOrigin } from "../src/edge-doors.ts";
import worker from "../src/index.ts";

const baseEnv = {
  PROMOTER: {
    idFromName: () => "id",
    get: () => ({ fetch: async () => new Response("unexpected", { status: 500 }) }),
  },
  MODE: "production",
  TARGET_BRANCH: "main",
  REPO: "chidionyema/idp",
  COMMIT_SHA: "dead525fix",
  FOUNDER_PUBLIC_KEY_PEM: "",
  VERIFIER_KEY: "v",
  WEBHOOK_SECRET: "w",
  ADMIT_TOKEN: "a",
  PROMOTE_TOKEN: "p",
};

test("submit.meridianlabs.cloud/health answers 200 at edge and supersedes OKE", async () => {
  const res = await worker.fetch(new Request("https://submit.meridianlabs.cloud/health"), baseEnv);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "submit-edge-door");
  assert.equal(body.authority, "lightspeed-promoter");
  assert.equal(body.oke_retired, true);
  assert.equal(body.commit_sha, "dead525fix");

  const legacy = await worker.fetch(new Request("https://submit.meridianlabs.cloud/submit", { method: "POST" }), baseEnv);
  assert.equal(legacy.status, 410);
});

test("beast.meridianlabs.cloud/health answers 200 and root redirects to live.meridianlabs.cloud", async () => {
  const res = await worker.fetch(new Request("https://beast.meridianlabs.cloud/health"), baseEnv);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "beast-edge-door");
  assert.equal(body.canonical_url, "https://live.meridianlabs.cloud/");

  const root = await worker.fetch(new Request("https://beast.meridianlabs.cloud/"), baseEnv);
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "https://live.meridianlabs.cloud/");
});

test("mcp.meridianlabs.cloud fails closed with 503 JSON (never 525, never fake 200) when Postgres upstream absent", async () => {
  const res = await worker.fetch(new Request("https://mcp.meridianlabs.cloud/health"), baseEnv);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.authority, "cloud-postgres");
  assert.equal(body.status, "AWAITING_OCI_A1_CAPACITY");
  assert.equal(body.oke_retired, true);
});

test("mcp.meridianlabs.cloud proxies /estate/mcp when valid HTTPS UPSTREAM_MEMORY_URL is provisioned and rejects SSRF URLs", async () => {
  assert.equal(parseUpstreamMemoryOrigin("http://memory.example.com"), null);
  assert.equal(parseUpstreamMemoryOrigin("https://127.0.0.1:8080"), null);
  assert.equal(parseUpstreamMemoryOrigin("https://localhost/mcp"), null);
  assert.equal(parseUpstreamMemoryOrigin("https://10.0.0.5"), null);
  assert.equal(parseUpstreamMemoryOrigin("https://mcp.meridianlabs.cloud"), null);
  assert.equal(parseUpstreamMemoryOrigin("https://user:pass@memory.example.com"), null);
  assert.ok(parseUpstreamMemoryOrigin("https://memory-origin.meridianlabs.cloud"));

  let seenUrl = "";
  let seenAuth = "";
  const fakeFetch: typeof fetch = async (input, init) => {
    seenUrl = String(input);
    seenAuth = new Headers(init?.headers).get("authorization") || "";
    return new Response(JSON.stringify({ ok: true, backend: "postgres" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const res = await handleEdgeDoor(
    new Request("https://mcp.meridianlabs.cloud/estate/mcp", {
      method: "POST",
      headers: { authorization: "Bearer test-key", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    }),
    { COMMIT_SHA: "dead525fix", UPSTREAM_MEMORY_URL: "https://memory-origin.meridianlabs.cloud" },
    fakeFetch,
  );
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.equal(seenUrl, "https://memory-origin.meridianlabs.cloud/estate/mcp");
  assert.equal(seenAuth, "Bearer test-key");
});

test("lightspeed.meridianlabs.cloud behavior is untouched by edge-doors dispatch", async () => {
  const res = await worker.fetch(new Request("https://lightspeed.meridianlabs.cloud/health"), baseEnv);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.service, "lightspeed-promoter");
  assert.equal(body.mode, "production");
});
