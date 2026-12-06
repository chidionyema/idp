// #8302, #8925: the live negative-denial proof, run from GitHub Actions against the deployed Workers.
// It mints throw-away grants with the estate ingest credential (the only authority that may), then shows
// every surface REFUSES what Solomon's default-deny policy refuses: an out-of-prefix repo, a tool the
// grant does not name, a vendor-named principal and a revoked grant, on /v1/mcp and on LightSpeed /v1.
// Every probe is chosen so that if the refusal failed the call still could not change anything.
// Exit 0 only when every check passed; the printed lines are the receipt.
const BASE = process.env.LIVE_STATE_BASE ?? "https://live.meridianlabs.cloud";
const LS = process.env.LIGHTSPEED_BASE ?? "https://lightspeed.meridianlabs.cloud";
const INGEST = process.env.LIVE_STATE_INGEST_TOKEN;

const call = async (url, bearer, body) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body ?? {}) });
  let json = null;
  try { json = await r.json(); } catch { /* a non-JSON body is itself an answer */ }
  return { status: r.status, json };
};
const mint = (principal, tools, prefix = "chidionyema/idp", tier = 1) => call(`${BASE}/v1/mcp/grants`, INGEST, { principal, tools, prefix, tier, ttl_days: 1 });
const rpc = (grant, name, args) => call(`${BASE}/v1/mcp`, grant, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const door = (grant, path, body) => call(`${LS}${path}`, grant, body);

export const denied = (r) => r.json?.error?.code === -32003 || r.status === 401 || r.status === 403;

export async function run() {
  const out = [];
  const check = (id, ok, detail) => { out.push({ id, ok: !!ok, detail }); console.log(`${ok ? "ok     " : "FAIL   "} ${id}  ${detail}`); };
  if (!INGEST) { console.log("BLIND   solomon-denial  no LIVE_STATE_INGEST_TOKEN: the drill cannot mint its grants"); return 2; }

  const g1 = await mint("solomon-drill", ["github.repo.read", "lightspeed.submit"]);
  if (g1.status !== 201) { console.log(`FAIL    mint  a drill grant was refused: ${g1.status} ${JSON.stringify(g1.json).slice(0, 160)}`); return 1; }
  const grant = g1.json.grant;

  const yes = await call(`${BASE}/v1/mcp/grants/introspect?tool=lightspeed.submit&target=chidionyema/idp`, grant);
  check("positive-control", yes.json?.solomon?.allow === true, `an in-scope grant is allowed (control) ${JSON.stringify(yes.json?.solomon)}`);

  const oop = await rpc(grant, "github.repo.read", { repo: "evil/x" });
  check("mcp-out-of-prefix", oop.json?.error?.code === -32003, `/v1/mcp github.repo.read evil/x -> ${oop.status} ${oop.json?.error?.code}`);
  const notool = await rpc(grant, "github.issue.comment", {});
  check("mcp-missing-tool", notool.json?.error?.code === -32003, `/v1/mcp github.issue.comment (not in grant) -> ${notool.status} ${notool.json?.error?.code}`);

  const vend = await mint("kimi-drill", ["*"]);
  if (vend.status !== 201) check("mcp-vendor-named", true, `a vendor-named principal is refused at mint: ${vend.status}`);
  else {
    const v = await rpc(vend.json.grant, "github.repo.read", { repo: "chidionyema/idp" });
    check("mcp-vendor-named", v.json?.error?.code === -32003, `/v1/mcp as a vendor-named principal -> ${v.status} ${v.json?.error?.code}`);
  }

  const g2 = await mint("solomon-drill-revoked", ["github.repo.read", "lightspeed.submit"]);
  const rev = await call(`${BASE}/v1/mcp/grants/revoke`, INGEST, { grant_id: g2.json?.claims?.gid, reason: "solomon denial drill" });
  check("revocation-recorded", rev.status === 200 && rev.json?.ok === true, `revoke -> ${rev.status}`);
  const afterRev = await rpc(g2.json.grant, "github.repo.read", { repo: "chidionyema/idp" });
  check("mcp-revoked", afterRev.status === 401 && /REVOKED/i.test(JSON.stringify(afterRev.json)), `/v1/mcp after revoke -> ${afterRev.status}`);

  const body = { repo: "evil/x", target_branch: "main", actor_role: "coder" };
  const lsOop = await door(grant, "/v1/submissions", body);
  check("lightspeed-out-of-prefix", lsOop.status === 403 && /SOLOMON_DENIED/.test(JSON.stringify(lsOop.json)), `LightSpeed /v1/submissions evil/x -> ${lsOop.status}`);
  const lsRev = await door(g2.json.grant, "/v1/submissions", { ...body, repo: "chidionyema/idp" });
  check("lightspeed-revoked", lsRev.status === 401, `LightSpeed /v1/submissions revoked grant -> ${lsRev.status}`);
  const lsCustody = await door(grant, "/v1/custody/prompt", { repo: "chidionyema/idp" });
  check("lightspeed-missing-tool", denied(lsCustody) && lsCustody.status !== 200, `LightSpeed /v1/custody/prompt without lightspeed.custody -> ${lsCustody.status}`);
  if (vend.status === 201) {
    const lsV = await door(vend.json.grant, "/v1/submissions", { ...body, repo: "chidionyema/idp" });
    check("lightspeed-vendor-named", lsV.status === 403 || lsV.status === 401, `LightSpeed /v1/submissions as a vendor-named principal -> ${lsV.status}`);
  }
  const nogrant = await door("mtg1_forged.AAAA", "/v1/submissions", { ...body, repo: "chidionyema/idp" });
  check("lightspeed-forged", nogrant.status === 401, `LightSpeed /v1/submissions forged grant -> ${nogrant.status}`);

  const failed = out.filter((c) => !c.ok);
  console.log(`${failed.length ? "FAIL" : "ok  "}    solomon-denial  ${out.length - failed.length}/${out.length} checks passed`);
  return failed.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then((c) => process.exit(c), (e) => { console.log(`BLIND   solomon-denial  ${String(e?.message ?? e).slice(0, 200)}`); process.exit(2); });
