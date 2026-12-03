#!/usr/bin/env node
// Canonical finite-resource lifecycle controller for Cloudflare User API Tokens (#9114).
//
// Conservation law:
//   R(t) = R(0) + A(t) - D(t),   0 <= R(t) <= R_max - R_reserve
//
// Properties enforced fail-closed:
//   1. Acquisition: bounded TTL (60s..7200s), explicit owner & run_id, global quota check.
//   2. Ownership: persistent lease record written immediately on acquire; managed prefix tagging.
//   3. Reclamation: DELETE /user/tokens/:id followed by independent GET verification (never WARN).
//   4. Crash recovery: reconcile sweeps expired/abandoned managed tokens and verifies count drop.
//   5. Recovery reserve: ordinary role=deploy stops at R_max - R_reserve (40/50); role=recovery
//      retains R_reserve (10) slots so emergency restoration never deadlocks on ordinary churn.

import { chmodSync, readFileSync, writeFileSync } from "node:fs";

export const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
export const DEFAULT_R_MAX = 50;
export const DEFAULT_R_RESERVE = 10;
export const MIN_TTL_SECONDS = 60;
export const MAX_TTL_SECONDS = 7200;
export const REQUEST_TIMEOUT_MS = 20_000;

export const MANAGED_PREFIXES = Object.freeze([
  "estate-live-state-release ",
  "lightspeed-promoter-release ",
  "router-edge-release ",
  "router-recovery ",
  "founder-passkey-deploy ",
  "bytesync-web-deploy ",
  "public-sites-edge ",
  "estate-zone-read ",
  "zone-bind ",
  "estate-cf-lease ",
]);

export function isManagedEphemeralName(name) {
  if (typeof name !== "string" || !name.trim()) return false;
  return MANAGED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isReclaimableToken(token, nowMs = Date.now(), staleAfterMs = 3 * 3600 * 1000) {
  if (!token || typeof token !== "object" || !token.id) return false;
  // Ownership first (idp#9114 review): an expired token that the estate did not mint -- a
  // person's own token, another tool's -- is not ours to delete, expired or not.
  if (!isManagedEphemeralName(token.name)) return false;
  const status = String(token.status || "").toLowerCase();
  if (status === "expired") return true;
  if (status === "disabled") return true;
  const expiresMs = token.expires_on ? Date.parse(token.expires_on) : NaN;
  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return true;
  const issuedMs = token.issued_on ? Date.parse(token.issued_on) : NaN;
  if (!Number.isFinite(expiresMs) && Number.isFinite(issuedMs) && nowMs - issuedMs >= staleAfterMs) {
    return true;
  }
  return false;
}

export function checkCapacity({ currentCount, role = "deploy", rMax = DEFAULT_R_MAX, rReserve = DEFAULT_R_RESERVE }) {
  if (!Number.isInteger(currentCount) || currentCount < 0) {
    throw new Error("INVALID_COUNT: currentCount must be a non-negative integer");
  }
  if (!Number.isInteger(rMax) || rMax < 2 || !Number.isInteger(rReserve) || rReserve < 1 || rReserve >= rMax) {
    throw new Error("INVALID_QUOTA_BOUNDS: require 1 <= rReserve < rMax");
  }
  if (role !== "deploy" && role !== "recovery") {
    throw new Error(`INVALID_ROLE: ${role} (expected deploy or recovery)`);
  }
  const ceiling = role === "recovery" ? rMax : rMax - rReserve;
  const allowed = currentCount < ceiling;
  return {
    allowed,
    role,
    current_count: currentCount,
    r_max: rMax,
    r_reserve: rReserve,
    effective_ceiling: ceiling,
    headroom: Math.max(0, ceiling - currentCount),
  };
}

async function cfRequest({ apiBase = DEFAULT_API_BASE, rootToken, method, path, body = null, fetchImpl = fetch }) {
  if (!rootToken || typeof rootToken !== "string") {
    throw new Error("BLIND_NO_ROOT_TOKEN: CLOUDFLARE_ROOT_TOKEN is required");
  }
  const headers = {
    authorization: `Bearer ${rootToken}`,
    "content-type": "application/json",
  };
  // Bounded: no Cloudflare call may hold a step past the estate's 100 s ceiling.
  const res = await fetchImpl(`${apiBase.replace(/\/+$/, "")}${path}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, ok: res.ok, body: parsed };
}

export async function listAllUserTokens({ apiBase = DEFAULT_API_BASE, rootToken, fetchImpl = fetch }) {
  const tokens = [];
  let page = 1;
  while (page <= 20) {
    const res = await cfRequest({
      apiBase,
      rootToken,
      method: "GET",
      path: `/user/tokens?per_page=50&page=${page}`,
      fetchImpl,
    });
    if (!res.ok || !res.body || res.body.success !== true || !Array.isArray(res.body.result)) {
      const detail = res.body?.errors ? JSON.stringify(res.body.errors) : `HTTP_${res.status}`;
      throw new Error(`LIST_TOKENS_FAILED: ${detail}`);
    }
    tokens.push(...res.body.result);
    const totalPages = Number(res.body?.result_info?.total_pages ?? 1);
    if (page >= totalPages || res.body.result.length === 0) break;
    page += 1;
  }
  return tokens;
}

export async function confirmTokenAbsent({ apiBase = DEFAULT_API_BASE, rootToken, tokenId, fetchImpl = fetch }) {
  const tokens = await listAllUserTokens({ apiBase, rootToken, fetchImpl });
  const stillPresent = tokens.some((t) => t && t.id === tokenId);
  return { absent: !stillPresent, count_after: tokens.length };
}

export async function releaseToken({ apiBase = DEFAULT_API_BASE, rootToken, tokenId, fetchImpl = fetch }) {
  if (!tokenId || typeof tokenId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(tokenId)) {
    throw new Error("INVALID_TOKEN_ID");
  }
  const del = await cfRequest({
    apiBase,
    rootToken,
    method: "DELETE",
    path: `/user/tokens/${tokenId}`,
    fetchImpl,
  });
  const deleteSucceeded = Boolean(del.ok && del.body && del.body.success === true);
  const notFound = del.status === 404;
  if (!deleteSucceeded && !notFound) {
    const detail = del.body?.errors ? JSON.stringify(del.body.errors) : `HTTP_${del.status}`;
    throw new Error(`RECLAMATION_DELETE_FAILED(${tokenId}): ${detail}`);
  }
  const check = await confirmTokenAbsent({ apiBase, rootToken, tokenId, fetchImpl });
  if (!check.absent) {
    throw new Error(`RECLAMATION_UNCONFIRMED(${tokenId}): token still listed after DELETE`);
  }
  return {
    ok: true,
    token_id: tokenId,
    reclaimed: true,
    confirmed_absent: true,
    count_after: check.count_after,
  };
}

export async function reconcileTokens({
  apiBase = DEFAULT_API_BASE,
  rootToken,
  nowMs = Date.now(),
  staleAfterMs = 3 * 3600 * 1000,
  dryRun = false,
  fetchImpl = fetch,
}) {
  const before = await listAllUserTokens({ apiBase, rootToken, fetchImpl });
  const candidates = before.filter((t) => isReclaimableToken(t, nowMs, staleAfterMs));
  const reclaimedIds = [];
  const failed = [];

  if (!dryRun) {
    for (const tok of candidates) {
      const del = await cfRequest({
        apiBase,
        rootToken,
        method: "DELETE",
        path: `/user/tokens/${tok.id}`,
        fetchImpl,
      });
      if ((del.ok && del.body && del.body.success === true) || del.status === 404) {
        reclaimedIds.push(tok.id);
      } else {
        failed.push({
          id: tok.id,
          name: tok.name || "",
          status: del.status,
          errors: del.body?.errors || null,
        });
      }
    }
  }

  const after = dryRun ? before : await listAllUserTokens({ apiBase, rootToken, fetchImpl });
  const afterIds = new Set(after.map((t) => t.id));
  const unconfirmed = reclaimedIds.filter((id) => afterIds.has(id));
  if (unconfirmed.length > 0) {
    throw new Error(`RECLAMATION_UNCONFIRMED: tokens still present after DELETE: ${unconfirmed.join(",")}`);
  }
  if (failed.length > 0) {
    throw new Error(`RECONCILE_PARTIAL_FAILURE: failed to delete ${failed.length} token(s): ${JSON.stringify(failed)}`);
  }

  return {
    ok: true,
    dry_run: dryRun,
    count_before: before.length,
    candidates: candidates.length,
    reclaimed_count: reclaimedIds.length,
    reclaimed_ids: reclaimedIds,
    count_after: after.length,
  };
}

/** Release every token carrying exactly this managed name; returns how many were released. */
export async function releaseByName({ apiBase = DEFAULT_API_BASE, rootToken, name, fetchImpl = fetch }) {
  if (!isManagedEphemeralName(name)) throw new Error("UNMANAGED_NAME");
  const tokens = await listAllUserTokens({ apiBase, rootToken, fetchImpl });
  let n = 0;
  for (const t of tokens.filter((x) => x && x.name === name)) {
    await releaseToken({ apiBase, rootToken, tokenId: t.id, fetchImpl });
    n += 1;
  }
  return n;
}

export async function acquireToken({
  apiBase = DEFAULT_API_BASE,
  rootToken,
  owner,
  runId,
  policies,
  ttlSeconds = 1800,
  role = "deploy",
  rMax = DEFAULT_R_MAX,
  rReserve = DEFAULT_R_RESERVE,
  nowMs = Date.now(),
  leaseFile = null,
  fetchImpl = fetch,
}) {
  if (!owner || typeof owner !== "string" || !/^[a-z0-9][a-z0-9-]{1,48}$/.test(owner)) {
    throw new Error("INVALID_OWNER: owner must match ^[a-z0-9][a-z0-9-]{1,48}$");
  }
  if (!runId || typeof runId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(runId)) {
    throw new Error("INVALID_RUN_ID");
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < MIN_TTL_SECONDS || ttlSeconds > MAX_TTL_SECONDS) {
    throw new Error(`TTL_OUT_OF_BOUNDS: require ${MIN_TTL_SECONDS}..${MAX_TTL_SECONDS}s`);
  }
  if (!Array.isArray(policies) || policies.length === 0) {
    throw new Error("POLICIES_REQUIRED");
  }

  // Step 1: Crash recovery first so abandoned tokens never starve valid runs.
  const rec = await reconcileTokens({ apiBase, rootToken, nowMs, fetchImpl });

  // Step 2: Global capacity + recovery-reserve check.
  const cap = checkCapacity({ currentCount: rec.count_after, role, rMax, rReserve });
  if (!cap.allowed) {
    throw new Error(
      `CAPACITY_EXHAUSTED(role=${role}, current=${cap.current_count}, ceiling=${cap.effective_ceiling}, r_max=${rMax}, r_reserve=${rReserve})`,
    );
  }

  // Step 3: Bounded mint with managed prefix so crash reconciliation always owns it.
  const expiresOn = new Date(nowMs + ttlSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const tokenName = `${owner} ${runId}`;
  const managedName = isManagedEphemeralName(tokenName) ? tokenName : `estate-cf-lease ${owner} ${runId}`;
  // An outcome we cannot read is charged, not forgotten: a timeout or a 5xx after Cloudflare
  // created the token would otherwise leak a slot. The name is unique per owner and run, so the
  // provider's own list finds it, and it is released before this fails.
  let created;
  try {
    created = await cfRequest({
      apiBase,
      rootToken,
      method: "POST",
      path: "/user/tokens",
      body: { name: managedName, expires_on: expiresOn, policies },
      fetchImpl,
    });
  } catch (err) {
    created = { status: 0, ok: false, body: null, error: err };
  }
  if (!created.ok || !created.body || created.body.success !== true || !created.body.result?.id || !created.body.result?.value) {
    const orphans = await releaseByName({ apiBase, rootToken, name: managedName, fetchImpl });
    const detail = created.body?.errors
      ? JSON.stringify(created.body.errors)
      : created.error
        ? `NO_RESPONSE(${created.error.name})`
        : `HTTP_${created.status}`;
    throw new Error(`MINT_FAILED: ${detail}; reconciled ${orphans} orphan(s) named "${managedName}"`);
  }

  // Admission is decided AFTER the mint, on the provider's own count (idp#9114 review: a check
  // followed by a mint is not atomic). Claim: no two acquirers can both keep a token past the
  // ceiling. Each one counts after its own mint. If B mints before A counts, A sees both and
  // releases; if B mints after A counts, B sees A's token and releases. Concurrent acquirers may
  // all release (fail closed, retry later); they can never all keep. Recovery is exempt from the
  // deploy ceiling but not from rMax.
  const after = await listAllUserTokens({ apiBase, rootToken, fetchImpl });
  const admit = checkCapacity({ currentCount: after.length - 1, role, rMax, rReserve });
  if (!admit.allowed) {
    await releaseToken({ apiBase, rootToken, tokenId: created.body.result.id, fetchImpl });
    throw new Error(
      `CAPACITY_RACE_LOST(role=${role}, count_after_mint=${after.length}, ceiling=${admit.effective_ceiling}): minted token released and confirmed absent`,
    );
  }

  const lease = {
    id: created.body.result.id,
    name: managedName,
    owner,
    run_id: runId,
    role,
    expires_on: expiresOn,
    acquired_at: new Date(nowMs).toISOString(),
    count_before_mint: rec.count_after,
    reclaimed_before_mint: rec.reclaimed_count,
  };

  if (leaseFile) {
    writeFileSync(leaseFile, JSON.stringify(lease, null, 2) + "\n", { mode: 0o600 });
    chmodSync(leaseFile, 0o600);
  }

  return { lease, token_value: created.body.result.value };
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

async function main() {
  const cmd = process.argv[2];
  const flags = parseFlags(process.argv.slice(3));
  const rootToken = process.env.CLOUDFLARE_ROOT_TOKEN || process.env.SEED_CLOUDFLARE_ROOT_TOKEN || "";
  const apiBase = process.env.CLOUDFLARE_API_URL || DEFAULT_API_BASE;
  const rMax = Number(flags["r-max"] ?? process.env.CF_TOKEN_R_MAX ?? DEFAULT_R_MAX);
  const rReserve = Number(flags["r-reserve"] ?? process.env.CF_TOKEN_R_RESERVE ?? DEFAULT_R_RESERVE);

  if (cmd === "reconcile") {
    const res = await reconcileTokens({ apiBase, rootToken, dryRun: Boolean(flags["dry-run"]) });
    const role = String(flags.role || "deploy");
    const cap = checkCapacity({ currentCount: res.count_after, role, rMax, rReserve });
    process.stdout.write(JSON.stringify({ ...res, capacity: cap }) + "\n");
    if (!cap.allowed) process.exit(1);
    return;
  }

  if (cmd === "release") {
    let tokenId = flags.id ? String(flags.id) : "";
    if (!tokenId && flags["lease-file"]) {
      const data = JSON.parse(readFileSync(String(flags["lease-file"]), "utf8"));
      tokenId = String(data.id || "");
    }
    const res = await releaseToken({ apiBase, rootToken, tokenId });
    process.stdout.write(JSON.stringify(res) + "\n");
    return;
  }

  if (cmd === "acquire") {
    const policies = JSON.parse(readFileSync(String(flags["policies-file"]), "utf8"));
    const { lease, token_value: tokenValue } = await acquireToken({
      apiBase,
      rootToken,
      owner: String(flags.owner || ""),
      runId: String(flags["run-id"] || process.env.GITHUB_RUN_ID || "local"),
      policies,
      ttlSeconds: Number(flags.ttl ?? 1800),
      role: String(flags.role || "deploy"),
      rMax,
      rReserve,
      leaseFile: flags["lease-file"] ? String(flags["lease-file"]) : null,
    });
    if (flags["token-out-file"]) {
      writeFileSync(String(flags["token-out-file"]), tokenValue, { mode: 0o600 });
      chmodSync(String(flags["token-out-file"]), 0o600);
    }
    // Never print the token value to stdout.
    process.stdout.write(JSON.stringify({ ok: true, lease }) + "\n");
    return;
  }

  process.stderr.write("Usage: idp-cf-token-lease.mjs <reconcile|acquire|release> [flags]\n");
  process.exit(2);
}

if (process.argv[1] && /idp-cf-token-lease\.mjs$/.test(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`FAIL    cf-token-lease  ${err.message}\n`);
    process.exit(err.message.startsWith("BLIND_") ? 2 : 1);
  });
}
