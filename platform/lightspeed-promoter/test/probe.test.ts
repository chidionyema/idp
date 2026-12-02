// Falsifiers for scripts/probe.mjs: the release's proof step must accept a correct deployment and
// refuse every wrong one. A probe that cannot fail proves nothing.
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

const GOOD: Behaviour = {
  health: {
    status: 200,
    body: { service: "lightspeed-promoter", mode: "shadow", target_branch: "canary/lightspeed", commit_sha: "abc123" },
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
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["scripts/probe.mjs"], {
        env: { ...process.env, PROMOTER_URL: `http://127.0.0.1:${port}`, ...env },
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });
  } finally {
    server.close();
  }
}

test("P01 a correct shadow deployment passes the probe", async () => {
  const r = await runProbe(GOOD, { EXPECT_SHA: "abc123" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^ok\s+probe/m);
});

test("P02 a worker in canary mode is refused while shadow is expected", async () => {
  const bad = { ...GOOD, health: { status: 200, body: { ...(GOOD.health.body as object), mode: "canary" } } };
  const r = await runProbe(bad);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /mode "canary", want shadow/);
});

test("P03 an /admit that answers an anonymous caller is refused", async () => {
  const r = await runProbe({ ...GOOD, admit: 200 });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /anonymous POST \/admit answered 200/);
});

test("P04 an unsigned webhook that is accepted is refused", async () => {
  const r = await runProbe({ ...GOOD, webhook: 200 });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /unsigned POST \/webhook answered 200/);
});

test("P05 a stale deployed commit is refused", async () => {
  const r = await runProbe(GOOD, { EXPECT_SHA: "different" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /commit_sha abc123, want different/);
});

test("P06 a target branch outside canary/ is refused", async () => {
  const bad = { ...GOOD, health: { status: 200, body: { ...(GOOD.health.body as object), target_branch: "main" } } };
  const r = await runProbe(bad);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is not canary\/\*/);
});

test("P07 an unreadable health answer fails closed", async () => {
  const r = await runProbe({ ...GOOD, health: { status: 502, body: "bad gateway" } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\/health status 502/);
});
