import { fold, snapshotHash, eventProblem, keyOf } from "./fold.mjs";
import { CHALLENGE_TTL_MS, INVITE_TTL_MS, MAX_PASSKEYS, mintChallenge } from "./passkey-auth.mjs";
import {
  admitProvider,
  revokeProvider,
  createObligation,
  claimObligation,
  applyObligation,
  verifyObligation,
  recordCertification,
  listProviders,
  listObligations,
  getObligation,
  getDeliverySummary,
} from "./delivery-artery.mjs";
import {
  intakeInstruction,
  clarifyInstruction,
  verifyScenario,
  reportSurfaceCoverage,
  getInstructionCustodySummary,
} from "./instruction-custody.mjs";

const HEAD = "head";
const PREFIX = "k:";
const PASSKEYS_KEY = "passkeys:v1";
const CHALLENGE_PREFIX = "pk_ch:";
const INVITE_PREFIX = "pk_inv:";
const MAX_BATCH = 100;
const TICK_MS = 30_000; // a hibernating object still tells its readers when a producer has gone silent

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * One object holds the estate's live state. Storage keeps the latest event per key plus a head
 * counter: folding that is equal to folding the whole log, a fact test/fold.test.mjs asserts, so
 * the append-only log never has to grow without bound.
 */
export class EstateLiveStateDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/append" && request.method === "POST") return this.append(request);
    if (pathname === "/snapshot" && request.method === "GET") return json(await this.snapshot());
    if (pathname === "/ws") return this.upgrade(request);
    if (pathname === "/passkey/challenge" && request.method === "POST") return this.passkeyChallenge(request);
    if (pathname === "/passkey/consume" && request.method === "POST") return this.passkeyConsume(request);
    if (pathname === "/passkey/credentials" && request.method === "GET") return this.passkeyList();
    if (pathname === "/passkey/credentials" && request.method === "POST") return this.passkeyEnroll(request);
    if (pathname === "/passkey/sign-count" && request.method === "POST") return this.passkeySignCount(request);
    if (pathname === "/passkey/invite" && request.method === "POST") return this.passkeyInviteCreate(request);
    if (pathname === "/passkey/invite/check" && request.method === "POST") return this.passkeyInviteCheck(request);
    if (pathname === "/passkey/invite/consume" && request.method === "POST") return this.passkeyInviteConsume(request);
    if (pathname.startsWith("/delivery/")) return this.handleDelivery(request);
    if (pathname.startsWith("/instructions/")) return this.handleInstructions(request);
    return json({ error: "not found" }, 404);
  }

  async _mirrorInstructionSummary() {
    const summary = await getInstructionCustodySummary(this.state.storage, Date.now());
    const ev = {
      source: "instruction-custody",
      kind: "instruction-custody",
      subject: "summary",
      ts: Date.now(),
      interval_s: 3600,
      status: "DIRECT",
      value: {
        verdict: summary.verdict,
        estate_wide_certified: summary.estate_wide_certified,
        instructions_total: summary.instructions_total,
        instructions_verified: summary.instructions_verified,
        instructions_needing_clarification: summary.instructions_needing_clarification,
        scenarios_total: summary.scenarios_total,
        scenarios_verified: summary.scenarios_verified,
        missing_production_checks: summary.missing_production_checks,
        surfaces_enforced: summary.surfaces_enforced,
        surfaces_total: summary.surfaces_total,
        unresolved_source_coverage: summary.unresolved_source_coverage,
      },
      evidence: `instructions:${summary.instructions_total}:verified:${summary.scenarios_verified}/${summary.scenarios_total}`,
    };
    await this.state.storage.transaction(async (txn) => {
      const head = ((await txn.get(HEAD)) ?? 0) + 1;
      await txn.put(`${PREFIX}${keyOf(ev)}`, { ...ev, seq: head });
      await txn.put(HEAD, head);
    });
    await this.broadcast("event");
  }

  async handleInstructions(request) {
    const { pathname } = new URL(request.url);
    const method = request.method;
    const readJson = async () => {
      try {
        return { ok: true, body: await request.json() };
      } catch {
        return { ok: false, res: json({ error: "body is not JSON" }, 400) };
      }
    };

    if (pathname === "/instructions/summary" && method === "GET") {
      return json(await getInstructionCustodySummary(this.state.storage, Date.now()), 200);
    }
    if (pathname === "/instructions/intake" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await intakeInstruction(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    if (pathname === "/instructions/coverage" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await reportSurfaceCoverage(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    const clarifyMatch = pathname.match(/^\/instructions\/([^/]+)\/clarify$/);
    if (clarifyMatch && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await clarifyInstruction(
        this.state.storage,
        decodeURIComponent(clarifyMatch[1]),
        parsed.body,
        Date.now(),
      );
      if (out.status < 300) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    const verifyMatch = pathname.match(/^\/instructions\/([^/]+)\/scenarios\/([^/]+)\/verify$/);
    if (verifyMatch && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await verifyScenario(
        this.state.storage,
        decodeURIComponent(verifyMatch[1]),
        decodeURIComponent(verifyMatch[2]),
        parsed.body,
        Date.now(),
      );
      if (out.status < 300) await this._mirrorInstructionSummary();
      return json(out.body, out.status);
    }
    return json({ error: "not found" }, 404);
  }

  async _mirrorDeliverySummary() {
    const summary = await getDeliverySummary(this.state.storage, Date.now());
    const ev = {
      source: "delivery-artery",
      kind: "delivery",
      subject: "artery",
      ts: Date.now(),
      interval_s: 3600,
      status: "DIRECT",
      value: {
        verdict: summary.verdict,
        certified: summary.certified,
        obligations_total: summary.obligations_total,
        transport_ack_only_count: summary.transport_ack_only_count,
        operational_yield_verified_count: summary.operational_yield_verified_count,
        total_failovers: summary.total_failovers,
        total_replays: summary.total_replays,
        total_duplicate_suppressions: summary.total_duplicate_suppressions,
        providers_active: summary.providers.active,
        providers_revoked: summary.providers.revoked,
        stage_counts: summary.stage_counts,
        latest_run_id: summary.latest_certification?.run_id ?? null,
        latest_receipt_sha256: summary.latest_certification?.receipt_sha256 ?? null,
      },
      evidence: summary.latest_certification?.receipt_sha256 ?? "delivery-artery-live",
    };
    await this.state.storage.transaction(async (txn) => {
      const head = ((await txn.get(HEAD)) ?? 0) + 1;
      await txn.put(`${PREFIX}${keyOf(ev)}`, { ...ev, seq: head });
      await txn.put(HEAD, head);
    });
    await this.broadcast("event");
  }

  async handleDelivery(request) {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;
    const method = request.method;
    const readJson = async () => {
      try {
        return { ok: true, body: await request.json() };
      } catch {
        return { ok: false, res: json({ error: "body is not JSON" }, 400) };
      }
    };

    if (pathname === "/delivery/summary" && method === "GET") {
      return json(await getDeliverySummary(this.state.storage, Date.now()), 200);
    }
    if (pathname === "/delivery/providers" && method === "GET") {
      return json(await listProviders(this.state.storage), 200);
    }
    if (pathname === "/delivery/providers/admit" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await admitProvider(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorDeliverySummary();
      return json(out.body, out.status);
    }
    const revokeMatch = pathname.match(/^\/delivery\/providers\/([^/]+)\/revoke$/);
    if (revokeMatch && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await revokeProvider(
        this.state.storage,
        decodeURIComponent(revokeMatch[1]),
        parsed.body,
        Date.now(),
      );
      if (out.status < 300) await this._mirrorDeliverySummary();
      return json(out.body, out.status);
    }
    if (pathname === "/delivery/obligations" && method === "GET") {
      return json(
        await listObligations(this.state.storage, Object.fromEntries(searchParams.entries()), Date.now()),
        200,
      );
    }
    if (pathname === "/delivery/obligations" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await createObligation(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorDeliverySummary();
      return json(out.body, out.status);
    }
    const oblMatch = pathname.match(/^\/delivery\/obligations\/([^/]+)(?:\/(claim|apply|verify))?$/);
    if (oblMatch) {
      const oblId = decodeURIComponent(oblMatch[1]);
      const action = oblMatch[2] || "";
      if (!action && method === "GET") {
        const out = await getObligation(this.state.storage, oblId, Date.now());
        return json(out.body, out.status);
      }
      if (action && method === "POST") {
        const parsed = await readJson();
        if (!parsed.ok) return parsed.res;
        let out;
        if (action === "claim") out = await claimObligation(this.state.storage, oblId, parsed.body, Date.now());
        else if (action === "apply") out = await applyObligation(this.state.storage, oblId, parsed.body, Date.now());
        else if (action === "verify") out = await verifyObligation(this.state.storage, oblId, parsed.body, Date.now());
        if (out && out.status < 300) await this._mirrorDeliverySummary();
        return json(out.body, out.status);
      }
      return json({ error: "method not allowed" }, 405);
    }
    if (pathname === "/delivery/certifications" && method === "POST") {
      const parsed = await readJson();
      if (!parsed.ok) return parsed.res;
      const out = await recordCertification(this.state.storage, parsed.body, Date.now());
      if (out.status < 300) await this._mirrorDeliverySummary();
      return json(out.body, out.status);
    }
    return json({ error: "not found" }, 404);
  }

  async passkeyChallenge(request) {
    let body = {};
    try {
      body = await request.json();
    } catch {
      /* default kind */
    }
    const kind = body?.kind === "register" ? "register" : "login";
    const challenge = mintChallenge();
    const now = Date.now();
    const expiresAt = now + CHALLENGE_TTL_MS;
    await this.state.storage.put(`${CHALLENGE_PREFIX}${challenge}`, {
      challenge,
      kind,
      created_at: now,
      expires_at: expiresAt,
      consumed: false,
    });
    return json({ challenge, kind, expires_at: expiresAt }, 200);
  }

  async passkeyConsume(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "body is not JSON" }, 400);
    }
    const challenge = typeof body?.challenge === "string" ? body.challenge : "";
    const kind = body?.kind === "register" ? "register" : "login";
    if (!challenge) return json({ ok: false, error: "challenge required" }, 400);
    const key = `${CHALLENGE_PREFIX}${challenge}`;
    const now = Date.now();
    let result = { ok: false, error: "challenge invalid or expired" };
    await this.state.storage.transaction(async (txn) => {
      const rec = await txn.get(key);
      if (!rec || rec.consumed || rec.kind !== kind || typeof rec.expires_at !== "number" || rec.expires_at < now) {
        return;
      }
      if (typeof txn.delete === "function") {
        await txn.delete(key);
      } else {
        await txn.put(key, { ...rec, consumed: true });
      }
      result = { ok: true };
    });
    return json(result, result.ok ? 200 : 401);
  }

  async passkeyList() {
    const list = (await this.state.storage.get(PASSKEYS_KEY)) ?? [];
    return json({ credentials: Array.isArray(list) ? list : [] }, 200);
  }

  async passkeyEnroll(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const { credentialId, publicKeySpki, rpId, label } = body ?? {};
    if (typeof credentialId !== "string" || typeof publicKeySpki !== "string" || typeof rpId !== "string") {
      return json({ error: "credentialId, publicKeySpki, and rpId required" }, 400);
    }
    let outcome = null;
    await this.state.storage.transaction(async (txn) => {
      const list = (await txn.get(PASSKEYS_KEY)) ?? [];
      if (list.some((c) => c.credentialId === credentialId)) {
        outcome = { status: 409, body: { error: "credential already enrolled" } };
        return;
      }
      if (list.length >= MAX_PASSKEYS) {
        outcome = { status: 429, body: { error: `max ${MAX_PASSKEYS} founder passkeys enrolled` } };
        return;
      }
      const next = {
        credentialId,
        publicKeySpki,
        rpId,
        label: String(label ?? "Founder Passkey").slice(0, 80),
        signCount: 0,
        created_at: new Date().toISOString(),
        last_used_at: null,
      };
      list.push(next);
      await txn.put(PASSKEYS_KEY, list);
      outcome = { status: 201, body: { ok: true, credentialId, count: list.length } };
    });
    return json(outcome.body, outcome.status);
  }

  async passkeyInviteCreate(request) {
    let body = {};
    try { body = await request.json(); } catch { /* optional */ }
    const invite = mintChallenge();
    const now = Date.now();
    const expiresAt = now + INVITE_TTL_MS;
    await this.state.storage.put(`${INVITE_PREFIX}${invite}`, {
      invite,
      label: String(body?.label ?? "Founder Apple Passkey").slice(0, 80),
      created_at: now,
      expires_at: expiresAt,
      consumed: false,
    });
    return json({ invite, expires_at: expiresAt }, 201);
  }

  async passkeyInviteCheck(request) {
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "body is not JSON" }, 400); }
    const invite = typeof body?.invite === "string" ? body.invite.trim() : "";
    if (!invite) return json({ ok: false, error: "invite required" }, 400);
    const rec = await this.state.storage.get(`${INVITE_PREFIX}${invite}`);
    const now = Date.now();
    if (!rec || rec.consumed || typeof rec.expires_at !== "number" || rec.expires_at < now) {
      return json({ ok: false, error: "invite invalid or expired" }, 401);
    }
    return json({ ok: true, label: rec.label, expires_at: rec.expires_at }, 200);
  }

  async passkeyInviteConsume(request) {
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "body is not JSON" }, 400); }
    const invite = typeof body?.invite === "string" ? body.invite.trim() : "";
    if (!invite) return json({ ok: false, error: "invite required" }, 400);
    const key = `${INVITE_PREFIX}${invite}`;
    const now = Date.now();
    let result = { ok: false, error: "invite invalid or expired" };
    await this.state.storage.transaction(async (txn) => {
      const rec = await txn.get(key);
      if (!rec || rec.consumed || typeof rec.expires_at !== "number" || rec.expires_at < now) return;
      if (typeof txn.delete === "function") await txn.delete(key);
      else await txn.put(key, { ...rec, consumed: true });
      result = { ok: true, label: rec.label };
    });
    return json(result, result.ok ? 200 : 401);
  }

  async passkeySignCount(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const { credentialId, signCount } = body ?? {};
    if (typeof credentialId !== "string" || typeof signCount !== "number") {
      return json({ error: "credentialId and signCount required" }, 400);
    }
    await this.state.storage.transaction(async (txn) => {
      const list = (await txn.get(PASSKEYS_KEY)) ?? [];
      const idx = list.findIndex((c) => c.credentialId === credentialId);
      if (idx < 0) return;
      list[idx] = { ...list[idx], signCount, last_used_at: new Date().toISOString() };
      await txn.put(PASSKEYS_KEY, list);
    });
    return json({ ok: true }, 200);
  }

  async snapshot(now = Date.now()) {
    const stored = await this.state.storage.list({ prefix: PREFIX });
    const snap = fold([...stored.values()], now);
    return { ...snap, hash: await snapshotHash(snap) };
  }

  async append(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const events = Array.isArray(body) ? body : [body];
    if (events.length === 0 || events.length > MAX_BATCH) return json({ error: `send 1 to ${MAX_BATCH} events` }, 400);
    const now = Date.now();
    const staged = events.map((e) => (e && typeof e === "object" && e.ts === undefined ? { ...e, ts: now } : e));
    const refused = staged.map((e, i) => ({ i, problem: eventProblem(e) })).filter((r) => r.problem !== null);
    // All or nothing: a producer that sends one bad event learns it, and none of the batch half-lands.
    if (refused.length > 0) return json({ error: "events refused", refused }, 422);

    let head = 0;
    await this.state.storage.transaction(async (txn) => {
      head = (await txn.get(HEAD)) ?? 0;
      for (const e of staged) {
        head += 1;
        await txn.put(`${PREFIX}${keyOf(e)}`, { ...e, seq: head });
      }
      await txn.put(HEAD, head);
    });
    await this.broadcast("event");
    return json({ accepted: staged.length, seq: head });
  }

  async upgrade(request) {
    if (request.headers.get("Upgrade") !== "websocket") return json({ error: "expected a websocket upgrade" }, 426);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "snapshot", snapshot: await this.snapshot() }));
    await this.arm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async broadcast(type) {
    const sockets = this.state.getWebSockets();
    if (sockets.length === 0) return;
    const payload = JSON.stringify({ type, snapshot: await this.snapshot() });
    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch {
        /* a dead socket costs that socket, not the broadcast */
      }
    }
    await this.arm();
  }

  async arm() {
    if (this.state.getWebSockets().length > 0 && (await this.state.storage.getAlarm()) === null) {
      await this.state.storage.setAlarm(Date.now() + TICK_MS);
    }
  }

  async alarm() {
    await this.broadcast("tick");
  }

  async webSocketMessage(ws, message) {
    if (message === "ping") ws.send("pong");
  }

  async webSocketClose(ws) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
}
