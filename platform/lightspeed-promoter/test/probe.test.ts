// Falsifiers for scripts/probe.mjs: production-authority & shadow probes must accept valid
// deployments and refuse every wrong mode, wrong branch, stale commit, or open endpoint.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";

interface Behaviour {
  health: { status: number; body: unknown };
  admit: number;
  promote: number;
  webhook: number;
  bootstrap?: number;
  v1Mutating?: number;
}

const GOOD_PROD: Behaviour = {
  health: {
    status: 200,
    body: { service: "lightspeed-promoter", mode: "production", target_branch: "main", commit_sha: "abc123" },
  },
  admit: 401,
  promote: 401,
  webhook: 401,
  bootstrap: 200,
  v1Mutating: 503,
};

async function runProbe(b: Behaviour, env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    if (req.method === "GET" && path === "/health") {
      res.writeHead(b.health.status, { "content-type": "application/json" });
      res.end(JSON.stringify(b.health.body));
      return;
    }
    if (req.method === "GET" && path === "/v1/onboarding/bootstrap") {
      const st = b.bootstrap ?? 404;
      res.writeHead(st, { "content-type": "application/json" });
      res.end(JSON.stringify(st === 200 ? { ok: true, protocol: "GENESIS_SOVEREIGN_ONBOARDING_V1" } : {}));
      return;
    }
    if (path === "/v1/custody/prompt" || path === "/v1/submissions") {
      res.writeHead(b.v1Mutating ?? 404);
      res.end("{}");
      return;
    }
    const status = path === "/admit" ? b.admit : path === "/promote" ? b.promote : path === "/webhook" ? b.webhook : 404;
    res.writeHead(status);
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    return await new Promise((resolve) => {
      const child = spawn(process.execPath, ["scripts/probe.mjs"], {
        env: { ...process.env, PROMOTER_URL: `http://127.0.0.1:${port}`, ...env },
      });
      let out = "";
      child.stdout.on("data", (d) => { out += String(d); });
      child.stderr.on("data", (d) => { out += String(d); });
      child.on("close", (code) => resolve({ code, out }));
    });
  } finally {
    server.close();
  }
}

test("P01 a correct production deployment on main passes the probe", async () => {
  const r = await runProbe(GOOD_PROD, { EXPECT_SHA: "abc123", EXPECT_MODE: "production" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^ok\s+probe/m);
});

test("P02 a worker stuck in shadow mode is refused while production is expected", async () => {
  const bad = { ...GOOD_PROD, health: { status: 200, body: { ...(GOOD_PROD.health.body as object), mode: "shadow" } } };
  const r = await runProbe(bad, { EXPECT_MODE: "production" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /mode "shadow", want production/);
});

test("P03 an /admit that answers an anonymous caller is refused", async () => {
  const r = await runProbe({ ...GOOD_PROD, admit: 200 });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /anonymous POST \/admit answered 200/);
});

test("P04 an unsigned webhook that is accepted is refused", async () => {
  const r = await runProbe({ ...GOOD_PROD, webhook: 200 });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /unsigned POST \/webhook answered 200/);
});

test("P05 a stale deployed commit is refused", async () => {
  const r = await runProbe(GOOD_PROD, { EXPECT_SHA: "different" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /commit_sha abc123, want different/);
});

test("P06 production mode pointed at canary/* instead of main is refused", async () => {
  const bad = { ...GOOD_PROD, health: { status: 200, body: { ...(GOOD_PROD.health.body as object), target_branch: "canary/lightspeed" } } };
  const r = await runProbe(bad, { EXPECT_MODE: "production" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /want main/);
});

test("P07 an unreadable health answer fails closed", async () => {
  const r = await runProbe({ ...GOOD_PROD, health: { status: 502, body: "bad gateway" } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\/health status 502/);
});

test("P08 EXPECT_GITHUB_AUTH refuses a production worker deployed without GitHub App authority", async () => {
  const noAuth = { ...GOOD_PROD, health: { status: 200, body: { ...(GOOD_PROD.health.body as object), github_auth: "none" } } };
  const bad = await runProbe(noAuth, { EXPECT_MODE: "production", EXPECT_GITHUB_AUTH: "app" });
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /github_auth "none", want app/);

  const withApp = { ...GOOD_PROD, health: { status: 200, body: { ...(GOOD_PROD.health.body as object), github_auth: "app" } } };
  const good = await runProbe(withApp, { EXPECT_MODE: "production", EXPECT_GITHUB_AUTH: "app" });
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /github_auth=app/);
});

test("P09 /v1: onboarding must answer, and a mutating door that admits an anonymous caller is refused", async () => {
  const noBoot = await runProbe({ ...GOOD_PROD, bootstrap: 404 }, { EXPECT_SHA: "abc123" });
  assert.equal(noBoot.code, 1, noBoot.out);
  assert.match(noBoot.out, /GET \/v1\/onboarding\/bootstrap answered 404/);
  const open = await runProbe({ ...GOOD_PROD, v1Mutating: 200 }, { EXPECT_SHA: "abc123" });
  assert.equal(open.code, 1, open.out);
  assert.match(open.out, /anonymous POST \/v1\/submissions answered 200, want 401 or 503/);
});

test("P10 EXPECT_V1_READY=1 accepts only 401: an unprovisioned Telegram (503) fails the release", async () => {
  const unprovisioned = await runProbe(GOOD_PROD, { EXPECT_SHA: "abc123", EXPECT_V1_READY: "1" });
  assert.equal(unprovisioned.code, 1, unprovisioned.out);
  assert.match(unprovisioned.out, /anonymous POST \/v1\/custody\/prompt answered 503, want 401$/m);
  const ready = await runProbe({ ...GOOD_PROD, v1Mutating: 401 }, { EXPECT_SHA: "abc123", EXPECT_V1_READY: "1" });
  assert.equal(ready.code, 0, ready.out);
});
