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
