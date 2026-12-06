// The queue engine's GitHub backend (#9277). Everything goes through the promoter's own client
// (src/github.ts: App installation tokens minted at the edge, compare-and-swap ref advance), so
// there is one GitHub door, not two.
//
//   lanes        refs/heads/<lanePrefix><name>              the work waiting to land
//   candidate    refs/heads/<candidatePrefix><batch id>     ci.yml grades every push to queue/**
//   scratch      refs/heads/ls-scratch/<branch>/<base>-<head>  outside queue/**; no candidate CI
//   land         PATCH refs/heads/<branch> force:false, only after reading that main is still the
//                batch base: GitHub refuses anything but a fast-forward, which is the CAS (I1, I2)
//   report       a commit status `lightspeed/queue` on the lane head, so an agent reads its lane
//                state where it pushed, without polling anyone
//   foreign PRs  an open pull request into the target is closed and kept as a lane (I3)
import type { Backend, Member, Status, Verdict, CheckObservation } from "./queue-engine.ts";
import type { Gh } from "./github.ts";
import { exactPathManifest, assessPathFence } from "./path-fence.mjs";

export interface QueueTarget {
  repo: string; // owner/name
  branch: string; // the branch the queue owns: a canary first, main only at cutover
  lanePrefix: string; // e.g. "lscanary/" ; main: "lane/"
  candidatePrefix: string; // must sit under queue/ so ci.yml grades it
  required: string[]; // check-run names that must all pass at the candidate's exact sha
  closeForeignPrs: boolean;
}

export const QUEUE_PERMISSIONS = {
  contents: "write",
  statuses: "write",
  pull_requests: "write",
  checks: "read",
  actions: "read", // observe queue pressure; no Actions mutation authority
};

/** "owner/name:branch" entries, comma separated. The canary carries its own prefixes. */
export function parseQueueTargets(spec: string | undefined, required: string | undefined): QueueTarget[] {
  const req = (required ?? "ci-success").split(",").map((s) => s.trim()).filter(Boolean);
  return (spec ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [repo, branch] = s.split(":");
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !branch) throw new Error(`bad QUEUE_TARGETS entry ${s}`);
      const main = branch === "main";
      return {
        repo,
        branch,
        lanePrefix: main ? "lane/" : `${branch}-lane/`,
        candidatePrefix: main ? "queue/ls-" : `queue/${branch}-`,
        required: req,
        closeForeignPrs: !main, // at cutover this turns on for main, in the sealed cutover commit
      };
    });
}

// Reuse the existing delivery pressure ceiling, not another capacity policy.
export function candidateCapacity(counts: unknown[]): boolean {
  return counts.length === 3 && counts.every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0) && (counts as number[]).reduce((sum, n) => sum + n, 0) < 24;
}

const SHA = /^[0-9a-f]{40}$/;
interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}
interface CheckPage {
  total_count: number;
  check_runs: CheckRun[];
}

export async function readRequiredChecks(
  read: (page: number) => Promise<CheckPage>,
  required: string[],
  observe?: (checks: CheckObservation[]) => void,
): Promise<[Verdict, string]> {
  const latest = new Map<string, CheckRun>();
  const seen = new Set<number>();
  let total: number | null = null;
  if (!required.length) return ["pending", "no required checks configured"];
  for (let page = 1; page <= 20; page++) {
    let j: CheckPage;
    try {
      j = await read(page);
    } catch {
      return ["pending", "check census unavailable"];
    }
    if (!j || !Array.isArray(j.check_runs) || !Number.isSafeInteger(j.total_count) ||
        j.total_count < 0 || j.check_runs.length > 100) {
      return ["pending", "invalid check census"];
    }
    if (total !== null && total !== j.total_count) return ["pending", "unstable check count"];
    total = j.total_count;
    for (const c of j.check_runs) {
      if (!c || !Number.isSafeInteger(c.id) || c.id <= 0 || typeof c.name !== "string" ||
          typeof c.status !== "string" || seen.has(c.id)) {
        return ["pending", "invalid or unstable check census"];
      }
      seen.add(c.id);
      const prev = latest.get(c.name);
      if (!prev || c.id > prev.id) latest.set(c.name, c);
    }
    if (seen.size > j.total_count) return ["pending", "unstable check census"];
    if (j.check_runs.length < 100 || seen.size === j.total_count) {
      if (seen.size !== j.total_count) return ["pending", "incomplete check census"];
      observe?.([...new Set(required)].map(name => {
        const c = latest.get(name);
        return {name, outcome:c?.status === "completed" && (c.conclusion === "success" || c.conclusion === "failure") ? c.conclusion : "unknown"};
      }));
      for (const name of required) {
        const c = latest.get(name);
        if (c && c.status === "completed" && c.conclusion !== "success") {
          return ["red", `${name}=${c.conclusion}`];
        }
      }
      const missing = required.filter(n => latest.get(n)?.status !== "completed");
      return missing.length ? ["pending", `waiting on ${missing.join(",")}`] : ["green", ""];
    }
  }
  return ["pending", "check census page budget exhausted"];
}
const STATE: Record<Status, string> = {
  pending: "pending",
  testing: "pending",
  landed: "success",
  red: "failure",
  conflict: "failure",
  isolation_held: "pending",
};

export class GithubQueueBackend implements Backend {
  private gh: Gh;
  private t: QueueTarget;
  private clock: () => number;
  log: string[] = [];
  private pressure: { at: number; counts: number[] } | null = null;
  private lastChecks: { tip: string; checks: CheckObservation[] } | null = null;

  constructor(gh: Gh, target: QueueTarget, nowMs: () => number = Date.now) {
    if (!gh.request) throw new Error("the GitHub client has no request door");
    this.gh = gh;
    this.t = target;
    this.clock = nowMs;
  }

  private async api(path: string, init: RequestInit = {}): Promise<Response> {
    return (this.gh.request as NonNullable<Gh["request"]>)(path, init);
  }

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const r = await this.api(path, init);
    if (!r.ok) throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return (await r.json()) as T;
  }

  private async setRef(name: string, sha: string): Promise<void> {
    const made = await this.api("/git/refs", { method: "POST", body: JSON.stringify({ ref: `refs/heads/${name}`, sha }) });
    if (made.ok) return;
    if (made.status !== 422) throw new Error(`create ${name}: HTTP ${made.status}`);
    const moved = await this.api(`/git/refs/heads/${name}`, { method: "PATCH", body: JSON.stringify({ sha, force: true }) });
    if (!moved.ok) throw new Error(`move ${name}: HTTP ${moved.status}`);
  }

  now(): number {
    return this.clock() / 60000;
  }

  async main(): Promise<string> {
    try {
      return await this.gh.getRef(this.t.branch);
    } catch (e) {
      // A canary branch provisions itself from main the first time; main itself never is.
      if (this.t.branch === "main") throw e;
      const from = await this.gh.getRef("main");
      await this.setRef(this.t.branch, from);
      this.log.push(`provisioned ${this.t.branch} at main ${from.slice(0, 12)}`);
      return from;
    }
  }

  async lanes(): Promise<Record<string, string>> {
    const refs = await this.json<{ ref: string; object: { sha: string } }[]>(`/git/matching-refs/heads/${this.t.lanePrefix}`);
    const out: Record<string, string> = {};
    for (const r of refs) out[r.ref.slice(`refs/heads/${this.t.lanePrefix}`.length)] = r.object.sha;
    return out;
  }

  async rebase(head: string, onto: string, lane: string): Promise<string | null> {
    if (!SHA.test(head) || !SHA.test(onto)) throw new Error(`rebase ${lane}: not a sha`);
    if (this.gh.contains && (await this.gh.contains(head, onto))) return onto; // already on it
    const scratch = `ls-scratch/${this.t.branch}/${onto}-${head}`;
    await this.setRef(scratch, onto);
    try {
      const r = await this.api("/merges", {
        method: "POST",
        body: JSON.stringify({ base: scratch, head, commit_message: `lightspeed: ${lane} onto ${onto.slice(0, 12)}` }),
      });
      if (r.status === 204) return onto;
      if (r.status === 409) return null; // a real conflict
      if (!r.ok) throw new Error(`merge ${lane}: HTTP ${r.status}`);
      const sha = ((await r.json()) as { sha?: string }).sha ?? "";
      if (!SHA.test(sha)) throw new Error(`merge ${lane}: no sha`);
      return sha;
    } finally {
      await this.api(`/git/refs/heads/${scratch}`, { method: "DELETE" }).catch(() => null);
    }
  }

  capacitySample() { return this.pressure; }
  checkObservations(tip: string): CheckObservation[] { return this.lastChecks?.tip === tip ? this.lastChecks.checks : []; }
  async candidateCapacity(): Promise<boolean> {
    this.pressure = null;
    try {
      const counts = await Promise.all(["queued", "pending", "in_progress"].map(async status => {
        const r = await this.json<{ total_count: number }>(`/actions/runs?status=${status}&per_page=1`);
        return r.total_count;
      }));
      if (counts.length === 3 && counts.every(n => Number.isSafeInteger(n) && n >= 0)) this.pressure = { at: this.now(), counts };
      return candidateCapacity(counts);
    } catch {
      return false;
    }
  }

  async candidateFence(base:string,tip:string):Promise<{ok:boolean;reason:string;paths:string[]}> {
    if(!SHA.test(base)||!SHA.test(tip))return assessPathFence(null);
    if(base===tip)return assessPathFence([]);
    try {
      const compare=await this.json<unknown>("/compare/"+base+"..."+tip+"?per_page=100&page=1");
      return assessPathFence(exactPathManifest(compare,base,tip));
    }catch{return assessPathFence(null);}
  }

  async pushCandidate(id: string, tip: string): Promise<void> {
    await this.setRef(`${this.t.candidatePrefix}${id}`, tip);
  }

  async checks(tip: string): Promise<[Verdict, string]> {
    this.lastChecks = null;
    if (!SHA.test(tip)) return ["pending", "invalid candidate sha"];
    return readRequiredChecks(
      page => this.json<CheckPage>(`/commits/${tip}/check-runs?filter=all&per_page=100&page=${page}`),
      this.t.required,
      checks => { this.lastChecks = { tip, checks }; },
    );
  }

  async land(_members: Member[], tip: string, base: string): Promise<void> {
    const now = await this.main();
    if (now !== base) throw new Error(`main moved to ${now.slice(0, 12)}, not ${base.slice(0, 12)}`);
    const r = await this.gh.advance(this.t.branch, tip);
    if (!r.ok) throw new Error(`advance refused: HTTP ${r.status} ${r.body.slice(0, 120)}`);
  }

  async report(lane: string, head: string, status: Status, reason: string): Promise<void> {
    // A report that cannot be written never stops the queue; it is logged instead.
    const r = await this.api(`/statuses/${head}`, {
      method: "POST",
      body: JSON.stringify({ state: STATE[status], context: "lightspeed/queue", description: `${status}: ${reason}`.slice(0, 139) }),
    }).catch((e: Error) => ({ ok: false, status: 0, text: async () => e.message }) as unknown as Response);
    if (!r.ok) this.log.push(`report ${lane} ${status}: HTTP ${r.status}`);
  }

  async mainRed(sha: string): Promise<boolean> {
    return (await this.checks(sha))[0] === "red";
  }

  async foreignPrs(): Promise<{ number: number; lane: string }[]> {
    if (!this.t.closeForeignPrs) return [];
    const prs = await this.json<{ number: number; head: { ref: string; sha: string; repo: { full_name: string } | null } }[]>(
      `/pulls?state=open&base=${encodeURIComponent(this.t.branch)}&per_page=100`,
    );
    const out: { number: number; lane: string }[] = [];
    for (const p of prs) {
      if (p.head.repo?.full_name !== this.t.repo) continue; // a fork's PR has no branch here to keep
      const lane = p.head.ref.startsWith(this.t.lanePrefix) ? p.head.ref.slice(this.t.lanePrefix.length) : p.head.ref.replace(/\//g, "-");
      if (!p.head.ref.startsWith(this.t.lanePrefix)) await this.setRef(`${this.t.lanePrefix}${lane}`, p.head.sha);
      out.push({ number: p.number, lane });
    }
    return out;
  }

  async relane(pr: { number: number; lane: string }): Promise<void> {
    await this.api(`/issues/${pr.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: `LightSpeed (I3): a hand-raised pull request into ${this.t.branch} is closed; its work is kept as the lane ${this.t.lanePrefix}${pr.lane} and lands through the queue.` }),
    });
    const r = await this.api(`/pulls/${pr.number}`, { method: "PATCH", body: JSON.stringify({ state: "closed" }) });
    if (!r.ok) throw new Error(`close #${pr.number}: HTTP ${r.status}`);
  }

  unclaimed(): string {
    return ""; // claim-gate is one of the required checks on the candidate itself
  }
}
