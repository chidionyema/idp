import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireToken,
  checkCapacity,
  reconcileTokens,
  releaseToken,
} from "../bin/idp-cf-token-lease.mjs";

function makeMockCloudflare({ initialTokens = [], failDeleteIds = new Set(), ghostDeleteIds = new Set() } = {}) {
  const store = new Map(initialTokens.map((t) => [t.id, { ...t }]));
  let seq = 1;
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const u = new URL(url);
    if (method === "GET" && u.pathname.endsWith("/user/tokens")) {
      return new Response(
        JSON.stringify({
          success: true,
          result: [...store.values()],
          result_info: { page: 1, total_pages: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (method === "POST" && u.pathname.endsWith("/user/tokens")) {
      if (store.size >= 50) {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 12144, message: "Quota limit exceeded. You can create no more than 50 tokens" }],
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      const body = JSON.parse(init.body);
      const id = `tok_${String(seq++).padStart(8, "0")}`;
      const tok = {
        id,
        name: body.name,
        status: "active",
        expires_on: body.expires_on,
        issued_on: new Date().toISOString(),
      };
      store.set(id, tok);
      return new Response(
        JSON.stringify({ success: true, result: { id, value: `secret_${id}` } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const delMatch = u.pathname.match(/\/user\/tokens\/([^/]+)$/);
    if (method === "DELETE" && delMatch) {
      const id = delMatch[1];
      if (failDeleteIds.has(id)) {
        return new Response(
          JSON.stringify({ success: false, errors: [{ code: 1000, message: "injected delete failure" }] }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      if (!store.has(id)) {
        return new Response(JSON.stringify({ success: false, errors: [{ code: 7003, message: "not found" }] }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      if (!ghostDeleteIds.has(id)) {
        store.delete(id);
      }
      return new Response(JSON.stringify({ success: true, result: { id } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  };
  return { fetchImpl, store };
}

test("adversarial: crash after acquire + ordinary exhaustion preserves recovery reserve and reconciles autonomously", async () => {
  const nowMs = Date.parse("2026-12-03T18:00:00Z");
  const initialTokens = [];
  // 35 permanent/active tokens + 5 crashed expired release tokens = 40 (ordinary ceiling hit)
  for (let i = 0; i < 35; i += 1) {
    initialTokens.push({ id: `perm_${String(i).padStart(6, "0")}`, name: `standing-${i}`, status: "active" });
  }
  for (let i = 0; i < 5; i += 1) {
    initialTokens.push({
      id: `leak_${String(i).padStart(6, "0")}`,
      name: `estate-live-state-release ${1000 + i}`,
      status: "expired",
      expires_on: "2026-12-03T15:00:00Z",
    });
  }
  const mock = makeMockCloudflare({ initialTokens });

  // Before reconciliation, 40/50 blocks deploy but allows recovery reserve.
  assert.equal(checkCapacity({ currentCount: 40, role: "deploy" }).allowed, false);
  assert.equal(checkCapacity({ currentCount: 40, role: "recovery" }).allowed, true);

  // Acquiring a deploy lease automatically reconciles the 5 crashed expired tokens (40 -> 35) and succeeds.
  const tmp = mkdtempSync(join(tmpdir(), "cf-lease-"));
  const leaseFile = join(tmp, "lease.json");
  try {
    const acquired = await acquireToken({
      rootToken: "root-test",
      owner: "estate-live-state-release",
      runId: "99999",
      policies: [{ effect: "allow", resources: { "com.cloudflare.api.account.a": "*" }, permission_groups: [{ id: "g" }] }],
      ttlSeconds: 1800,
      role: "deploy",
      nowMs,
      leaseFile,
      fetchImpl: mock.fetchImpl,
    });
    assert.equal(acquired.lease.reclaimed_before_mint, 5);
    assert.equal(acquired.lease.count_before_mint, 35);
    const saved = JSON.parse(readFileSync(leaseFile, "utf8"));
    assert.equal(saved.id, acquired.lease.id);
    assert.equal(mock.store.size, 36);

    // Worker crashes before calling release -> token expires 2h later -> next reconcile reclaims it.
    const laterMs = nowMs + 3600 * 1000;
    const rec = await reconcileTokens({ rootToken: "root-test", nowMs: laterMs, fetchImpl: mock.fetchImpl });
    assert.equal(rec.reclaimed_count, 1);
    assert.equal(rec.count_after, 35);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("adversarial: ordinary deploy cannot breach recovery reserve even when 40 active tokens exist", async () => {
  const initialTokens = [];
  for (let i = 0; i < 40; i += 1) {
    initialTokens.push({ id: `act_${String(i).padStart(7, "0")}`, name: `active-${i}`, status: "active" });
  }
  const mock = makeMockCloudflare({ initialTokens });
  const policies = [{ effect: "allow", resources: { "com.cloudflare.api.account.a": "*" }, permission_groups: [{ id: "g" }] }];

  await assert.rejects(
    () => acquireToken({ rootToken: "root-test", owner: "router-edge-release", runId: "1", policies, role: "deploy", fetchImpl: mock.fetchImpl }),
    /CAPACITY_EXHAUSTED/,
  );

  // Emergency recovery draws cleanly from the 10-token reserve and confirms release.
  const recAcq = await acquireToken({
    rootToken: "root-test",
    owner: "router-recovery",
    runId: "emerg-1",
    policies,
    role: "recovery",
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(mock.store.size, 41);
  const rel = await releaseToken({ rootToken: "root-test", tokenId: recAcq.lease.id, fetchImpl: mock.fetchImpl });
  assert.equal(rel.reclaimed, true);
  assert.equal(rel.confirmed_absent, true);
  assert.equal(rel.count_after, 40);
});

test("adversarial: injected DELETE failure or ghost token fails closed (never silent WARN)", async () => {
  const failMock = makeMockCloudflare({
    initialTokens: [{ id: "tok_fail_0001", name: "public-sites-edge 1", status: "active" }],
    failDeleteIds: new Set(["tok_fail_0001"]),
  });
  await assert.rejects(
    () => releaseToken({ rootToken: "root-test", tokenId: "tok_fail_0001", fetchImpl: failMock.fetchImpl }),
    /RECLAMATION_DELETE_FAILED/,
  );

  const ghostMock = makeMockCloudflare({
    initialTokens: [{ id: "tok_ghost_001", name: "public-sites-edge 2", status: "active" }],
    ghostDeleteIds: new Set(["tok_ghost_001"]),
  });
  await assert.rejects(
    () => releaseToken({ rootToken: "root-test", tokenId: "tok_ghost_001", fetchImpl: ghostMock.fetchImpl }),
    /RECLAMATION_UNCONFIRMED/,
  );
});

test("adversarial: bounded acquisition refuses invalid owner, missing policies, or unbounded TTL", async () => {
  const mock = makeMockCloudflare();
  const policies = [{ effect: "allow", resources: { "com.cloudflare.api.account.a": "*" }, permission_groups: [{ id: "g" }] }];
  await assert.rejects(
    () => acquireToken({ rootToken: "root-test", owner: "bad owner!", runId: "1", policies, fetchImpl: mock.fetchImpl }),
    /INVALID_OWNER/,
  );
  await assert.rejects(
    () => acquireToken({ rootToken: "root-test", owner: "router-edge-release", runId: "1", policies, ttlSeconds: 86400, fetchImpl: mock.fetchImpl }),
    /TTL_OUT_OF_BOUNDS/,
  );
  await assert.rejects(
    () => acquireToken({ rootToken: "root-test", owner: "router-edge-release", runId: "1", policies: [], fetchImpl: mock.fetchImpl }),
    /POLICIES_REQUIRED/,
  );
});

// --- idp#9114 review defects, each with its falsifier (claude-forge takeover of #9126) ---------

const POLICIES = [{ effect: "allow", resources: { "com.cloudflare.api.account.a": "*" }, permission_groups: [{ id: "g" }] }];

test("ownership: an expired token the estate did not mint is never deleted", async () => {
  const mock = makeMockCloudflare({
    initialTokens: [
      { id: "foreign_000001", name: "founder laptop token", status: "expired", expires_on: "2026-01-01T00:00:00Z" },
      { id: "managed_00001", name: "estate-live-state-release 47097131512", status: "expired", expires_on: "2026-12-03T11:00:00Z" },
    ],
  });
  const rec = await reconcileTokens({ rootToken: "root-test", fetchImpl: mock.fetchImpl });
  assert.deepEqual(rec.reclaimed_ids, ["managed_00001"]);
  assert.ok(mock.store.has("foreign_000001"), "an unmanaged token must survive reconciliation");
});

test("atomic admission: two acquirers racing for the last ordinary slot never both keep a token", async () => {
  // 39 standing tokens: the deploy ceiling is 40, so exactly one slot is free. Both acquirers pass
  // the pre-check, both POST before either recounts (the interleaving a check-then-mint cannot see).
  const initialTokens = Array.from({ length: 39 }, (_, i) => ({ id: `std_${String(i).padStart(7, "0")}`, name: `standing-${i}`, status: "active" }));
  const mock = makeMockCloudflare({ initialTokens });
  let posted = 0;
  let release;
  const bothPosted = new Promise((r) => { release = r; });
  const gated = async (url, init = {}) => {
    const res = await mock.fetchImpl(url, init);
    if ((init.method || "GET").toUpperCase() === "POST") {
      posted += 1;
      if (posted === 2) release();
      await bothPosted;
    }
    return res;
  };
  const run = (id) => acquireToken({ rootToken: "root-test", owner: "estate-live-state-release", runId: id, policies: POLICIES, fetchImpl: gated });
  const results = await Promise.allSettled([run("race-a"), run("race-b")]);
  const kept = results.filter((r) => r.status === "fulfilled").length;
  assert.ok(kept <= 1, `at most one acquirer may keep the last slot, ${kept} kept`);
  for (const r of results.filter((x) => x.status === "rejected")) assert.match(r.reason.message, /CAPACITY_RACE_LOST/);
  assert.ok(mock.store.size <= 40, `store ${mock.store.size} must never end above the deploy ceiling`);
});

test("unknown outcome: a mint that times out after Cloudflare created the token is reconciled, not leaked", async () => {
  const mock = makeMockCloudflare();
  const lost = async (url, init = {}) => {
    const res = await mock.fetchImpl(url, init);
    if ((init.method || "GET").toUpperCase() === "POST") throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
    return res;
  };
  await assert.rejects(
    () => acquireToken({ rootToken: "root-test", owner: "lightspeed-promoter-release", runId: "77", policies: POLICIES, fetchImpl: lost }),
    /MINT_FAILED: NO_RESPONSE\(TimeoutError\); reconciled 1 orphan/,
  );
  assert.equal(mock.store.size, 0, "the token Cloudflare created must be gone");
});

test("unknown outcome: a 5xx after creation is reconciled the same way", async () => {
  const mock = makeMockCloudflare();
  const bad = async (url, init = {}) => {
    const res = await mock.fetchImpl(url, init);
    if ((init.method || "GET").toUpperCase() === "POST") return new Response("bad gateway", { status: 502 });
    return res;
  };
  await assert.rejects(
    () => acquireToken({ rootToken: "root-test", owner: "public-sites-edge", runId: "88", policies: POLICIES, fetchImpl: bad }),
    /MINT_FAILED: HTTP_502; reconciled 1 orphan/,
  );
  assert.equal(mock.store.size, 0);
});

test("a refused list is never read as a confirmed deletion", async () => {
  const mock = makeMockCloudflare({ initialTokens: [{ id: "tok_list_0001", name: "public-sites-edge 3", status: "active" }] });
  const listRefused = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    if (method === "GET" && new URL(url).pathname.endsWith("/user/tokens")) {
      return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status: 403 });
    }
    return mock.fetchImpl(url, init);
  };
  await assert.rejects(
    () => releaseToken({ rootToken: "root-test", tokenId: "tok_list_0001", fetchImpl: listRefused }),
    /LIST_TOKENS_FAILED/,
  );
});

test("every Cloudflare call carries a bounded timeout", async () => {
  const mock = makeMockCloudflare();
  const seen = [];
  const watch = async (url, init = {}) => { seen.push(init.signal); return mock.fetchImpl(url, init); };
  await reconcileTokens({ rootToken: "root-test", fetchImpl: watch });
  assert.ok(seen.length > 0 && seen.every((s) => s instanceof AbortSignal), "every request must carry an AbortSignal");
});
