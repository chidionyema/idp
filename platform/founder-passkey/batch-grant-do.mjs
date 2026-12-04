/**
 * BatchGrantDO -- Atomic Single-Use 1..5 PR Temporary Approval Broker (#8068, #8336, #8986).
 *
 * Implements the estate's `mode: broker-applies` temporary-grant contract (docs/reference/policy/temporary-grants.md)
 * over the canonical `idp-founder-approval-v1` manifest (bin/idp-passkey-verify.mjs):
 *   - One Founder Passkey / Telegram tap mints ONE scoped batch grant covering 1..5 pinned {pr, head} targets.
 *   - Hard TTL ceiling: 60s <= ttl_seconds <= 600s (10 minutes max; refuses longer TTLs fail-closed).
 *   - Atomic single-use consumption inside a single Cloudflare Durable Object storage transaction:
 *     consuming a target immediately sets `consumed = true` and `revoked_at = now` so replay is
 *     mathematically impossible even inside the TTL window. When all targets are consumed, the entire
 *     batch grant is immediately marked `revoked = true`.
 *   - Zero standing credentials are ever minted or returned to any agent.
 */

const VERSION = "idp-founder-approval-v1";
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 600;
export const MANIFEST_VALID_MS = 24 * 60 * 60 * 1000;
const MAX_TARGETS = 5;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

async function sha256Bytes(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toB64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function validateBatchManifest(m) {
  if (!m || typeof m !== "object" || Array.isArray(m)) {
    throw new Error("INVALID_MANIFEST: must be an object");
  }
  if (m.version !== VERSION) {
    throw new Error("INVALID_MANIFEST: unsupported version");
  }
  const requestedMs = typeof m.requestedAt === "string" ? Date.parse(m.requestedAt) : NaN;
  if (!Number.isFinite(requestedMs) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(m.requestedAt)) {
    throw new Error("INVALID_MANIFEST: invalid requestedAt UTC timestamp");
  }
  if (!HEX40.test(String(m.baseSha ?? "")) || !HEX64.test(String(m.contentSha256 ?? ""))) {
    throw new Error("INVALID_MANIFEST: invalid baseSha or contentSha256");
  }
  if (typeof m.change !== "string" || !m.change.trim() || m.change.length > 250 || /[\r\n\x00-\x1f]/.test(m.change)) {
    throw new Error("INVALID_MANIFEST: invalid change summary");
  }
  if (!Array.isArray(m.targets) || m.targets.length < 1 || m.targets.length > MAX_TARGETS) {
    throw new Error(`INVALID_MANIFEST: targets count must be 1..${MAX_TARGETS}`);
  }
  const seen = new Set();
  for (const t of m.targets) {
    if (!t || typeof t !== "object" || !Number.isInteger(t.pr) || t.pr <= 0 || !HEX40.test(String(t.head ?? ""))) {
      throw new Error("INVALID_MANIFEST: invalid PR target");
    }
    if (seen.has(t.pr)) throw new Error("INVALID_MANIFEST: duplicate PR target");
    seen.add(t.pr);
  }
  const sorted = [...m.targets].sort((a, b) => a.pr - b.pr);
  if (!sorted.every((t, i) => t.pr === m.targets[i].pr)) {
    throw new Error("INVALID_MANIFEST: targets must be in canonical PR-number order");
  }
  return requestedMs;
}

export function canonicalApprovalPayload(m) {
  validateBatchManifest(m);
  return [
    VERSION,
    m.requestedAt,
    m.baseSha,
    m.contentSha256,
    m.change,
    ...m.targets.map((t) => `PR #${t.pr} @ ${t.head}`),
  ].join("\n");
}

export class BatchGrantDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  _nowMs() {
    if (typeof this.env?.__NOW_MS === "function") return this.env.__NOW_MS();
    return Date.now();
  }

  _authorizeBroker(request) {
    const expected = this.env?.BATCH_GRANT_BROKER_TOKEN;
    if (!expected) return { ok: true };
    const raw = String(request.headers.get("authorization") ?? "");
    if (!raw.startsWith("Bearer ") || raw.slice(7) !== expected) {
      return { ok: false, status: 401, error: "BROKER_UNAUTHORIZED" };
    }
    return { ok: true };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/healthz" && request.method === "GET") {
      return json({ ok: true, service: "batch-grant-do", version: VERSION });
    }
    const auth = this._authorizeBroker(request);
    if (!auth.ok) return json({ error: auth.error }, auth.status);

    if (pathname === "/grant/mint" && request.method === "POST") return this.mint(request);
    if (pathname === "/grant/consume" && request.method === "POST") return this.consume(request);
    if (pathname === "/grant/revoke" && request.method === "POST") return this.revoke(request);
    if (pathname === "/grant/status" && request.method === "GET") return this.status(url);
    return json({ error: "not found" }, 404);
  }

  async mint(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "INVALID_JSON" }, 400);
    }

    const manifest = body?.manifest;
    let requestedMs;
    try {
      requestedMs = validateBatchManifest(manifest);
    } catch (err) {
      return json({ error: err.message }, 422);
    }

    const ttlSeconds = Number(body?.ttl_seconds ?? MAX_TTL_SECONDS);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < MIN_TTL_SECONDS || ttlSeconds > MAX_TTL_SECONDS) {
      return json(
        {
          error: "TTL_OUT_OF_BOUNDS",
          min_ttl_seconds: MIN_TTL_SECONDS,
          max_ttl_seconds: MAX_TTL_SECONDS,
        },
        422,
      );
    }

    const enrollmentCommit = String(body?.enrollment_commit ?? "").trim();
    if (!HEX40.test(enrollmentCommit)) {
      return json({ error: "ENROLLMENT_COMMIT_REQUIRED" }, 422);
    }

    const nowMs = this._nowMs();
    // The link lives until the founder can tap it; the GRANT it mints still lives <= 600 s. A
    // manifest pins exact {pr, head} targets, so a late tap approves exactly what was asked and a
    // head that moved is not covered (idp#9211: a 10-minute link expired before he saw it).
    if (requestedMs > nowMs + 60_000 || nowMs - requestedMs > MANIFEST_VALID_MS) {
      return json({ error: "MANIFEST_TIMESTAMP_OUT_OF_WINDOW" }, 403);
    }

    const payload = canonicalApprovalPayload(manifest);
    const digestBytes = await sha256Bytes(payload);
    const payloadSha256 = toHex(digestBytes);
    const challengeB64url = toB64url(digestBytes);
    const agentQuadId = body?.agent_quad_id ? String(body.agent_quad_id).trim() : null;
    const grantId = `bg-${payloadSha256.slice(0, 16)}`;

    let outcome = null;
    await this.state.storage.transaction(async (txn) => {
      const challengeKey = `challenge:${challengeB64url}`;
      const existingChallenge = await txn.get(challengeKey);
      if (existingChallenge) {
        outcome = { status: 409, body: { error: "CHALLENGE_ALREADY_MINTED", grant_id: existingChallenge } };
        return;
      }

      const issuedAt = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + ttlSeconds * 1000;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const targets = {};
      for (const t of manifest.targets) {
        targets[String(t.pr)] = {
          pr: t.pr,
          head: t.head,
          consumed: false,
          consumed_at: null,
          revoked_at: null,
          receipt_sha256: null,
        };
      }
      const record = {
        grant_id: grantId,
        version: VERSION,
        mode: "broker-applies",
        challenge: challengeB64url,
        payload_sha256: payloadSha256,
        enrollment_commit: enrollmentCommit,
        agent_quad_id: agentQuadId,
        change: manifest.change,
        issued_at: issuedAt,
        expires_at: expiresAt,
        expires_at_ms: expiresAtMs,
        ttl_seconds: ttlSeconds,
        revoked: false,
        revoked_at: null,
        // The credential whose Face ID assertion minted this grant (set by the live-state worker
        // after verifyFounderSeal); a grant without it was not minted by the founder.
        sealed_by: body?.sealed_by ? String(body.sealed_by).slice(0, 256) : null,
        targets,
      };
      await txn.put(`grant:${grantId}`, record);
      await txn.put(challengeKey, grantId);
      // idp#9221: the control-primitive freeze asks "did the founder approve THIS head of THIS
      // pull request?" -- it knows the PR and its head, never the grant id.
      for (const t of manifest.targets) {
        await txn.put(`target:${t.pr}:${t.head}`, grantId);
        // Every grant for a PR, so the freeze can accept an approved head that main was merged into
        // since (the merge bot moves heads; a moved head that changed no control primitive is the
        // change the founder approved).
        const list = (await txn.get(`pr:${t.pr}`)) ?? [];
        if (!list.includes(grantId)) await txn.put(`pr:${t.pr}`, [...list, grantId].slice(-20));
      }
      outcome = { status: 201, body: { ok: true, grant: record } };
    });
    if (outcome?.status === 201 && outcome.body.grant.sealed_by) await this._announceSeal(outcome.body.grant);
    return json(outcome.body, outcome.status);
  }

  async consume(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "INVALID_JSON" }, 400);
    }

    const grantId = String(body?.grant_id ?? "").trim();
    const pr = Number(body?.pr);
    const head = String(body?.head ?? "").trim();
    const liveGithubHead = body?.live_github_head ? String(body.live_github_head).trim() : null;
    const expectedChallenge = body?.challenge ? String(body.challenge).trim() : null;
    const callerQuadId = body?.agent_quad_id ? String(body.agent_quad_id).trim() : null;

    if (!grantId || !Number.isInteger(pr) || pr <= 0 || !HEX40.test(head)) {
      return json({ error: "INVALID_CONSUME_REQUEST" }, 422);
    }
    if (liveGithubHead !== null && liveGithubHead !== head) {
      return json({ error: "LIVE_HEAD_MISMATCH", expected: head, live_github_head: liveGithubHead }, 403);
    }

    const nowMs = this._nowMs();
    const nowIso = new Date(nowMs).toISOString();
    let outcome = null;

    await this.state.storage.transaction(async (txn) => {
      const key = `grant:${grantId}`;
      const record = await txn.get(key);
      if (!record) {
        outcome = { status: 404, body: { error: "GRANT_NOT_FOUND", grant_id: grantId } };
        return;
      }
      if (record.revoked) {
        outcome = { status: 403, body: { error: "GRANT_REVOKED", grant_id: grantId, revoked_at: record.revoked_at } };
        return;
      }
      if (nowMs > record.expires_at_ms) {
        record.revoked = true;
        record.revoked_at = nowIso;
        await txn.put(key, record);
        outcome = { status: 403, body: { error: "GRANT_EXPIRED", grant_id: grantId, expires_at: record.expires_at } };
        return;
      }
      if (expectedChallenge && expectedChallenge !== record.challenge) {
        outcome = { status: 403, body: { error: "CHALLENGE_MISMATCH", grant_id: grantId } };
        return;
      }
      if (record.agent_quad_id && callerQuadId !== record.agent_quad_id) {
        outcome = {
          status: 403,
          body: { error: "GRANT_AGENT_MISMATCH", expected_quad_id: record.agent_quad_id, actual_quad_id: callerQuadId },
        };
        return;
      }
      const target = record.targets[String(pr)];
      if (!target || target.head !== head) {
        outcome = { status: 403, body: { error: "GRANT_TARGET_MISMATCH", grant_id: grantId, pr, head } };
        return;
      }
      if (target.consumed) {
        outcome = {
          status: 403,
          body: { error: "GRANT_ALREADY_CONSUMED", grant_id: grantId, pr, head, revoked_at: target.revoked_at },
        };
        return;
      }

      const receiptInput = `${grantId}:${record.challenge}:${pr}:${head}:${nowIso}:${callerQuadId ?? ""}`;
      const receiptSha256 = toHex(await sha256Bytes(receiptInput));
      target.consumed = true;
      target.consumed_at = nowIso;
      target.revoked_at = nowIso;
      target.receipt_sha256 = receiptSha256;

      const allConsumed = Object.values(record.targets).every((t) => t.consumed);
      if (allConsumed) {
        record.revoked = true;
        record.revoked_at = nowIso;
      }
      await txn.put(key, record);

      outcome = {
        status: 200,
        body: {
          ok: true,
          consumed: true,
          revoked_immediately: true,
          batch_fully_revoked: allConsumed,
          grant_id: grantId,
          pr,
          head,
          challenge: record.challenge,
          enrollment_commit: record.enrollment_commit,
          consumed_at: nowIso,
          revoked_at: nowIso,
          receipt_sha256: receiptSha256,
        },
      };
    });

    return json(outcome.body, outcome.status);
  }

  async revoke(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "INVALID_JSON" }, 400);
    }
    const grantId = String(body?.grant_id ?? "").trim();
    if (!grantId) return json({ error: "GRANT_ID_REQUIRED" }, 422);

    const nowIso = new Date(this._nowMs()).toISOString();
    let outcome = null;
    await this.state.storage.transaction(async (txn) => {
      const key = `grant:${grantId}`;
      const record = await txn.get(key);
      if (!record) {
        outcome = { status: 404, body: { error: "GRANT_NOT_FOUND", grant_id: grantId } };
        return;
      }
      record.revoked = true;
      record.revoked_at = record.revoked_at ?? nowIso;
      for (const t of Object.values(record.targets)) {
        if (!t.revoked_at) t.revoked_at = nowIso;
      }
      await txn.put(key, record);
      outcome = { status: 200, body: { ok: true, grant_id: grantId, revoked: true, revoked_at: record.revoked_at } };
    });
    return json(outcome.body, outcome.status);
  }

  /** idp#9221: the founder's tap re-runs the freeze on the heads it approved (repository_dispatch
   *  founder-sealed, handled by founder-sealed.yml). Best effort: a failed wake leaves the grant
   *  valid, and the next push or rerun of the PR finds it. */
  async _announceSeal(grant) {
    try {
      const dispatch =
        this.env?.__sealDispatch ??
        (this.env?.FLEET_GH_APP_ID && this.env?.FLEET_GH_APP_PEM
          ? (await import("../estate-live-state/src/github-dispatch.mjs")).githubDispatcher({
              repo: this.env?.FLEET_REPO ?? "chidionyema/idp",
              appId: this.env.FLEET_GH_APP_ID,
              privateKeyPem: this.env.FLEET_GH_APP_PEM,
            })
          : null);
      if (typeof dispatch !== "function") return;
      for (const t of Object.values(grant.targets)) {
        await dispatch("founder-sealed", { pr: t.pr, head: t.head, grant_id: grant.grant_id });
      }
    } catch (_) {
      /* the grant stands; the wake is a convenience */
    }
  }

  async status(url) {
    let grantId = String(url.searchParams.get("grant_id") ?? "").trim();
    const pr = Number(url.searchParams.get("pr"));
    const head = String(url.searchParams.get("head") ?? "").trim();
    if (!grantId && Number.isInteger(pr) && pr > 0 && !head) {
      const ids = (await this.state.storage.get(`pr:${pr}`)) ?? [];
      const grants = [];
      for (const id of ids) {
        const rec = await this.state.storage.get(`grant:${id}`);
        if (rec) grants.push(rec);
      }
      if (!grants.length) return json({ error: "NO_GRANT_FOR_PR", pr }, 404);
      return json({ ok: true, grants }, 200);
    }
    if (!grantId && Number.isInteger(pr) && pr > 0 && HEX40.test(head)) {
      grantId = String((await this.state.storage.get(`target:${pr}:${head}`)) ?? "");
      if (!grantId) return json({ error: "NO_GRANT_FOR_TARGET", pr, head }, 404);
    }
    if (!grantId) return json({ error: "GRANT_ID_REQUIRED" }, 422);
    const record = await this.state.storage.get(`grant:${grantId}`);
    if (!record) return json({ error: "GRANT_NOT_FOUND", grant_id: grantId }, 404);
    return json({ ok: true, grant: record }, 200);
  }
}
