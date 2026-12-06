// LightSpeed's driver (idp#9210): certify every open pull request whose exact head is green on
// every required check and already contains live main, then admit and promote it. The promoter
// merges the PR at that head (src/engine.ts promoteThroughPr). This runs in Actions, a separate
// identity from the promoter (role separation: producer = the PR's author, verifier = this job,
// promoter = the edge). A guarded-path candidate needs the founder's seal and is reported, not forced.
//
// Env: GH_TOKEN (read), VERIFIER_KEY, ADMIT_TOKEN, PROMOTE_TOKEN, PROMOTER_URL, REPO.
// Every PR's verdict is printed; unresolved conflicts/refusals and blind reads are non-green.

import { readFileSync } from "node:fs";
import { certificateSig, isGuardedPath } from "../src/core.ts";

const REPO = process.env.REPO || "chidionyema/idp";
const API = `https://api.github.com/repos/${REPO}`;
const PROMOTER = process.env.PROMOTER_URL || "https://lightspeed.meridianlabs.cloud";
const VERIFIER_ID = "gha-lightspeed-verifier";
const PROMOTER_ID = "lightspeed-edge";
const HOLD = new Set(["hold", "do-not-merge", "wip"]);
const MAX_REFRESH = 1; // only one new candidate per invocation; avoid invalidating its neighbours
const MAX_REFRESH_REQUESTS = 1; // no speculative fan-out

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
  const missing = [...required].filter((n) => !latest.has(n));
  if (missing.length) return ["WAIT", `required check(s) not reported: ${missing.join(",")}`];
  const running = [...required].filter((n) => latest.get(n).status !== "completed");
  if (running.length) return ["WAIT", `required check(s) running: ${running.join(",")}`];
  const red = [...required].filter((n) => latest.get(n).conclusion !== "success");
  if (red.length) return ["SKIP", `required check(s) not green: ${red.join(",")}; changed source or independent causal recovery required`];
  const behind = !(compare.status === "ahead" || compare.status === "identical") || (compare.behind_by ?? 0) !== 0;
  if (behind) return ["REFRESH", `behind main by ${compare.behind_by}: merge main in, so the tree it lands is the tree it tests`];
  return ["READY", "every required check green on a head that contains main"];
}

// Query the exact PR after the list/compare snapshots. Dirty heads must go back through
// the existing producer/catalog-merge path; GitHub's update-branch cannot resolve them.
// This verifier never authors a replacement or certifies a stale tree.
export function refreshEligibility(detail, head, main) {
  if (detail.head?.sha !== head || detail.base?.sha !== main || detail.base?.ref !== "main")
    return ["STALE", "PR head or base changed"];
  if (detail.draft || (detail.labels ?? []).some(l => HOLD.has(String(l.name).toLowerCase())))
    return ["SKIP", "PR became held or draft"];
  if (detail.mergeable === false || detail.mergeable_state === "dirty")
    return ["CONFLICT", "exact head/base conflict; producer reconciliation required"];
  if (detail.mergeable !== true) return ["WAIT", "GitHub has not computed mergeability"];
  return ["ELIGIBLE", "exact head and base are mergeable"];
}

export async function guardedRefresh({head, main, read, update}) {
  const [before, why] = refreshEligibility(await read(), head, main);
  if (before !== "ELIGIBLE") return {verdict: before, why, attempted: false, accepted: false};
  const response = await update(head);
  if (response.status === 202)
    return {verdict: "REFRESH", why: "GitHub accepted refresh; new exact head must pass CI", attempted: true, accepted: true};
  if (response.status === 422) {
    const [after, detail] = refreshEligibility(await read(), head, main);
    if (after !== "ELIGIBLE")
      return {verdict: after, why: "HTTP 422: " + detail, attempted: true, accepted: false};
  }
  return {verdict: "REFUSED", why: "refresh HTTP " + response.status, attempted: true, accepted: false};
}

/** Conservative interim admission while the single-owner queue is canary-only.
 * The cap is a high-water mark, not a claim of runner capacity. Never block a
 * verified landing here: this only limits NEW refresh-generated work.
 */
export function refreshBudget(queued, pending, running) {
  const counts = [queued, pending, running];
  if (counts.some(n => !Number.isSafeInteger(n) || n < 0)) return 0;
  return queued + pending + running >= 24 ? 0 : 1;
}

export function deliveryExitCode(conflicts, blind) {
  return blind > 0 ? 2 : conflicts > 0 ? 1 : 0;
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
  let refreshRequests = 0;
  let conflicts = 0;
  let budget;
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
      if (verdict === "REFRESH") {
        if (budget === undefined) {
          try {
            const counts = await Promise.all(["queued", "pending", "in_progress"].map(async status =>
              (await gh(`/actions/runs?status=${status}&per_page=1`)).total_count
            ));
            budget = refreshBudget(...counts);
          } catch {
            budget = 0;
            blind += 1;
          }
        }
        if (refreshed >= Math.min(budget, MAX_REFRESH) || refreshRequests >= MAX_REFRESH_REQUESTS) {
          console.log(`WAIT    #${pr.number} bounded refresh capacity exhausted`);
          continue;
        }
        const outcome = await guardedRefresh({
          head, main,
          read: () => gh(`/pulls/${pr.number}`),
          update: async expected => {
            refreshRequests += 1;
            return fetch(`${API}/pulls/${pr.number}/update-branch`, {
              method: "PUT",
              headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "lightspeed-land", "Content-Type": "application/json" },
              body: JSON.stringify({ expected_head_sha: expected }),
            });
          },
        });
        if (outcome.accepted) refreshed += 1;
        if (["CONFLICT", "REFUSED"].includes(outcome.verdict)) conflicts += 1;
        console.log(`${outcome.verdict.padEnd(7)} #${pr.number} ${outcome.why}`);
        continue;
      }
      if (verdict !== "READY") {
        console.log(`${verdict.padEnd(7)} #${pr.number} ${why}`);
        continue;
      }
      const [eligible, detail] = refreshEligibility(await gh(`/pulls/${pr.number}`), head, main);
      if (eligible !== "ELIGIBLE") {
        if (eligible === "CONFLICT") conflicts += 1;
        console.log(`${eligible.padEnd(7)} #${pr.number} ${detail}`);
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
      if (promoted.status === 200) return deliveryExitCode(conflicts, blind); // preserve unresolved failures
    } catch (e) {
      blind += 1;
      console.log(`BLIND   #${pr.number} ${String(e.message || e)}`);
    }
  }
  return deliveryExitCode(conflicts, blind);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((rc) => process.exit(rc), (e) => { console.log(`BLIND   lightspeed-land ${String(e.message || e)}`); process.exit(2); });
}
