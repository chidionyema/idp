// The queue inside LightspeedBranchDO, driven through its real /v1/queue door against an in-memory
// GitHub that keeps a real commit graph, refuses non-fast-forward ref moves (the CAS), computes
// three-way merges and grades check runs by content. Nothing here talks to the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { LightspeedBranchDO, handleSovereign, type SovereignEnv } from "../src/sovereign.ts";
import { GithubQueueBackend, parseQueueTargets, readRequiredChecks, candidateCapacity } from "../src/queue-github.ts";
import type { Gh } from "../src/github.ts";

const BUS = "bus-token-0123456789";
const REPO = "chidionyema/idp";

type Tree = Record<string, string>;
class FakeGitHub implements Gh {
  commits = new Map<string, { parents: string[]; tree: Tree }>();
  refs = new Map<string, string>(); // "heads/x" -> sha
  advances: { branch: string; sha: string; green: boolean }[] = [];
  createdRefs: string[] = [];
  statuses: { sha: string; state: string; description: string }[] = [];
  pulls = new Map<number, { number: number; state: string; base: string; head: { ref: string; sha: string; repo: { full_name: string } } }>();
  comments: { issue: number; body: string }[] = [];
  private n = 0;

  commit(parents: string[], tree: Tree): string {
    const sha = (++this.n).toString(16).padStart(40, "0");
    this.commits.set(sha, { parents, tree });
    return sha;
  }
  ancestors(sha: string): Set<string> {
    const seen = new Set<string>();
    const q = [sha];
    while (q.length) {
      const s = q.shift() as string;
      if (seen.has(s)) continue;
      seen.add(s);
      q.push(...(this.commits.get(s)?.parents ?? []));
    }
    return seen;
  }
  mergeBase(a: string, b: string): string {
    const A = this.ancestors(a);
    const q = [b];
    const seen = new Set<string>();
    while (q.length) {
      const s = q.shift() as string;
      if (A.has(s)) return s;
      if (seen.has(s)) continue;
      seen.add(s);
      q.push(...(this.commits.get(s)?.parents ?? []));
    }
    throw new Error("no merge base");
  }
  green(sha: string): boolean {
    return !("bad" in (this.commits.get(sha)?.tree ?? {}));
  }

  async getRef(branch: string) {
    const s = this.refs.get(`heads/${branch}`);
    if (!s) throw new Error(`no ${branch}`);
    return s;
  }
  async getCommit(sha: string) {
    return { tree: sha, parents: this.commits.get(sha)?.parents ?? [] };
  }
  async contains(base: string, head: string) {
    return this.ancestors(head).has(base);
  }
  async advance(branch: string, sha: string) {
    const cur = this.refs.get(`heads/${branch}`) as string;
    if (!this.ancestors(sha).has(cur)) return { ok: false as const, status: 422, body: "not a fast-forward" };
    this.refs.set(`heads/${branch}`, sha);
    this.advances.push({ branch, sha, green: this.green(sha) });
    return { ok: true as const };
  }
  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const ok = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status });
    let m: RegExpMatchArray | null;
    if (method === "GET" && path.startsWith("/actions/runs?")) return ok({ total_count: 0 });
    if(method==="GET"&&(m=path.match(/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})\?/))){
      const [,base,tip]=m,mb=this.mergeBase(base,tip),a=this.commits.get(base)!.tree,b=this.commits.get(tip)!.tree;
      const commits=[...this.ancestors(tip)].filter(x=>!this.ancestors(base).has(x)).reverse().map(sha=>({sha}));
      const files=[...new Set([...Object.keys(a),...Object.keys(b)])].filter(k=>a[k]!==b[k]).map(filename=>({filename,status:a[filename]===undefined?"added":b[filename]===undefined?"removed":"modified"}));
      return ok({status:"ahead",base_commit:{sha:base},merge_base_commit:{sha:mb},ahead_by:commits.length,total_commits:commits.length,behind_by:0,commits,files});
    }
    if (method === "GET" && (m = path.match(/^\/git\/matching-refs\/heads\/(.*)$/))) {
      return ok([...this.refs].filter(([r]) => r.startsWith(`heads/${m![1]}`)).map(([r, s]) => ({ ref: `refs/${r}`, object: { sha: s } })));
    }
    if (method === "POST" && path === "/git/refs") {
      const r = String(body.ref).replace(/^refs\//, "");
      if (this.refs.has(r)) return ok({ message: "exists" }, 422);
      this.refs.set(r, body.sha);
      this.createdRefs.push(r);
      return ok({}, 201);
    }
    if ((m = path.match(/^\/git\/refs\/(heads\/.*)$/))) {
      if (method === "PATCH") {
        this.refs.set(m[1], body.sha);
        return ok({});
      }
      if (method === "DELETE") {
        this.refs.delete(m[1]);
        return new Response(null, { status: 204 });
      }
    }
    if (method === "POST" && path === "/merges") {
      const baseSha = this.refs.get(`heads/${body.base}`) as string;
      const head = body.head as string;
      if (this.ancestors(baseSha).has(head)) return new Response(null, { status: 204 });
      const mb = this.mergeBase(baseSha, head);
      const [o, a, b] = [this.commits.get(mb)!.tree, this.commits.get(baseSha)!.tree, this.commits.get(head)!.tree];
      const tree: Tree = { ...a };
      for (const f of new Set([...Object.keys(o), ...Object.keys(b)])) {
        if (b[f] === o[f]) continue; // head did not touch it
        if (a[f] !== o[f] && a[f] !== b[f]) return ok({ message: "Merge conflict" }, 409);
        tree[f] = b[f];
      }
      const sha = this.commit([baseSha, head], tree);
      this.refs.set(`heads/${body.base}`, sha);
      return ok({ sha }, 201);
    }
    if (method === "GET" && (m = path.match(/^\/commits\/([0-9a-f]{40})\/check-runs/))) {
      const g = this.green(m[1]);
      return ok({ total_count: 1, check_runs: [{ id: 1, name: "ci-success", status: "completed", conclusion: g ? "success" : "failure", completed_at: "2026-12-04T00:00:00Z" }] });
    }
    if (method === "POST" && (m = path.match(/^\/statuses\/([0-9a-f]{40})$/))) {
      this.statuses.push({ sha: m[1], state: body.state, description: body.description });
      return ok({}, 201);
    }
    if (method === "GET" && path.startsWith("/pulls?")) {
      const base = new URLSearchParams(path.split("?")[1]).get("base");
      return ok([...this.pulls.values()].filter((p) => p.state === "open" && p.base === base));
    }
    if (method === "PATCH" && (m = path.match(/^\/pulls\/(\d+)$/))) {
      this.pulls.get(Number(m[1]))!.state = body.state;
      return ok({});
    }
    if (method === "POST" && (m = path.match(/^\/issues\/(\d+)\/comments$/))) {
      this.comments.push({ issue: Number(m[1]), body: body.body });
      return ok({}, 201);
    }
    return ok({ message: `fake: ${method} ${path}` }, 404);
  }
}

function sqlState() {
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  const sql = {
    exec(query: string, ...b: unknown[]) {
      const stmt = db.prepare(query);
      const rows = /^\s*(select|with)/i.test(query) ? (stmt.all(...(b as never[])) as Array<Record<string, unknown>>) : (stmt.run(...(b as never[])), []);
      return { toArray: () => rows };
    },
  };
  return { state: { storage: { sql, setAlarm: (ms: number) => void (alarm = ms) } }, alarm: () => alarm };
}

function rig(gh: Gh | undefined, extra: Partial<SovereignEnv> = {}) {
  const dos = new Map<string, LightspeedBranchDO>();
  const states = new Map<string, ReturnType<typeof sqlState>>();
  let clock = 1_800_000_000_000;
  const env: SovereignEnv = {
    LIGHTSPEED_GENESIS_BUS_TOKEN: BUS,
    QUEUE_TARGETS: `${REPO}:lightspeed-canary`,
    QUEUE_REQUIRED_CHECKS: "ci-success",
    __gh: gh,
    __now: () => (clock += 60_000),
    ...extra,
    LIGHTSPEED_BRANCH_DO: {
      idFromName: (n: string) => n,
      get: (id: unknown) => ({
        fetch: (r: Request) => {
          const k = String(id);
          if (!dos.has(k)) {
            const s = sqlState();
            states.set(k, s);
            dos.set(k, new LightspeedBranchDO(s.state, env));
          }
          return dos.get(k)!.fetch(r);
        },
      }),
    },
  } as SovereignEnv;
  const call = (path: string, auth = BUS) =>
    handleSovereign(new Request(`https://lightspeed.meridianlabs.cloud${path}`, { method: "POST", headers: { Authorization: `Bearer ${auth}` } }), env) as Promise<Response>;
  return { env, call, dos, states };
}

function world() {
  const gh = new FakeGitHub();
  const c0 = gh.commit([], { readme: "0", shared: "0" });
  gh.refs.set("heads/lightspeed-canary", c0);
  const lane = (name: string, tree: Tree) => gh.refs.set(`heads/lightspeed-canary-lane/${name}`, gh.commit([c0], { readme: "0", shared: "0", ...tree }));
  return { gh, c0, lane };
}

test("the queue lands every good lane on the canary by fast-forward, never a red tree, and parks the rest with reasons", async () => {
  const { gh, lane } = world();
  lane("a", { a: "1" });
  lane("b", { b: "1" });
  lane("c", { shared: "c" });
  lane("d", { shared: "d" }); // collides with c: one of them cannot apply once the other lands
  lane("bad", { bad: "1" });
  const { call } = rig(gh);
  let last: any = null;
  for (let i = 0; i < 40; i++) {
    const r = await call("/v1/queue/tick");
    assert.equal(r.status, 200);
    last = (await r.json()).queues[`${REPO}:lightspeed-canary`];
    assert.equal(last.ok, true, JSON.stringify(last));
  }
  const tip = gh.refs.get("heads/lightspeed-canary") as string;
  const tree = gh.commits.get(tip)!.tree;
  assert.equal(tree.a, "1");
  assert.equal(tree.b, "1");
  assert.ok(tree.shared === "c" || tree.shared === "d", "one of the colliding lanes lands");
  assert.equal(tree.bad, undefined, "a red lane never reaches the branch (I1)");
  assert.ok(gh.advances.length >= 1 && gh.advances.every((a) => a.green), "every advance is to a green tree (I1)");
  const state = await (await call("/v1/queue/state")).json();
  const lanes = state.queues[`${REPO}:lightspeed-canary`].lanes_detail as { name: string; status: string; reason: string }[];
  const byName = Object.fromEntries(lanes.map((l) => [l.name, l]));
  assert.equal(byName.bad.status, "red");
  const loser = byName.c?.status === "conflict" ? byName.c : byName.d;
  assert.equal(loser.status, "conflict");
  assert.match(loser.reason, /does not rebase onto main/);
  for (const l of lanes) assert.ok(l.status === "landed" || l.reason, `I4: ${l.name} carries a reason`);
  assert.ok(gh.statuses.some((s) => s.state === "success"), "lane heads carry the queue's verdict");
  assert.ok(![...gh.refs.keys()].some((r) => r.startsWith("heads/ls-scratch/")), "scratch refs are cleaned up");
  assert.ok(gh.createdRefs.some((r) => r.startsWith("heads/ls-scratch/")));
  assert.ok(gh.createdRefs.filter((r) => r.startsWith("heads/queue/")).every((r) => /^heads\/queue\/lightspeed-canary-b\d+$/.test(r)), "only complete batches enter the full CI namespace");
});

test("a hand-raised PR into the queue's branch is closed and its work kept as a lane (I3)", async () => {
  const { gh, c0 } = world();
  const head = gh.commit([c0], { readme: "0", shared: "0", hand: "1" });
  gh.refs.set("heads/feature/hand", head);
  gh.pulls.set(77, { number: 77, state: "open", base: "lightspeed-canary", head: { ref: "feature/hand", sha: head, repo: { full_name: REPO } } });
  const { call } = rig(gh);
  for (let i = 0; i < 6; i++) await call("/v1/queue/tick");
  assert.equal(gh.pulls.get(77)!.state, "closed");
  assert.ok(gh.comments.some((c) => c.issue === 77 && /kept as the lane/.test(c.body)));
  assert.equal(gh.refs.get("heads/lightspeed-canary-lane/feature-hand"), head);
  assert.equal(gh.commits.get(gh.refs.get("heads/lightspeed-canary") as string)!.tree.hand, "1", "and it lands");
});

test("the CAS: land refuses when main is not the batch base, and a non-fast-forward is refused by GitHub", async () => {
  const { gh, c0 } = world();
  const [t] = parseQueueTargets(`${REPO}:lightspeed-canary`, "ci-success");
  const b = new GithubQueueBackend(gh, t);
  const other = gh.commit([c0], { readme: "x", shared: "0" });
  await assert.rejects(b.land([], other, "f".repeat(40)), /main moved/);
  const unrelated = gh.commit([], { readme: "z" });
  await assert.rejects(b.land([], unrelated, c0), /advance refused: HTTP 422/);
  assert.equal(gh.refs.get("heads/lightspeed-canary"), c0);
});

test("the queue door: bus token required; off without targets; named when GitHub auth is missing", async () => {
  const { gh } = world();
  assert.equal((await rig(gh).call("/v1/queue/tick", "wrong")).status, 401);
  assert.equal((await rig(gh, { QUEUE_TARGETS: "" }).call("/v1/queue/tick")).status, 503);
  const r = await (await rig(undefined).call("/v1/queue/tick")).json();
  assert.equal(r.queues[`${REPO}:lightspeed-canary`].error, "QUEUE_GITHUB_AUTH_UNPROVISIONED");
});

test("a registered queue keeps ticking on the Durable Object's own alarm, no cron and no Actions tick", async () => {
  const { gh, lane } = world();
  lane("a", { a: "1" });
  const { call, dos, states } = rig(gh);
  await call("/v1/queue/tick");
  const key = `${REPO}:lightspeed-canary`;
  assert.ok(states.get(key)!.alarm(), "an alarm is armed after the first tick");
  for (let i = 0; i < 6; i++) await dos.get(key)!.alarm();
  assert.equal(gh.commits.get(gh.refs.get("heads/lightspeed-canary") as string)!.tree.a, "1", "landed by alarms alone");
});

test("a missing canary branch provisions itself from main; a missing main is an error, never invented", async () => {
  const gh = new FakeGitHub();
  const m = gh.commit([], { readme: "0" });
  gh.refs.set("heads/main", m);
  const [t] = parseQueueTargets(`${REPO}:lightspeed-canary`, "ci-success");
  assert.equal(await new GithubQueueBackend(gh, t).main(), m);
  assert.equal(gh.refs.get("heads/lightspeed-canary"), m);
  const [tm] = parseQueueTargets(`${REPO}:main`, "ci-success");
  await assert.rejects(new GithubQueueBackend(new FakeGitHub(), tm).main());
});

test("main is never a queue target by accident: main keeps lane/ and does not close PRs until the cutover", () => {
  const [m] = parseQueueTargets(`${REPO}:main`, undefined);
  assert.equal(m.lanePrefix, "lane/");
  assert.equal(m.closeForeignPrs, false);
  assert.deepEqual(m.required, ["ci-success"]);
  assert.throws(() => parseQueueTargets("nonsense", undefined), /bad QUEUE_TARGETS/);
});

test("an App not granted every queue scope still mints a token at its own installation scope", async () => {
  const { githubAppClient } = await import("../src/github.ts");
  const kp = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
  const asked: unknown[] = [];
  const f = (async (u: string, i: RequestInit = {}) => {
    if (u.endsWith("/installation")) return new Response(JSON.stringify({ id: 7 }));
    if (u.includes("/access_tokens")) {
      const b = JSON.parse(String(i.body));
      asked.push(b.permissions ?? null);
      return b.permissions ? new Response("{}", { status: 422 }) : new Response(JSON.stringify({ token: "tok", expires_at: "2099-01-01T00:00:00Z" }));
    }
    return new Response(JSON.stringify({ object: { sha: "a".repeat(40) } }));
  }) as typeof fetch;
  const gh = githubAppClient({ repo: REPO, appId: "1", privateKeyPem: pem, fetchImpl: f, permissions: { contents: "write", checks: "read" } });
  assert.equal(await gh.getRef("main"), "a".repeat(40));
  assert.deepEqual(asked, [{ contents: "write", checks: "read" }, null]);
});


test("required checks use the complete exact-head census and only explicit success", async () => {
  const check = (id: number, conclusion: string | null = "success", status = "completed", name = "ci-success") => ({ id, name, status, conclusion });
  const many = Array.from({ length: 100 }, (_, i) => check(i + 1, "success", "completed", "other" + i));
  const first = { total_count: 101, check_runs: [check(1), ...many.slice(1)] };
  const second = { total_count: 101, check_runs: [check(101, "failure")] };
  assert.equal((await readRequiredChecks(async p => p === 1 ? first : second, ["ci-success"]))[0], "red");
  assert.equal((await readRequiredChecks(async p => p === 1 ? first : { total_count: 100, check_runs: [] }, ["ci-success"]))[0], "pending");
  for (const conclusion of ["skipped", "neutral", "cancelled"]) {
    assert.equal((await readRequiredChecks(async () => ({ total_count: 1, check_runs: [check(1, conclusion)] }), ["ci-success"]))[0], "red");
  }
  assert.equal((await readRequiredChecks(async () => ({ total_count: 2, check_runs: [check(1), check(2, null, "in_progress")] }), ["ci-success"]))[0], "pending");
  assert.equal((await readRequiredChecks(async () => ({ total_count: 2, check_runs: [check(1)] }), ["ci-success"]))[0], "pending");
  assert.equal((await readRequiredChecks(async () => ({ total_count: 2, check_runs: [check(1), check(1)] }), ["ci-success"]))[0], "pending");
  assert.equal((await readRequiredChecks(async () => { throw Error("API unavailable"); }, ["ci-success"]))[0], "pending");
  assert.equal((await readRequiredChecks(async () => ({ total_count: 1, check_runs: [check(1)] }), ["ci-success"]))[0], "green");
});

test("candidate admission refuses saturated or malformed counts", () => {
  for (const counts of [[111,11,12], [22,1,1], [0,-1,0], [0,NaN,0], [0,"1",0], [0,0], [0,0,0,0], [0,0,0.1]]) {
    assert.equal(candidateCapacity(counts), false);
  }
  assert.equal(candidateCapacity([23,0,0]), true);
  assert.equal(candidateCapacity([0,0,0]), true);
});


test("concurrent HTTP and alarm wakes share one queue flight across GitHub awaits", async () => {
  const { gh, lane } = world();
  lane("one", { one: "1" });
  const original = gh.request.bind(gh);
  let release!: () => void;
  let entered!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const observed = new Promise<void>(resolve => { entered = resolve; });
  let laneReads = 0;
  gh.request = async (path, init) => {
    if (path.startsWith("/git/matching-refs/heads/")) {
      laneReads++;
      if (laneReads === 1) { entered(); await pause; }
    }
    return original(path, init);
  };
  const { call, dos } = rig(gh);
  const first = call("/v1/queue/tick");
  await observed;
  const second = call("/v1/queue/tick");
  // Deliver a second HTTP wake while the first still holds the GitHub read.
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  const results = await Promise.all([first, second]);
  const key = `${REPO}:lightspeed-canary`;
  const bodies = await Promise.all(results.map(r => r.json()));
  assert.deepEqual(bodies[0], bodies[1]);
  assert.equal(laneReads, 1);
  assert.equal(gh.createdRefs.filter(r => r.startsWith("heads/queue/")).length, 1);
  // A registered alarm and simultaneous HTTP requests also share one flight.
  await Promise.all([dos.get(key)!.alarm(), call("/v1/queue/tick"), call("/v1/queue/tick")]);
  assert.equal(laneReads, 2);
  assert.equal(gh.advances.length, 1);
});

test("legacy queue cannot land a green guarded-path candidate without sovereign seal",async()=>{
 const {gh,lane}=world();
 lane("guarded",{".github/workflows/unsafe.yml":"changed"});
 lane("ordinary",{"docs/ordinary.md":"ok"});
 const {call}=rig(gh);
 for(let i=0;i<12;i++)await call("/v1/queue/tick");
 const tip=gh.refs.get("heads/lightspeed-canary")!;
 assert.equal(gh.commits.get(tip)!.tree[".github/workflows/unsafe.yml"],undefined);
 assert.equal(gh.commits.get(tip)!.tree["docs/ordinary.md"],"ok");
 const state=await(await call("/v1/queue/state")).json() as any;
 assert.match(state.queues[REPO+":lightspeed-canary"].lanes_detail.find((l:any)=>l.name==="guarded").reason,/D1_SEAL_REQUIRED/);
});
