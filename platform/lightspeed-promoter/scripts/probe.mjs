// Probe the DEPLOYED LightSpeed worker (#8986).
// "Operating" means reading the deployed commit, mode, and target branch back over HTTPS
// and proving all authenticated endpoints refuse anonymous callers (401). Never fails open.
const url = (process.env.PROMOTER_URL ?? "https://lightspeed.meridianlabs.cloud").replace(/\/$/, "");
const expectSha = process.env.EXPECT_SHA ?? "";
const expectMode = process.env.EXPECT_MODE ?? "production";
const expectBranch = process.env.EXPECT_TARGET_BRANCH ?? (expectMode === "production" ? "main" : "canary/lightspeed");
const expectGithubAuth = process.env.EXPECT_GITHUB_AUTH ?? "";
const fails = [];

const health = await fetch(`${url}/health`).catch((e) => ({ status: 0, text: async () => String(e) }));
let body = {};
try { body = JSON.parse(await health.text()); } catch { /* judged below */ }
if (health.status !== 200) fails.push(`/health status ${health.status}, want 200`);
if (body.service !== "lightspeed-promoter") fails.push(`service ${JSON.stringify(body.service)}`);
if (body.mode !== expectMode) fails.push(`mode ${JSON.stringify(body.mode)}, want ${expectMode}`);
if (expectMode === "production") {
  if (body.target_branch !== "main") fails.push(`target_branch ${JSON.stringify(body.target_branch)}, want main`);
} else if (expectMode === "canary") {
  if (!String(body.target_branch ?? "").startsWith("canary/")) fails.push(`target_branch ${JSON.stringify(body.target_branch)} is not canary/*`);
} else if (expectBranch && body.target_branch !== expectBranch) {
  fails.push(`target_branch ${JSON.stringify(body.target_branch)}, want ${expectBranch}`);
}
if (expectSha && body.commit_sha !== expectSha) fails.push(`commit_sha ${body.commit_sha}, want ${expectSha}`);
if (expectGithubAuth && body.github_auth !== expectGithubAuth) {
  fails.push(`github_auth ${JSON.stringify(body.github_auth)}, want ${expectGithubAuth}`);
}

for (const path of ["/admit", "/promote"]) {
  const r = await fetch(`${url}${path}`, { method: "POST", body: "{}" }).catch(() => ({ status: 0 }));
  if (r.status !== 401) fails.push(`anonymous POST ${path} answered ${r.status}, want 401`);
}
const wh = await fetch(`${url}/webhook`, { method: "POST", body: "{}" }).catch(() => ({ status: 0 }));
if (wh.status !== 401) fails.push(`unsigned POST /webhook answered ${wh.status}, want 401`);

// The /v1 doors (I-9230): onboarding is public and must answer. A mutating door must never admit an
// anonymous call: 401 means Telegram is bound and the bearer gate holds; 503 means the founder's
// Telegram is not yet provisioned (fail closed). EXPECT_V1_READY=1, set by the release once it
// provisions the /v1 secrets, accepts only 401.
const v1Ready = process.env.EXPECT_V1_READY === "1";
const boot = await fetch(`${url}/v1/onboarding/bootstrap`).catch(() => ({ status: 0, json: async () => ({}) }));
const bootBody = boot.status === 200 ? await boot.json().catch(() => ({})) : {};
if (boot.status !== 200 || bootBody.protocol !== "GENESIS_SOVEREIGN_ONBOARDING_V1") {
  fails.push(`GET /v1/onboarding/bootstrap answered ${boot.status} protocol=${bootBody.protocol}, want 200 GENESIS_SOVEREIGN_ONBOARDING_V1`);
}
for (const path of ["/v1/custody/prompt", "/v1/submissions"]) {
  const r = await fetch(`${url}${path}`, { method: "POST", body: "{}" }).catch(() => ({ status: 0 }));
  const want = v1Ready ? [401] : [401, 503];
  if (!want.includes(r.status)) fails.push(`anonymous POST ${path} answered ${r.status}, want ${want.join(" or ")}`);
}

if (fails.length) {
  for (const f of fails) console.log(`FAIL    probe  ${f}`);
  process.exit(1);
}
console.log(`ok      probe  ${url} service=${body.service} mode=${body.mode} target=${body.target_branch} commit=${body.commit_sha} github_auth=${body.github_auth ?? "none"} anonymous /admit /promote /webhook all 401; /v1 onboarding 200, /v1 custody and submissions closed to anonymous (v1_ready=${v1Ready})`);
