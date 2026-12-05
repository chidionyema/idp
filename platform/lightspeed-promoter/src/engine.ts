// Promoter engine: admit, promote, observe. One instance per Durable Object, which Cloudflare
// runs single-threaded, so there is exactly one writer for the state below.
//
// Modes (production authority on main, plus shadow and canary/* verification modes):
//   shadow  decide and record; never write to GitHub; never spend a seal
//   canary  advance refs/heads/<canary branch> with force:false; spend the seal first
// Production mode advances refs/heads/main with force:false CAS after certificate + exact-tree + seal proof.

import { type Candidate, type Seal, decide } from "./core.ts";
import type { Gh } from "./github.ts";

export type State = "ADMITTED" | "REFUSED" | "SHADOW_WOULD_PROMOTE" | "PROMOTION_UNKNOWN" | "PROMOTED";

export interface Store {
  getCandidate(id: string): { candidate: Candidate; state: State; detail: string } | null;
  putCandidate(c: Candidate, state: State, detail: string): void;
  setState(id: string, state: State, detail: string): void;
  nonceBurned(nonce: string): boolean;
  burnNonce(nonce: string, candidateId: string): void;
  deliverySeen(id: string): boolean;
  markDelivery(id: string): void;
  getMain(): string | null;
  setMain(sha: string): void;
  getKv?(key: string): string | null;
  setKv?(key: string, value: string): void;
}

export interface EngineConfig {
  mode: string;
  targetBranch: string;
  verifierKey: string;
  founderPublicKeyPem: string;
}

export type Result =
  | { ok: true; state: State; detail: string; guarded: boolean }
  | { ok: false; code: string; route: string; status: number };

const SHA = /^[0-9a-f]{40}$/;

export class Engine {
  private readonly cfg: EngineConfig;
  private readonly store: Store;
  private readonly gh: Gh | null;
  private writing = false;

  constructor(cfg: EngineConfig, store: Store, gh: Gh | null) {
    this.cfg = cfg;
    this.store = store;
    this.gh = gh;
    if (cfg.mode !== "shadow" && cfg.mode !== "canary" && cfg.mode !== "production") {
      throw new Error(`BLIND: unknown mode '${cfg.mode}'`);
    }
    if (cfg.mode === "production") {
      if (cfg.targetBranch !== "main") {
        throw new Error(`BLIND: production mode target branch '${cfg.targetBranch}' must be main`);
      }
      if (!gh) throw new Error("BLIND: production mode needs a GitHub client");
    } else if (cfg.mode === "canary") {
      if (!cfg.targetBranch.startsWith("canary/")) {
        throw new Error(`BLIND: target branch '${cfg.targetBranch}' is not a canary/* branch`);
      }
      if (!gh) throw new Error("BLIND: canary mode needs a GitHub client");
    } else if (!cfg.targetBranch.startsWith("canary/") && cfg.targetBranch !== "main") {
      throw new Error(`BLIND: shadow target branch '${cfg.targetBranch}' must be main or canary/*`);
    }
  }

  admit(c: Candidate): Result {
    const bad = (code: string, route: string): Result => ({ ok: false, code, route, status: 400 });
    if (!c.candidate_id || !c.producer_id || !c.verifier_id || !c.cert_sig) {
      return bad("FC_INCOMPLETE_CANDIDATE", "Submit a verified candidate with its certificate");
    }
    for (const sha of [c.base_main_sha, c.tree_sha, c.commit_sha]) {
      if (!SHA.test(sha)) return bad("FC_BAD_SHA", "Use 40-hex git object ids");
    }
    if (!Array.isArray(c.paths) || c.paths.length === 0) {
      return bad("FC_NO_PATHS", "List the changed paths");
    }
    if (this.store.getCandidate(c.candidate_id)) {
      return { ok: false, code: "FC_DUPLICATE_CANDIDATE", route: "Use a new candidate id", status: 409 };
    }
    this.store.putCandidate(c, "ADMITTED", "admitted");
    return { ok: true, state: "ADMITTED", detail: "admitted", guarded: false };
  }

  async promote(candidateId: string, promoterId: string, seal?: Seal): Promise<Result> {
    const row = this.store.getCandidate(candidateId);
    if (!row) {
      return { ok: false, code: "FC_CANDIDATE_NOT_FOUND", route: "Submit it via /admit", status: 404 };
    }
    if (row.state === "PROMOTED") {
      return { ok: true, state: "PROMOTED", detail: row.detail, guarded: false };
    }
    if (row.state === "PROMOTION_UNKNOWN") return this.reconcilePromotion(candidateId);
    const c = row.candidate;

    let liveMain: string | null;
    try {
      liveMain = this.gh ? await this.gh.getRef(this.cfg.targetBranch) : this.store.getMain();
    } catch (e) {
      return { ok: false, code: "FC_BLIND_LIVE_MAIN", route: String(e).slice(0, 160), status: 503 };
    }
    if (!liveMain) {
      return { ok: false, code: "FC_BLIND_LIVE_MAIN", route: "No live head observed", status: 503 };
    }

    const verdict = await decide({
      candidate: c,
      promoterId,
      liveMain,
      verifierKey: this.cfg.verifierKey,
      founderPublicKeyPem: this.cfg.founderPublicKeyPem,
      seal,
      nonceBurned: (n) => this.store.nonceBurned(n),
    });
    if (!verdict.ok) {
      this.store.setState(candidateId, "REFUSED", verdict.code);
      return { ok: false, code: verdict.code, route: verdict.route, status: 409 };
    }

    // idp#8986: main's ruleset (required-checks-main) requires a pull request and has no bypass
    // actor, so a ref update to main is refused for every identity. A PR candidate lands by merging
    // its PR, and stays exact-tree: the head must carry the certified tree and already contain live
    // main, so the squash merge's tree IS the certified tree.
    if (c.pr !== undefined) return this.promoteThroughPr(c, candidateId, liveMain, verdict.guarded, seal);

    // Exact-tree binding: the certificate names tree_sha; the commit we would publish must have it.
    if (this.gh) {
      let commit: { tree: string; parents: string[] };
      try {
        commit = await this.gh.getCommit(c.commit_sha);
      } catch (e) {
        return { ok: false, code: "FC_BLIND_COMMIT", route: String(e).slice(0, 160), status: 503 };
      }
      if (commit.tree !== c.tree_sha || commit.parents.length !== 1 || commit.parents[0] !== liveMain) {
        this.store.setState(candidateId, "REFUSED", "FC_COMMIT_NOT_THE_CERTIFIED_TREE");
        return {
          ok: false,
          code: "FC_COMMIT_NOT_THE_CERTIFIED_TREE",
          route: "Publish the commit whose tree is the certified tree_sha, parented on live main",
          status: 409,
        };
      }
    }

    if (this.cfg.mode === "shadow") {
      this.store.setState(candidateId, "SHADOW_WOULD_PROMOTE", `would advance ${c.commit_sha}`);
      return { ok: true, state: "SHADOW_WOULD_PROMOTE", detail: `would advance ${c.commit_sha}`, guarded: verdict.guarded };
    }

    // canary: spend the seal before the write, so a crash can waste a seal but never replay one.
    if (verdict.guarded && seal) this.store.burnNonce(seal.nonce, candidateId);
    const res = await (this.gh as Gh).advance(this.cfg.targetBranch, c.commit_sha);
    if (!res.ok) {
      const code = res.status === 422 ? "FC_CAS_REJECTED_422" : `FC_GITHUB_HTTP_${res.status}`;
      this.store.setState(candidateId, "REFUSED", code);
      return { ok: false, code, route: "Rebase onto the live head and re-verify", status: 409 };
    }
    this.store.setMain(c.commit_sha);
    this.store.setState(candidateId, "PROMOTED", c.commit_sha);
    return { ok: true, state: "PROMOTED", detail: c.commit_sha, guarded: verdict.guarded };
  }

  private async promoteThroughPr(
    c: Candidate,
    candidateId: string,
    liveMain: string,
    guarded: boolean,
    seal?: Seal,
  ): Promise<Result> {
    const refuse = (code: string, route: string, status = 409): Result => {
      this.store.setState(candidateId, "REFUSED", code);
      return { ok: false, code, route, status };
    };
    if (!Number.isInteger(c.pr) || (c.pr as number) <= 0 || c.candidate_id !== `pr-${c.pr}-${c.commit_sha}`) {
      return refuse("FC_PR_NOT_BOUND", "candidate_id must be pr-<pr>-<commit_sha>, so the certificate binds both");
    }
    if (!this.gh || !this.gh.contains || !this.gh.mergePull || !this.gh.getPull) {
      return { ok: false, code: "FC_BLIND_GITHUB", route: "The promoter has no GitHub client that can merge", status: 503 };
    }
    let commit: { tree: string; parents: string[] };
    let current: boolean;
    try {
      const pr = await this.gh.getPull(c.pr as number);
      if (pr.head !== c.commit_sha || pr.baseRef !== this.cfg.targetBranch || pr.state !== "open" || pr.merged) {
        return refuse("FC_PR_IDENTITY_CHANGED", "Read the exact open PR against the certified target");
      }
      commit = await this.gh.getCommit(c.commit_sha);
      current = await this.gh.contains(liveMain, c.commit_sha);
    } catch (e) {
      return { ok: false, code: "FC_BLIND_COMMIT", route: String(e).slice(0, 160), status: 503 };
    }
    if (commit.tree !== c.tree_sha) {
      return refuse("FC_COMMIT_NOT_THE_CERTIFIED_TREE", "The PR head must carry the certified tree_sha");
    }
    if (!current) {
      return refuse("FC_PR_BEHIND_MAIN", "Merge live main into the lane, let its checks run, and re-verify");
    }
    if (this.cfg.mode === "shadow") {
      this.store.setState(candidateId, "SHADOW_WOULD_PROMOTE", `would merge #${c.pr} at ${c.commit_sha}`);
      return { ok: true, state: "SHADOW_WOULD_PROMOTE", detail: `would merge #${c.pr} at ${c.commit_sha}`, guarded };
    }
    // Re-read before any write. This reduces the stale-base window; it does NOT turn
    // GitHub's head-only merge API into atomic expected-base CAS.
    try {
      if (await this.gh.getRef(this.cfg.targetBranch) !== liveMain) {
        return refuse("FC_STALE_BASE_PROMOTION_BLOCKED", "Re-verify against the current base");
      }
    } catch {
      return { ok: false, code: "FC_BLIND_LIVE_MAIN", route: "Read live main before mutation", status: 503 };
    }
    const latest = this.store.getCandidate(candidateId);
    if (!latest || latest.state !== "ADMITTED") {
      return { ok: false, code: "FC_PROMOTION_RECONCILIATION_REQUIRED", route: "No second write without reconciliation", status: 409 };
    }
    // The actual DO's SQLite store provides these synchronous methods. No await between
    // checking and reserving the single mutation slot: distinct candidates cannot overlap.
    // The durable reservation survives a restart; an ambiguous write retains it.
    if (!this.store.getKv || !this.store.setKv) {
      return { ok: false, code: "FC_BLIND_WRITER_FENCE", route: "Use the durable promoter store", status: 503 };
    }
    if (this.store.getKv("promotion_writer")) {
      return { ok: false, code: "FC_WRITER_RESERVED", route: "Reconcile the outstanding promotion first", status: 409 };
    }
    this.store.setKv("promotion_writer", candidateId);
    // Persist uncertainty BEFORE the remote mutation. A lost response or process crash
    // must never be treated as permission to repeat a potentially completed write.
    this.store.setState(candidateId, "PROMOTION_UNKNOWN", "write attempted; independent readback required");
    const unknown = (route: string): Result => ({ ok: false, code: "FC_PROMOTION_RECONCILIATION_REQUIRED", route, status: 503 });
    this.writing = true;
    try {
      if (guarded && seal) this.store.burnNonce(seal.nonce, candidateId);
      const res = await this.gh.mergePull(c.pr as number, c.commit_sha);
      if (!res.ok) {
        if (![401, 403, 404, 405, 409, 422].includes(res.status)) {
          return unknown("Ambiguous GitHub response; reconcile the actual remote effect");
        }
        const denied = refuse(`FC_GITHUB_MERGE_HTTP_${res.status}`, res.body || "GitHub refused the merge");
        this.store.setKv("promotion_writer", "");
        return denied;
      }
      if (!SHA.test(res.sha)) return unknown("Missing valid merge commit identity");
      const published = await this.gh.getCommit(res.sha);
      if (published.tree !== c.tree_sha || published.parents.length !== 1 || published.parents[0] !== liveMain) {
        return unknown("Published merge does not match certified tree and base");
      }
      const observed = await this.gh.getRef(this.cfg.targetBranch);
      if (observed !== res.sha) return unknown("Target head readback does not match merge receipt");
      this.store.setMain(res.sha);
      this.store.setState(candidateId, "PROMOTED", res.sha);
      this.store.setKv("promotion_writer", "");
      return { ok: true, state: "PROMOTED", detail: res.sha, guarded };
    } catch {
      return unknown("Remote write or readback uncertain; reconcile before any retry");
    } finally {
      this.writing = false;
    }
  }

  /** Read-only positive reconciliation. Absence of a merge receipt is not proof that
   *  a previous request did not take effect: never release or repeat on that basis. */
  async reconcilePromotion(candidateId: string): Promise<Result> {
    const unknown = (route: string): Result => ({ ok: false, code: "FC_PROMOTION_RECONCILIATION_REQUIRED", route, status: 409 });
    const row = this.store.getCandidate(candidateId);
    if (this.writing || !row || row.state !== "PROMOTION_UNKNOWN" ||
        !this.store.getKv || !this.store.setKv ||
        this.store.getKv("promotion_writer") !== candidateId ||
        !this.gh?.getPull || !this.gh.contains) {
      return unknown("No exclusive recoverable write reservation");
    }
    const c = row.candidate;
    if (!Number.isInteger(c.pr) || (c.pr as number) <= 0 || c.candidate_id !== `pr-${c.pr}-${c.commit_sha}`) {
      return unknown("Unbound candidate identity");
    }
    try {
      const pr = await this.gh.getPull(c.pr as number);
      if (!pr.merged || pr.state !== "closed" || !pr.mergeSha || !SHA.test(pr.mergeSha) ||
          pr.head !== c.commit_sha || pr.baseRef !== this.cfg.targetBranch) {
        return unknown("No conclusive matching merged PR receipt");
      }
      const landed = await this.gh.getCommit(pr.mergeSha);
      if (landed.tree !== c.tree_sha || landed.parents.length !== 1 ||
          landed.parents[0] !== c.base_main_sha) return unknown("Remote effect differs from certified tree or base");
      const current = await this.gh.getRef(this.cfg.targetBranch);
      if (current !== pr.mergeSha && !await this.gh.contains(pr.mergeSha, current)) {
        return unknown("Merge is not reachable from the authoritative branch");
      }
      // Recheck ownership after awaits: a concurrent reconciliation may already have
      // settled this reservation. Never clear another candidate's reservation.
      if (this.store.getKv("promotion_writer") !== candidateId ||
          this.store.getCandidate(candidateId)?.state !== "PROMOTION_UNKNOWN") {
        return unknown("Reservation changed during reconciliation; read current state");
      }
      this.store.setMain(current);
      this.store.setState(candidateId, "PROMOTED", pr.mergeSha);
      this.store.setKv("promotion_writer", "");
      return { ok: true, state: "PROMOTED", detail: pr.mergeSha, guarded: false };
    } catch {
      return unknown("Remote reconciliation unavailable");
    }
  }

  /** A push webhook for the target branch refreshes the cached head. Idempotent per delivery id. */
  observePush(deliveryId: string, ref: string, after: string): "applied" | "duplicate" | "ignored" {
    if (this.store.deliverySeen(deliveryId)) return "duplicate";
    this.store.markDelivery(deliveryId);
    if (ref !== `refs/heads/${this.cfg.targetBranch}` || !SHA.test(after)) return "ignored";
    this.store.setMain(after);
    return "applied";
  }
}
