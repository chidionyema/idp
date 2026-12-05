// Probe the DEPLOYED browser plane (idp#9315). "Operating" means, read back over HTTPS from the
// edge: the deployed commit; D1 schema and receipt signer ready; the browser ready from a real
// page load (not from the binding existing); and /v1/act refusing an anonymous caller with 401
// before any navigation; the founder's passkey mirrored from the one passkey authority
// (estate-live-state). Never fails open.
const url = (process.env.PLANE_URL ?? "https://browser-plane.meridianlabs.cloud").replace(/\/$/, "");
const expectSha = process.env.EXPECT_SHA ?? "";
const fails = [];

const h = await fetch(`${url}/healthz`).catch((e) => ({ status: 0, text: async () => String(e) }));
let body = {};
try { body = JSON.parse(await h.text()); } catch { /* judged below */ }
const c = body.checks ?? {};
if (h.status !== 200 || body.status !== "ok") fails.push(`/healthz ${h.status} status=${body.status}`);
if (body.service !== "meridian-browser-plane") fails.push(`/healthz service ${JSON.stringify(body.service)} (status ${h.status})`);
if (expectSha && body.commit !== expectSha) fails.push(`commit ${body.commit}, want ${expectSha}`);
for (const k of ["d1SchemaReady", "signerOk", "browserOk", "passkeyAuthorityOk", "passkeyConfigured"]) if (c[k] !== true) fails.push(`checks.${k}=${c[k]}`);

const anon = await fetch(`${url}/v1/act`, { method: "POST", body: "{}" }).catch(() => ({ status: 0, text: async () => "" }));
const anonBody = await anon.text();
if (anon.status !== 401 || !anonBody.includes("FC_BROWSER_CALLER_UNAUTHENTICATED")) fails.push(`/v1/act anonymous -> ${anon.status}, want 401`);

console.log(`browser-plane ${url} commit=${body.commit} status=${body.status} d1=${c.d1SchemaReady} signer=${c.signerOk} browser=${c.browserOk} passkeyAuthority=${c.passkeyAuthorityOk} passkeyConfigured=${c.passkeyConfigured} anon_act=${anon.status}`);
if (fails.length) {
  for (const f of fails) console.log(`FAIL    browser-plane  ${f}`);
  process.exit(1);
}
console.log("ok      browser-plane  deployed, browser executed at the edge, anonymous actuation refused");
