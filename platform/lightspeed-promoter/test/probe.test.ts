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
}

const GOOD_PROD: Behaviour = {
  health: {
    status: 200,
    body: { service: "lightspeed-promoter", mode: "production", target_branch: "main", commit_sha: "abc123" },
  },
  admit: 401,
  promote: 401,
  webhook: 401,
};

async function runProbe(b: Behaviour, env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    if (req.method === "GET" && path === "/health") {
      res.writeHead(b.health.status, { "content-type": "application/json" });
      res.end(JSON.stringify(b.health.body));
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
