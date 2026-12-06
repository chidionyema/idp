// idp#9315 / #8302: one grant layer. A Solomon gateway grant (mtg1_) acts on the plane only when
// live-state says it stands, at tier 1, naming browser.act or *; no answer is no authority. The
// founder's escrow approval page offers one Face ID tap and nothing once the step is decided.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Script } from "node:vm";
import { ESCROW_APPROVAL_SCRIPT, escrowPage, gatewayGrantAuthority } from "../src/index.ts";

const asked: string[] = [];
const live = (body: unknown, seen: string[] = []) => ({
  async fetch(r: Request) {
    asked.length = 0;
    asked.push(new URL(r.url).search.slice(1));
    seen.push(`${r.method} ${new URL(r.url).pathname} ${r.headers.get("authorization")}`);
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  },
});
const env = (LIVE_STATE_HTTP?: unknown) => ({ LIVE_STATE_HTTP } as never);
const allow = { allow: true, rule: "S3-scoped-grant" };
const G = `mtg1_${"a".repeat(40)}.sig`;

describe("gateway grants on the browser plane", () => {
  it("admits a standing tier-1 grant naming * or browser.act, asking live-state with the grant itself", async () => {
    const seen: string[] = [];
    assert.deepEqual(await gatewayGrantAuthority(G, env(live({ active: true, principal: "grant:web-1a2b3c4d", tools: ["*"], tier: 1, solomon: allow }, seen))), { ok: true, principal: "grant:web-1a2b3c4d" });
    assert.deepEqual(seen, [`POST /v1/mcp/grants/introspect Bearer ${G}`]);
    assert.deepEqual(asked, ["tool=browser.act&tier=1&target=chidionyema%2Fidp"], "Solomon is asked for browser.act on the estate audience");
    assert.equal((await gatewayGrantAuthority(G, env(live({ active: true, principal: "grant:otto", tools: ["browser.act"], tier: 1, solomon: allow })))).ok, true);
  });
  it("refuses a revoked, read-only, or unrelated grant, and refuses when live-state cannot answer", async () => {
    assert.deepEqual(await gatewayGrantAuthority(G, env(live({ active: false, error: "GRANT_REVOKED" }))), { ok: false, status: 401, error: "FC_BROWSER_CALLER_UNAUTHENTICATED" });
    assert.deepEqual(await gatewayGrantAuthority(G, env(live({ active: true, principal: "grant:r", tools: ["*"], tier: 0 }))), { ok: false, status: 403, error: "FC_BROWSER_GRANT_NOT_AUTHORISED" });
    assert.deepEqual(await gatewayGrantAuthority(G, env(live({ active: true, principal: "grant:g", tools: ["github.issue.comment"], tier: 1 }))), { ok: false, status: 403, error: "FC_BROWSER_GRANT_NOT_AUTHORISED" });
    // Solomon is the authority on the audience: no decision, or a denial, is a refusal even for a grant naming * at tier 1.
    assert.equal((await gatewayGrantAuthority(G, env(live({ active: true, principal: "grant:w", tools: ["*"], tier: 1 })))).status, 403);
    assert.equal((await gatewayGrantAuthority(G, env(live({ active: true, principal: "grant:w", tools: ["*"], tier: 1, solomon: { allow: false, reason: "outside prefix" } })))).status, 403);
    assert.equal((await gatewayGrantAuthority(G, env(undefined))).error, "FC_BROWSER_GRANT_AUTHORITY_UNREACHABLE");
    assert.equal((await gatewayGrantAuthority(G, env(live(null)))).ok, false);
    assert.equal((await gatewayGrantAuthority(G, env(live({active: true, principal: "", tools: ["*"], tier: 1})))).ok, false);
    const rejected = { async fetch() { return new Response(JSON.stringify({active:true, principal:"grant:x",tools:["*"],tier:1}), {status:503}); } };
    assert.equal((await gatewayGrantAuthority(G, env(rejected))).ok, false);
    const down = { async fetch() { throw new Error("down"); } };
    assert.equal((await gatewayGrantAuthority(G, env(down))).error, "FC_BROWSER_GRANT_AUTHORITY_UNREACHABLE");
  });
});

describe("the founder's escrow approval page", () => {
  const e = { escrow_id: "esc_1", instruction_id: "ins-1", target_url: "https://shop.example/pay", payload_json: '{"selector":"#pay"}', challenge_b64url: "Y2hhbGxlbmdl", status: "PENDING_PASSKEY_SEAL", expires_at_ms: 2_000 };
  it("a pending step offers one Face ID button bound to its own challenge and rp id, escaping what the agent sent", () => {
    const html = escrowPage({ ...e, target_url: "https://x.example/<script>" }, "meridianlabs.cloud", 1_000);
    assert.doesNotThrow(() => new Script(ESCROW_APPROVAL_SCRIPT));
    assert.match(html, /Approve with Face ID/);
    assert.match(html, /data-challenge="Y2hhbGxlbmdl"/);
    assert.match(html, /data-rp-id="meridianlabs.cloud"/);
    const hostile = escrowPage({ ...e, challenge_b64url: "</script><script>alert(1)</script>" }, "meridianlabs.cloud", 1_000);
    assert.doesNotMatch(hostile, /<script>alert\(1\)<\/script>/);
    assert.match(hostile, /&lt;\/script&gt;/);
    assert.match(html, /\/v1\/escrow\//);
    assert.doesNotMatch(html, /x\.example\/<script>/);
  });
  it("an expired or decided step offers nothing to tap", () => {
    assert.doesNotMatch(escrowPage(e, "meridianlabs.cloud", 3_000), /Approve with Face ID/);
    assert.match(escrowPage(e, "meridianlabs.cloud", 3_000), /EXPIRED/);
    assert.doesNotMatch(escrowPage({ ...e, status: "COMMITTED" }, "meridianlabs.cloud", 1_000), /Approve with Face ID/);
  });
});
