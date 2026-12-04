// LightSpeed's driver (idp#9210): certify every open pull request whose exact head is green on
// every required check and already contains live main, then admit and promote it. The promoter
// merges the PR at that head (src/engine.ts promoteThroughPr). This runs in Actions, a separate
// identity from the promoter (role separation: producer = the PR's author, verifier = this job,
// promoter = the edge). A guarded-path candidate needs the founder's seal and is reported, not forced.
//
// Env: GH_TOKEN (read), VERIFIER_KEY, ADMIT_TOKEN, PROMOTE_TOKEN, PROMOTER_URL, REPO.
// Every PR's verdict is printed on one line; the run fails only when the edge itself is blind.

import { readFileSync } from "node:fs";
import { certificateSig, isGuardedPath } from "../src/core.ts";

const REPO = process.env.REPO || "chidionyema/idp";
const API = `https://api.github.com/repos/${REPO}`;
const PROMOTER = process.env.PROMOTER_URL || "https://lightspeed.meridianlabs.cloud";
const VERIFIER_ID = "gha-lightspeed-verifier";
const PROMOTER_ID = "lightspeed-edge";
const HOLD = new Set(["hold", "do-not-merge", "wip"]);
const MAX_REFRESH = 6; // each refresh starts a full CI run; the queue is the shared budget

export function requiredContexts(path = new URL("../../github/ruleset.idp.required-checks.json", import.meta.url)) {
  const rules = JSON.parse(readFileSync(path, "utf8")).rules ?? [];
  const out = new Set();
  for (const r of rules) {
    if (r.type !== "required_status_checks") continue;
    for (const c of r.parameters?.required_status_checks ?? []) out.add(c.context);
  }
  return out;
}

/** The verdict for one PR from what GitHub reports: READY, or WAIT/SKIP with the reason. */
export function judge(pr, checks, compare, required) {
  if (pr.draft) return ["SKIP", "draft"];
  if ((pr.labels ?? []).some((l) => HOLD.has(String(l.name).toLowerCase()))) return ["SKIP", "held by label"];
  if (pr.base?.ref !== "main") return ["SKIP", `base is ${pr.base?.ref}`];
  const latest = new Map();
  for (const c of checks) {
    const prev = latest.get(c.name);
    if (!prev || Date.parse(c.started_at ?? 0) >= Date.parse(prev.started_at ?? 0)) latest.set(c.name, c);
  }
  const running = [...required].filter((n) => latest.has(n) && latest.get(n).status !== "completed");
  const behind = !(compare.status === "ahead" || compare.status === "identical") || (compare.behind_by ?? 0) !== 0;
  if (behind) {
    // A refresh cancels running checks, so it waits for them; a finished head that is behind --
    // green or red only because main moved on -- is refreshed onto main and re-tested.
    if (running.length) return ["WAIT", `behind main by ${compare.behind_by}; required check(s) running: ${running.join(",")}`];
    return ["REFRESH", `behind main by ${compare.behind_by}: merge main in, so the tree it lands is the tree it tests`];
  }
  const missing = [...required].filter((n) => !latest.has(n));
  if (missing.length) return ["WAIT", `required check(s) not reported: ${missing.join(",")}`];
  if (running.length) return ["WAIT", `required check(s) running: ${running.join(",")}`];
  const red = [...required].filter((n) => latest.get(n).conclusion !== "success");
  if (red.length) return ["SKIP", `required check(s) not green: ${red.join(",")}`];
  return ["READY", "every required check green on a head that contains main"];
}

async function gh(path, init = {}) {
  const r = await fetch(path.startsWith("http") ? path : `${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "lightspeed-land", ...(init.headers ?? {}) },
  });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

async function edge(path, token, body) {
  const r = await fetch(`${PROMOTER}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

export async function main() {
  const required = requiredContexts();
  const main = (await gh("/git/ref/heads/main")).object.sha;
  const prs = await gh("/pulls?state=open&base=main&per_page=100");
  let blind = 0;
  let refreshed = 0;
  for (const pr of prs) {
    const head = pr.head.sha;
    try {
      const checks = [];
      for (let page = 1; page <= 10; page++) {
        const batch = (await gh(`/commits/${head}/check-runs?filter=latest&per_page=100&page=${page}`)).check_runs ?? [];
        checks.push(...batch);
        if (batch.length < 100) break;
      }
      const compare = await gh(`/compare/${main}...${head}`);
      const [verdict, why] = judge(pr, checks, compare, required);
      if (verdict === "REFRESH" && refreshed < MAX_REFRESH) {
        const r = await fetch(`${API}/pulls/${pr.number}/update-branch`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "lightspeed-land", "Content-Type": "application/json" },
          body: JSON.stringify({ expected_head_sha: head }),
        });
        refreshed += 1;
        console.log(`REFRESH #${pr.number} ${why} -> HTTP ${r.status}`);
        continue;
      }
      if (verdict !== "READY") {
        console.log(`${verdict.padEnd(7)} #${pr.number} ${why}`);
        continue;
      }
      const files = (await gh(`/pulls/${pr.number}/files?per_page=100`)).map((f) => f.filename);
      const tree = (await gh(`/git/commits/${head}`)).tree.sha;
      const c = {
        candidate_id: `pr-${pr.number}-${head}`,
        base_main_sha: main,
        tree_sha: tree,
        commit_sha: head,
        producer_id: `pr-author:${pr.user.login}`,
        verifier_id: VERIFIER_ID,
        cert_sig: "",
        paths: files,
        pr: pr.number,
      };
      c.cert_sig = await certificateSig(process.env.VERIFIER_KEY, c);
      if (files.some(isGuardedPath)) {
        console.log(`SEAL    #${pr.number} touches a guarded path; it lands with the founder's seal`);
        continue;
      }
      const admitted = await edge("/admit", process.env.ADMIT_TOKEN, c);
      if (admitted.status !== 200 && admitted.body.code !== "FC_DUPLICATE_CANDIDATE") {
        console.log(`REFUSED #${pr.number} admit ${admitted.status} ${JSON.stringify(admitted.body)}`);
        continue;
      }
      const promoted = await edge("/promote", process.env.PROMOTE_TOKEN, { candidate_id: c.candidate_id, promoter_id: PROMOTER_ID });
      console.log(`${promoted.status === 200 ? "LANDED " : "REFUSED"} #${pr.number} ${JSON.stringify(promoted.body)}`);
      if (promoted.status === 200) return 0; // one landing per run: every other head is now behind main
    } catch (e) {
      blind += 1;
      console.log(`BLIND   #${pr.number} ${String(e.message || e)}`);
    }
  }
  return blind && blind === prs.length ? 2 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((rc) => process.exit(rc), (e) => { console.log(`BLIND   lightspeed-land ${String(e.message || e)}`); process.exit(2); });
}
