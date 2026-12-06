// TurnCustodyDO -- every AI Studio and Gemini Web turn lands in private custody (idp#9260).
//
// The founder's rule: AI Studio and Gemini Web turns hold private estate architecture, so their
// raw text never enters the public idp repository. The lifeboat edge receives each turn from the
// browser and hands it here; this object writes it, content-addressed, into the PRIVATE
// chidionyema/gemini-sync repository under custody/streams/<surface>/, and only then is the turn
// called kept.
//
//   accept   the envelope is validated and written to durable storage BEFORE it is acknowledged,
//            so a GitHub outage queues a turn and never loses one
//   commit   the turn is written with the estate's GitHub App (contents: write on gemini-sync);
//            a path that already exists is the same turn again (content-addressed), not an error
//   recover  the edge's one-minute clock retries anything still queued
//   witness  every change posts the sync:turn-custody heartbeat, so the founder surface shows
//            committed / queued / failed in real time
//
// Idempotency: key = SHA-256(surface | thread_id | turn_idx | part | payload_sha). The same turn
// sent twice -- by a retry, a second tab, or the DOM observer and the fetch tee together -- is
// one record and one file.

import { signGithubAppJwt } from "../../lightspeed-promoter/src/github.ts";

export const TURN_SCHEMA = "MERIDIAN-TURN-V1";
export const SURFACES = Object.freeze(["aistudio", "gemini-web"]);
export const CUSTODY_REPO_DEFAULT = "chidionyema/gemini-sync";
export const CUSTODY_ROOT = "custody/streams";
export const MAX_TEXT_BYTES = 1_000_000;
export const MAX_FILES = 32;
export const MAX_ENVELOPE_BYTES = 1_900_000;
export const TICK_BATCH = 20;
const PENDING = "turn:pending:";
const DONE = "turn:done:";
const STATS = "turn:stats";
const API = "https://api.github.com";
const HEX64 = /^[0-9a-f]{64}$/;
const THREAD_RE = /^[A-Za-z0-9._-]{1,96}$/;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function sha256Hex(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function idempotencyKey({ surface, thread_id, turn_idx, part = 0, payload_sha }) {
  return sha256Hex(`${surface}|${thread_id}|${turn_idx}|${part}|${payload_sha}`);
}

/** Validates a browser-relayed turn. Returns {ok, turn} or {ok:false, error}; never throws. */
export async function normalizeTurn(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== "object") return { ok: false, error: "TURN_NOT_OBJECT" };
  if (raw.schema !== TURN_SCHEMA) return { ok: false, error: "TURN_SCHEMA" };
  if (!SURFACES.includes(raw.surface)) return { ok: false, error: "TURN_SURFACE" };
  const thread = String(raw.thread_id ?? "").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 96) || "unthreaded";
  if (!THREAD_RE.test(thread)) return { ok: false, error: "TURN_THREAD" };
  const turnIdx = Number(raw.turn_idx);
  const part = Number(raw.part ?? 0);
  const parts = Number(raw.parts ?? 1);
  if (!Number.isSafeInteger(turnIdx) || turnIdx < 0) return { ok: false, error: "TURN_INDEX" };
  if (!Number.isSafeInteger(parts) || parts < 1 || parts > 64 || !Number.isSafeInteger(part) || part < 0 || part >= parts) {
    return { ok: false, error: "TURN_PART" };
  }
  const text = typeof raw.text === "string" ? raw.text : "";
  if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES) return { ok: false, error: "TURN_TEXT_TOO_LARGE" };
  const files = Array.isArray(raw.files) ? raw.files : [];
  if (files.length > MAX_FILES) return { ok: false, error: "TURN_FILE_COUNT" };
  const keptFiles = [];
  for (const f of files) {
    if (typeof f?.path !== "string" || f.path.length > 240 || typeof f.content_b64 !== "string") {
      return { ok: false, error: "TURN_FILE_SHAPE" };
    }
    let bytes;
    try { bytes = b64ToBytes(f.content_b64); } catch { return { ok: false, error: "TURN_FILE_BASE64" }; }
    const sha = await sha256Hex(bytes);
    if (f.sha256 !== sha || f.bytes !== bytes.length) return { ok: false, error: "TURN_FILE_DIGEST" };
    keptFiles.push({ path: f.path, sha256: sha, bytes: bytes.length, content_b64: f.content_b64 });
  }
  if (!text && keptFiles.length === 0) return { ok: false, error: "TURN_EMPTY" };
  const payloadSha = await sha256Hex(JSON.stringify({ text, files: keptFiles.map((f) => [f.path, f.sha256]) }));
  if (raw.payload_sha !== undefined && raw.payload_sha !== payloadSha) return { ok: false, error: "TURN_PAYLOAD_DIGEST" };
  const key = await idempotencyKey({ surface: raw.surface, thread_id: thread, turn_idx: turnIdx, part, payload_sha: payloadSha });
  if (raw.idempotency_key !== undefined && raw.idempotency_key !== key) return { ok: false, error: "TURN_IDEMPOTENCY_KEY" };
  const captured = Date.parse(raw.captured_at ?? "");
  const turn = {
    schema: TURN_SCHEMA,
    surface: raw.surface,
    thread_id: thread,
    turn_idx: turnIdx,
    part,
    parts,
    payload_sha: payloadSha,
    idempotency_key: key,
    captured_at: new Date(Number.isFinite(captured) ? captured : nowMs).toISOString(),
    received_at: new Date(nowMs).toISOString(),
    page_url: typeof raw.page_url === "string" ? raw.page_url.slice(0, 400) : null,
    text,
    files: keptFiles,
  };
  if (JSON.stringify(turn).length > MAX_ENVELOPE_BYTES) return { ok: false, error: "TURN_TOO_LARGE" };
  return { ok: true, turn };
}

export function custodyPath(turn) {
  const day = turn.captured_at.slice(0, 10);
  return `${CUSTODY_ROOT}/${turn.surface}/${day}/${turn.thread_id}/` +
    `${String(turn.turn_idx).padStart(5, "0")}-p${turn.part}-${turn.idempotency_key.slice(0, 16)}.json`;
}

const ghHeaders = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "estate-turn-custody",
});

/** put(path, text, message) -> "CREATED" | "EXISTS"; throws on any other answer. Null if unprovisioned. */
export function githubContentsWriter({ repo, appId, privateKeyPem, fetchImpl = (u, i) => fetch(u, i), now = Date.now }) {
  if (!repo || !appId || !privateKeyPem) return null;
  let cached = null;
  let installationId = null;
  async function token() {
    const t = now();
    if (cached && cached.expiresAt - t > 5 * 60 * 1000) return cached.token;
    const jwt = await signGithubAppJwt(String(appId), privateKeyPem, Math.floor(t / 1000));
    if (installationId === null) {
      const r = await fetchImpl(`${API}/repos/${repo}/installation`, { headers: ghHeaders(jwt) });
      if (!r.ok) throw new Error(`installation lookup HTTP ${r.status}`);
      installationId = (await r.json()).id;
      if (typeof installationId !== "number") throw new Error("installation id missing");
    }
    const r = await fetchImpl(`${API}/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: { ...ghHeaders(jwt), "Content-Type": "application/json" },
      body: JSON.stringify({ repositories: [repo.split("/")[1]], permissions: { contents: "write" } }),
    });
    if (!r.ok) throw new Error(`token mint HTTP ${r.status}`);
    const d = await r.json();
    if (!d.token) throw new Error("token missing");
    const exp = Date.parse(d.expires_at ?? "");
    cached = { token: d.token, expiresAt: Number.isFinite(exp) ? exp : t + 50 * 60 * 1000 };
    return cached.token;
  }
  return async function put(path, text, message) {
    const enc = path.split("/").map(encodeURIComponent).join("/");
    const r = await fetchImpl(`${API}/repos/${repo}/contents/${enc}`, {
      method: "PUT",
      headers: { ...ghHeaders(await token()), "Content-Type": "application/json" },
      body: JSON.stringify({ message, content: bytesToB64(new TextEncoder().encode(text)) }),
    });
    if (r.status === 201 || r.status === 200) return "CREATED";
    // A path that exists is this same content-addressed turn, already kept.
    if (r.status === 422) return "EXISTS";
    if (r.status === 409) throw new Error("GITHUB_CONFLICT_RETRY");
    throw new Error(`contents HTTP ${r.status}`);
  };
}

function emptyStats() {
  return { committed: 0, deduped: 0, queued: 0, failed_attempts: 0, by_surface: {}, last_committed_at: null, last_path: null, last_error: null, last_error_at: null };
}

export class TurnCustodyDO {
  constructor(state, env) {
    this.state = state;
    this.env = env || {};
    this.now = this.env.__now ?? Date.now;
    this.writer = this.env.__writer !== undefined ? this.env.__writer : githubContentsWriter({
      repo: this.env.TURN_CUSTODY_REPO || CUSTODY_REPO_DEFAULT,
      appId: this.env.FLEET_GH_APP_ID,
      privateKeyPem: this.env.FLEET_GH_APP_PEM,
    });
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/turn" && request.method === "POST") return await this.accept(await request.json());
      if (pathname === "/tick" && request.method === "POST") return json(await this.tick());
      if (pathname === "/stats" && request.method === "GET") return json(await this.stats());
    } catch (e) {
      return json({ error: `bad request: ${e.message}` }, 400);
    }
    return json({ error: "not found" }, 404);
  }

  async stats() {
    const s = (await this.state.storage.get(STATS)) ?? emptyStats();
    const pending = await this.state.storage.list({ prefix: PENDING });
    return { ...s, queued: pending.size, repo: this.env.TURN_CUSTODY_REPO || CUSTODY_REPO_DEFAULT, writer: this.writer ? "PROVISIONED" : "UNPROVISIONED" };
  }

  async accept(raw) {
    const res = await normalizeTurn(raw, this.now());
    if (!res.ok) return json({ ok: false, error: res.error }, 422);
    const turn = res.turn;
    const path = custodyPath(turn);
    const done = await this.state.storage.get(DONE + turn.idempotency_key);
    if (done) return json({ ok: true, custody: "KEPT", deduped: true, path: done.path, idempotency_key: turn.idempotency_key });
    // Durable before acknowledgement: from here on the turn survives a GitHub outage or an eviction.
    await this.state.storage.put(PENDING + turn.idempotency_key, { path, turn, attempts: 0, first_seen: this.now() });
    const outcome = await this.commitOne(turn.idempotency_key);
    await this.beat();
    return json({ ok: true, custody: outcome.state, deduped: outcome.state === "KEPT" && outcome.existed === true, path, idempotency_key: turn.idempotency_key, error: outcome.error ?? null }, outcome.state === "KEPT" ? 200 : 202);
  }

  async commitOne(key) {
    const rec = await this.state.storage.get(PENDING + key);
    if (!rec) return { state: "KEPT" };
    const s = (await this.state.storage.get(STATS)) ?? emptyStats();
    if (!this.writer) {
      s.last_error = "WRITER_UNPROVISIONED: FLEET_GH_APP_ID / FLEET_GH_APP_PEM absent";
      s.last_error_at = new Date(this.now()).toISOString();
      await this.state.storage.put(STATS, s);
      return { state: "QUEUED", error: s.last_error };
    }
    try {
      const t = rec.turn;
      const answer = await this.writer(rec.path, JSON.stringify(t, null, 1) + "\n",
        `custody(${t.surface}): turn ${t.turn_idx} of ${t.thread_id} [${t.idempotency_key.slice(0, 12)}]`);
      await this.state.storage.put(DONE + key, { path: rec.path, at: this.now(), answer });
      await this.state.storage.delete(PENDING + key);
      if (answer === "EXISTS") s.deduped += 1;
      else s.committed += 1;
      s.by_surface[t.surface] = (s.by_surface[t.surface] ?? 0) + (answer === "EXISTS" ? 0 : 1);
      s.last_committed_at = new Date(this.now()).toISOString();
      s.last_path = rec.path;
      await this.state.storage.put(STATS, s);
      return { state: "KEPT", existed: answer === "EXISTS" };
    } catch (e) {
      rec.attempts += 1;
      rec.last_error = String(e?.message || e).slice(0, 200);
      await this.state.storage.put(PENDING + key, rec);
      s.failed_attempts += 1;
      s.last_error = rec.last_error;
      s.last_error_at = new Date(this.now()).toISOString();
      await this.state.storage.put(STATS, s);
      return { state: "QUEUED", error: rec.last_error };
    }
  }

  /** The edge clock: retry everything still queued, oldest key first, a bounded batch per minute. */
  async tick() {
    const pending = await this.state.storage.list({ prefix: PENDING });
    let kept = 0;
    let still = 0;
    for (const [k] of [...pending].slice(0, TICK_BATCH)) {
      const r = await this.commitOne(k.slice(PENDING.length));
      if (r.state === "KEPT") kept += 1;
      else still += 1;
    }
    if (pending.size > 0) await this.beat();
    return { kept, still_queued: still + Math.max(0, pending.size - TICK_BATCH) };
  }

  /** sync:turn-custody on the founder surface: committed, queued, last error -- in real time. */
  async beat() {
    const live = this.env.LIVE_STATE;
    if (!live) return;
    const s = await this.stats();
    const healthy = s.writer === "PROVISIONED" && s.queued === 0;
    const hb = {
      entity_id: "sync:turn-custody",
      tempo_kind: healthy ? "heartbeat" : "anomaly",
      verdict: healthy ? "KEPT" : (s.writer === "PROVISIONED" ? "QUEUED" : "UNPROVISIONED"),
      exit_code: healthy ? 0 : 1,
      source: "turn-custody",
      device_ts: this.now(),
      interval_s: 300,
      metrics: {
        committed: s.committed, deduped: s.deduped, queued: s.queued, failed_attempts: s.failed_attempts,
        by_surface: s.by_surface, last_committed_at: s.last_committed_at, last_path: s.last_path,
        last_error: s.last_error, last_error_at: s.last_error_at, repo: s.repo,
      },
    };
    try {
      const stub = live.get(live.idFromName("estate"));
      await stub.fetch(new Request("https://live-state/heartbeats", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(hb),
      }));
    } catch { /* the witness never blocks custody */ }
  }
}
