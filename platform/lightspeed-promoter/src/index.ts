// LIGHTSPEED promoter Worker (idp#8986). Event driven: GitHub webhooks and authenticated calls
// wake it; there is no cron and no polling. One Durable Object is the single writer.
//
// Routes
//   GET  /health    public: mode, target branch, commit sha
//   POST /webhook   GitHub push events, X-Hub-Signature-256 checked against WEBHOOK_SECRET
//   POST /admit     Bearer ADMIT_TOKEN   a verified candidate with its certificate
//   POST /promote   Bearer PROMOTE_TOKEN {candidate_id, promoter_id, seal?}
// Secrets, by name only, never in this file: VERIFIER_KEY, WEBHOOK_SECRET, ADMIT_TOKEN,
// PROMOTE_TOKEN, GITHUB_TOKEN (the lightspeed-promoter App installation token).

import type { Candidate } from "./core.ts";
import { hmacHex, safeEqual } from "./core.ts";
import { Engine, type State, type Store } from "./engine.ts";
import { handleEdgeDoor } from "./edge-doors.ts";
import { githubAppClient, githubClient } from "./github.ts";
import { handleSovereign, LightspeedBranchDO, type SovereignEnv } from "./sovereign.ts";
import { settle } from "./settle.ts";

export { LightspeedBranchDO };
import {
  type BatchRecord,
  emitWakes,
  parseWakeState,
  serializeWakeState,
  sweepEscalations,
  wakeMetrics,
} from "./wake.ts";

interface Env {
  PROMOTER: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } };
  MODE: string;
  TARGET_BRANCH: string;
  REPO: string;
  COMMIT_SHA: string;
  FOUNDER_PUBLIC_KEY_PEM: string;
  VERIFIER_KEY: string;
  WEBHOOK_SECRET: string;
  ADMIT_TOKEN: string;
  PROMOTE_TOKEN: string;
  GITHUB_TOKEN?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  UPSTREAM_MEMORY_URL?: string;
}

function githubAuthMode(env: Env): "token" | "app" | "none" {
  if (env.GITHUB_TOKEN) return "token";
  if (env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY) return "app";
  return "none";
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export async function webhookSignatureOk(secret: string, body: string, header: string | null): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  return safeEqual(`sha256=${await hmacHex(secret, body)}`, header);
}

function bearerOk(req: Request, expected: string): boolean {
  return !!expected && safeEqual(req.headers.get("Authorization") ?? "", `Bearer ${expected}`);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    // I-9220: the vendor-neutral /v1 doors (src/sovereign.ts); every earlier route is unchanged.
    if (new URL(req.url).pathname.startsWith("/v1/") && (env as unknown as SovereignEnv).LIGHTSPEED_BRANCH_DO) {
      const v1 = await handleSovereign(req, env as unknown as SovereignEnv);
      if (v1) return v1;
    }
    const doorRes = await handleEdgeDoor(req, env);
    if (doorRes) return doorRes;
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      return json(200, {
        service: "lightspeed-promoter",
        mode: env.MODE,
        target_branch: env.TARGET_BRANCH,
        commit_sha: env.COMMIT_SHA,
        github_auth: githubAuthMode(env),
      });
    }
    // #9284: is this delivery settled? Read-only; the verdict comes from production-proof marks that a
    // job other than LightSpeed wrote, so LightSpeed never certifies its own work.
    const delivery = /^\/delivery\/([0-9a-f]{40})$/.exec(url.pathname);
    if (req.method === "GET" && delivery) {
      if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) {
        return json(503, { sha: delivery[1], verdict: "BLIND", settled: false, why: "no GitHub App identity to read commit statuses" });
      }
      try {
        // The client's own door (Gh.request and the permissions scope, #9277/#9286): one GitHub
        // client in LightSpeed, a token scoped to statuses:read, promotion's token untouched.
        const gh = githubAppClient({
          repo: env.REPO,
          appId: env.GITHUB_APP_ID,
          privateKeyPem: env.GITHUB_APP_PRIVATE_KEY,
          permissions: { statuses: "read" },
        } as Parameters<typeof githubAppClient>[0]) as { request?: (path: string) => Promise<Response> };
        if (!gh.request) throw new Error("this LightSpeed build has no Gh.request door yet (#9286)");
        const r = await gh.request(`/commits/${delivery[1]}/status?per_page=100`);
        if (!r.ok) throw new Error(`commit status: HTTP ${r.status}`);
        const j = (await r.json()) as { statuses?: { context: string; state: string; description?: string }[] };
        return json(200, settle(delivery[1], j.statuses ?? []));
      } catch (e) {
        return json(502, { sha: delivery[1], verdict: "BLIND", settled: false, why: String((e as Error).message ?? e) });
      }
    }
    if (req.method === "GET" && url.pathname === "/wake/metrics") {
      if (!bearerOk(req, env.PROMOTE_TOKEN)) return json(401, { error: "unauthorized" });
      const stub = env.PROMOTER.get(env.PROMOTER.idFromName("lightspeed"));
      return stub.fetch(new Request(req.url, { method: "GET" }));
    }
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

    const body = await req.text();
    if (url.pathname === "/webhook") {
      if (!(await webhookSignatureOk(env.WEBHOOK_SECRET, body, req.headers.get("X-Hub-Signature-256")))) {
        return json(401, { error: "bad_signature" });
      }
    } else if (url.pathname === "/admit") {
      if (!bearerOk(req, env.ADMIT_TOKEN)) return json(401, { error: "unauthorized" });
    } else if (
      url.pathname === "/promote" ||
      url.pathname === "/wake/emit" ||
      url.pathname === "/wake/sweep"
    ) {
      if (!bearerOk(req, env.PROMOTE_TOKEN)) return json(401, { error: "unauthorized" });
    } else {
      return json(404, { error: "not_found" });
    }
    const stub = env.PROMOTER.get(env.PROMOTER.idFromName("lightspeed"));
    return stub.fetch(
      new Request(req.url, {
        method: "POST",
        body,
        headers: { "X-Delivery": req.headers.get("X-GitHub-Delivery") ?? "", "X-Event": req.headers.get("X-GitHub-Event") ?? "" },
      }),
    );
  },
};

// ---- Durable Object: the single writer ----------------------------------------------------

interface SqlCursor { toArray(): Record<string, unknown>[] }
interface DoState { storage: { sql: { exec(q: string, ...b: unknown[]): SqlCursor } } }

class SqlStore implements Store {
  private readonly sql: DoState["storage"]["sql"];
  constructor(state: DoState) {
    this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS candidates (id TEXT PRIMARY KEY, body TEXT NOT NULL, state TEXT NOT NULL, detail TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS burned_seals (nonce TEXT PRIMARY KEY, candidate_id TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  }
  getCandidate(id: string) {
    const r = this.sql.exec("SELECT body, state, detail FROM candidates WHERE id = ?", id).toArray()[0];
    return r ? { candidate: JSON.parse(String(r.body)) as Candidate, state: String(r.state) as State, detail: String(r.detail) } : null;
  }
  putCandidate(c: Candidate, state: State, detail: string) {
    this.sql.exec("INSERT INTO candidates (id, body, state, detail) VALUES (?, ?, ?, ?)", c.candidate_id, JSON.stringify(c), state, detail);
  }
  setState(id: string, state: State, detail: string) {
    this.sql.exec("UPDATE candidates SET state = ?, detail = ? WHERE id = ?", state, detail, id);
  }
  nonceBurned(nonce: string) {
    return this.sql.exec("SELECT 1 AS x FROM burned_seals WHERE nonce = ?", nonce).toArray().length > 0;
  }
  burnNonce(nonce: string, candidateId: string) {
    this.sql.exec("INSERT INTO burned_seals (nonce, candidate_id) VALUES (?, ?)", nonce, candidateId);
  }
  deliverySeen(id: string) {
    return !!id && this.sql.exec("SELECT 1 AS x FROM deliveries WHERE id = ?", id).toArray().length > 0;
  }
  markDelivery(id: string) {
    if (id) this.sql.exec("INSERT OR IGNORE INTO deliveries (id) VALUES (?)", id);
  }
  getMain() {
    const r = this.sql.exec("SELECT v FROM kv WHERE k = 'main'").toArray()[0];
    return r ? String(r.v) : null;
  }
  setMain(sha: string) {
    this.sql.exec("INSERT INTO kv (k, v) VALUES ('main', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", sha);
  }
  getKv(k: string): string | null {
    const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0];
    return r ? String(r.v) : null;
  }
  setKv(k: string, v: string) {
    this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }
}

export class PromoterDO {
  private readonly engine: Engine;
  private readonly store: SqlStore;
  constructor(state: DoState, env: Env) {
    const gh = env.GITHUB_TOKEN
      ? githubClient({ repo: env.REPO, token: env.GITHUB_TOKEN })
      : env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY
        ? githubAppClient({ repo: env.REPO, appId: env.GITHUB_APP_ID, privateKeyPem: env.GITHUB_APP_PRIVATE_KEY })
        : null;
    this.store = new SqlStore(state);
    this.engine = new Engine(
      { mode: env.MODE, targetBranch: env.TARGET_BRANCH, verifierKey: env.VERIFIER_KEY, founderPublicKeyPem: env.FOUNDER_PUBLIC_KEY_PEM },
      this.store,
      gh,
    );
  }
  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/wake/metrics" && req.method === "GET") {
      const ws = parseWakeState(this.store.getKv("wake_state"));
      return json(200, { watermark: ws.watermark, counters: ws.counters, metrics: wakeMetrics(ws) });
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(await req.text());
    } catch {
      return json(400, { error: "body_must_be_json" });
    }
    if (path === "/wake/emit") {
      const ws = parseWakeState(this.store.getKv("wake_state"));
      const history = Array.isArray(body.history) ? (body.history as BatchRecord[]) : [];
      const res = emitWakes(history, ws, {
        nowSec: typeof body.now_sec === "number" ? body.now_sec : undefined,
        partition: Array.isArray(body.partition) && body.partition.length === 2
          ? [Number(body.partition[0]), Number(body.partition[1])]
          : undefined,
      });
      this.store.setKv("wake_state", serializeWakeState(ws));
      return json(200, { watermark: ws.watermark, counters: ws.counters, ...res });
    }
    if (path === "/wake/sweep") {
      const ws = parseWakeState(this.store.getKv("wake_state"));
      const heads = (body.current_lane_heads && typeof body.current_lane_heads === "object")
        ? (body.current_lane_heads as Record<string, string>)
        : {};
      const res = sweepEscalations(ws, heads, {
        nowSec: typeof body.now_sec === "number" ? body.now_sec : undefined,
        slaSec: typeof body.sla_sec === "number" ? body.sla_sec : undefined,
      });
      this.store.setKv("wake_state", serializeWakeState(ws));
      return json(200, { counters: ws.counters, ...res });
    }
    if (path === "/webhook") {
      if (req.headers.get("X-Event") !== "push") return json(200, { result: "ignored" });
      const result = this.engine.observePush(req.headers.get("X-Delivery") ?? "", String(body.ref ?? ""), String(body.after ?? ""));
      return json(200, { result });
    }
    if (path === "/admit") {
      const r = this.engine.admit(body as unknown as Candidate);
      return json(r.ok ? 200 : r.status, r);
    }
    const r = await this.engine.promote(String(body.candidate_id ?? ""), String(body.promoter_id ?? ""), body.seal as never);
    return json(r.ok ? 200 : r.status, r);
  }
}
