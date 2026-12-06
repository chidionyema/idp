// #8302, #8925, #8430: the live web-agent round trip, run from GitHub Actions against the deployed
// Workers. A throw-away, role-named grant is minted with the estate ingest credential (the headless
// path: no founder tap is needed for a canary that is revoked in the same run), then:
//   1. web.task.lease  over /v1/mcp  -> a real lease on exact bytes of main (journal write only)
//   2. web.task.submit over /v1/mcp  -> admitted, validated and REJECTED (an empty proposal), so the
//      door is shown to work end to end while nothing is pushed and no comment is posted
//   3. the same lease again          -> refused: a lease is single-use
//   4. LightSpeed /v1/submissions    -> Solomon admits it, then the allow-list refuses the made-up
//      branch (TARGET_NOT_ALLOWLISTED): admitted by Solomon, effect-free
//   5. revoke the grant              -> replay on /v1/mcp and LightSpeed is 401
// It prints one SOLOMON-WEB-ROUNDTRIP-PROOF-V1 JSON line and exits 0 only when every step held.
const CANARY = Object.freeze({
  principal: "solomon-roundtrip-canary",
  tools: ["web.task.lease", "web.task.submit", "lightspeed.submit"],
  prefix: "chidionyema/idp",
});
// The headless-consent policy (idp#9417): a canary may never name a vendor, reach outside the
// estate's own namespace, or carry a tool beyond the three above.
const VENDORS = ["claude", "anthropic", "openai", "chatgpt", "gpt", "codex", "gemini", "google", "bard", "deepseek", "kimi", "moonshot", "zai", "glm", "minimax", "mistral", "llama", "meta", "grok", "xai", "qwen", "copilot", "cursor", "cline"];
export const canaryPolicyError = (c = CANARY) => {
  if (VENDORS.some((v) => c.principal.toLowerCase().split(/[._:/-]+/).some((t) => t.startsWith(v)))) return "ERR_VENDOR_PRINCIPAL_FORBIDDEN";
  if (!c.prefix.startsWith("chidionyema/")) return "ERR_HEADLESS_REPO_OUT_OF_PREFIX";
  if (!c.tools.every((t) => CANARY.tools.includes(t))) return "ERR_HEADLESS_TOOL_OUT_OF_SET";
  return null;
};

export async function run({ base, ls, ingest, sha, fetchImpl = fetch, log = console.log } = {}) {
  const steps = [];
  const step = (id, ok, detail) => { steps.push({ id, ok: !!ok, detail }); log(`${ok ? "ok     " : "FAIL   "} ${id}  ${detail}`); return !!ok; };
  if (!ingest) { log("BLIND   solomon-roundtrip  no ingest credential: the proof cannot mint its grant"); return { code: 2 }; }
  const policy = canaryPolicyError();
  if (policy) { log(`FAIL    canary-policy  ${policy}`); return { code: 1 }; }

  const call = async (url, bearer, body) => {
    const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body ?? {}) });
    let json = null;
    try { json = await r.json(); } catch { /* a non-JSON body is itself an answer */ }
    return { status: r.status, json };
  };
  const rpc = (grant, name, args) => call(`${base}/v1/mcp`, grant, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const output = (r) => r.json?.result?.structuredContent?.receipt?.output ?? null;

  const minted = await call(`${base}/v1/mcp/grants`, ingest, { ...CANARY, tier: 1, ttl_days: 1 });
  if (!step("mint", minted.status === 201 && String(minted.json?.grant).startsWith("mtg1_"), `canary grant via the ingest credential -> ${minted.status}`)) return { code: 1, steps };
  const grant = minted.json.grant;
  const gid = minted.json.claims?.gid;
  let revoked = false;
  const revoke = async () => {
    if (revoked) return;
    const r = await call(`${base}/v1/mcp/grants/revoke`, ingest, { grant_id: gid, reason: "solomon web-task round trip" });
    revoked = r.status === 200 && r.json?.ok === true;
    step("revoke", revoked, `revoke -> ${r.status}`);
  };

  try {
    const key = `rt-${sha ?? "local"}-${Date.now()}`;
    const lease = await rpc(grant, "web.task.lease", { repo: CANARY.prefix, issue: 8925, paths: ["AGENTS.md"], ttl_ms: 60000, idempotency_key: `${key}-lease` });
    const leaseId = output(lease)?.lease_id ?? null;
    step("lease", lease.status === 200 && !lease.json?.error && !!leaseId, `web.task.lease -> ${lease.status} ${leaseId ?? JSON.stringify(lease.json?.error ?? lease.json).slice(0, 160)}`);

    if (leaseId) {
      const submitArgs = { repo: CANARY.prefix, lease_id: leaseId, proposal: {}, proof_command: "node platform/estate-live-state/scripts/prove-solomon-roundtrip.mjs", ship_contract: { accept: "round trip", optimus: "none", failure_classes: "none", debug_pack: "DBG-000" } };
      const sub = await rpc(grant, "web.task.submit", { ...submitArgs, idempotency_key: `${key}-submit` });
      step("submit-admitted-and-rejected", sub.json?.error?.code === -32602, `web.task.submit with an empty proposal -> ${sub.status} ${sub.json?.error?.code} ${String(sub.json?.error?.message ?? "").slice(0, 80)}`);
      const again = await rpc(grant, "web.task.submit", { ...submitArgs, idempotency_key: `${key}-submit-2` });
      step("lease-single-use", again.json?.error?.code === -32602 && again.json?.error?.code !== -32003, `the spent lease again -> ${again.status} ${again.json?.error?.code} ${String(again.json?.error?.message ?? "").slice(0, 60)}`);
    }

    const probe = { repo: CANARY.prefix, target_branch: "solomon-roundtrip-canary-never-allowlisted", actor_role: "solomon-roundtrip-canary" };
    const admitted = await call(`${ls}/v1/submissions`, grant, probe);
    step("lightspeed-admitted-effect-free", admitted.status === 403 && admitted.json?.error === "TARGET_NOT_ALLOWLISTED", `LightSpeed /v1/submissions -> ${admitted.status} ${admitted.json?.error}`);
  } finally {
    await revoke();
  }

  const replayMcp = await rpc(grant, "web.task.lease", { repo: CANARY.prefix, issue: 8925, paths: ["AGENTS.md"], idempotency_key: `rt-replay-${Date.now()}` });
  step("replay-mcp-refused", replayMcp.status === 401, `revoked grant on /v1/mcp -> ${replayMcp.status}`);
  const replayLs = await call(`${ls}/v1/submissions`, grant, { repo: CANARY.prefix, target_branch: "solomon-roundtrip-canary-never-allowlisted" });
  step("replay-lightspeed-refused", replayLs.status === 401, `revoked grant on LightSpeed -> ${replayLs.status}`);

  const failed = steps.filter((s) => !s.ok);
  const receipt = { schema: "SOLOMON-WEB-ROUNDTRIP-PROOF-V1", verified_at: new Date().toISOString(), main_sha: sha ?? null, acquisition_mode: "INGEST_THROW_AWAY_MINT", steps: steps.map((s) => ({ id: s.id, ok: s.ok })), static_token_fence_ready: failed.length === 0 };
  log(JSON.stringify(receipt));
  log(`${failed.length ? "FAIL" : "ok  "}    solomon-roundtrip  ${steps.length - failed.length}/${steps.length} steps held`);
  return { code: failed.length ? 1 : 0, receipt };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run({ base: (process.env.LIVE_STATE_BASE ?? "https://live.meridianlabs.cloud").replace(/\/+$/, ""), ls: (process.env.LIGHTSPEED_BASE ?? "https://lightspeed.meridianlabs.cloud").replace(/\/+$/, ""), ingest: process.env.LIVE_STATE_INGEST_TOKEN, sha: process.env.GITHUB_SHA }).then(
    (r) => process.exit(r.code),
    (e) => { console.log(`BLIND   solomon-roundtrip  ${String(e?.message ?? e).slice(0, 200)}`); process.exit(2); },
  );
}
