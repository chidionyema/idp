#!/usr/bin/env node
// idp-seal-gate -- the control-primitive-freeze seal is the founder's Face ID, not a line of text.
//
// Before this, deterministic-zero-agent-cicd.yml accepted any commit whose message carried a line
// starting "X-Founder-Passkey-Seal: ". Anyone who could type could write it, and the founder's real
// Face ID approval (a grant minted by live.meridianlabs.cloud only after his passkey signs the exact
// {pr, head}) was read by nothing, so an approval could never land a change.
//
// Now a protected change passes only when a grant the founder's Face ID minted names THIS pull
// request at THIS head. The seal button (bin/idp-founder-seal-link.mjs) posts the grant id on the PR
// before he taps; the id is an index, not a credential: the gate reads the grant itself from the
// live-state worker, which mints one only after verifying his WebAuthn signature (idp#9141).
//
//   node bin/idp-seal-gate.mjs --event pull_request --pr 9217 --head <sha>
//   node bin/idp-seal-gate.mjs --event push --sha <main sha>
//   node bin/idp-seal-gate.mjs --event merge_group --head-ref gh-readonly-queue/main/pr-9217-<sha>
//
// Env: GITHUB_REPOSITORY, GH_TOKEN (read PRs and comments), LIVE_STATE_READ_TOKEN,
//      LIVE_STATE_URL (default https://live.meridianlabs.cloud).
// Exit: 0 SEALED, 1 UNSEALED (refused), 2 BLIND (could not look; refused, never passed).
//
// A grant's 10-minute TTL bounds when it can be CONSUMED by a broker; the signature over an exact
// head is a permanent fact, so an expired grant still seals that head. A head that moves after the
// tap is not covered, and a grant revoked without being consumed seals nothing.

const GRANT_LINE = /founder-seal grant=(bg-[0-9a-f]{16})\b/g;
const HEX40 = /^[0-9a-f]{40}$/;

export function grantIdsFrom(comments) {
  const ids = new Set();
  for (const c of comments || []) {
    for (const m of String(c?.body ?? "").matchAll(GRANT_LINE)) ids.add(m[1]);
  }
  return [...ids];
}

/** Does this grant record seal pull request `pr` at `head`? */
export function grantSeals(record, pr, head) {
  if (!record || typeof record !== "object") return false;
  const t = record.targets?.[String(pr)];
  if (!t || t.pr !== pr || t.head !== head) return false;
  // consumed = used as approved; revoked without consumption = withdrawn
  if (record.revoked && !t.consumed) return false;
  if (t.revoked_at && !t.consumed) return false;
  return true;
}

export function judge({ pr, head, grants }) {
  if (!Number.isInteger(pr) || pr <= 0 || !HEX40.test(String(head ?? ""))) {
    return { verdict: "BLIND", code: 2, reason: "no pull request and head to judge" };
  }
  const hit = (grants || []).find((g) => grantSeals(g, pr, head));
  if (hit) return { verdict: "SEALED", code: 0, reason: `founder Face ID grant ${hit.grant_id} for PR #${pr} @ ${head}` };
  return {
    verdict: "UNSEALED",
    code: 1,
    reason: `no founder Face ID grant names PR #${pr} @ ${head} (send one: founder-faceid seal ${pr})`,
  };
}

export function prFromQueueRef(ref) {
  const m = String(ref ?? "").match(/\/pr-(\d+)-/);
  return m ? Number(m[1]) : null;
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[++i];
    if (k === "--event") out.event = v;
    else if (k === "--pr") out.pr = Number(v);
    else if (k === "--head") out.head = v;
    else if (k === "--sha") out.sha = v;
    else if (k === "--head-ref") out.headRef = v;
    else throw new Error(`unknown argument ${k}`);
  }
  return out;
}

export function makeIo({ fetchImpl = fetch, env = process.env } = {}) {
  const repo = env.GITHUB_REPOSITORY || "chidionyema/idp";
  const ghHeaders = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    ...(env.GH_TOKEN ? { authorization: `Bearer ${env.GH_TOKEN}` } : {}),
  };
  const gh = async (path) => {
    const r = await fetchImpl(`https://api.github.com/repos/${repo}/${path}`, {
      headers: ghHeaders,
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`github ${path} ${r.status}`);
    return r.json();
  };
  const live = (env.LIVE_STATE_URL || "https://live.meridianlabs.cloud").replace(/\/$/, "");
  return {
    pull: (pr) => gh(`pulls/${pr}`),
    pullsForCommit: (sha) => gh(`commits/${sha}/pulls`),
    comments: async (pr) => {
      const all = [];
      for (let page = 1; page <= 10; page++) {
        const batch = await gh(`issues/${pr}/comments?per_page=100&page=${page}`);
        all.push(...batch);
        if (batch.length < 100) break;
      }
      return all;
    },
    grant: async (id) => {
      if (!env.LIVE_STATE_READ_TOKEN) throw new Error("LIVE_STATE_READ_TOKEN is not set");
      const r = await fetchImpl(`${live}/auth/passkey/grant/status?grant_id=${encodeURIComponent(id)}`, {
        headers: { authorization: `Bearer ${env.LIVE_STATE_READ_TOKEN}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`live-state grant status ${r.status}`);
      return (await r.json()).grant ?? null;
    },
  };
}

/** Resolve the pull request and the head the founder must have sealed, for each trigger. */
export async function resolveTarget(args, io) {
  if (args.event === "pull_request") return { pr: args.pr, head: args.head };
  if (args.event === "merge_group") {
    const pr = prFromQueueRef(args.headRef);
    if (!pr) return { pr: null, head: null };
    return { pr, head: (await io.pull(pr)).head.sha };
  }
  if (args.event === "push") {
    const pulls = await io.pullsForCommit(args.sha);
    const merged = (pulls || []).find((p) => p.merged_at && p.merge_commit_sha === args.sha) || (pulls || [])[0];
    if (!merged) return { pr: null, head: null };
    return { pr: merged.number, head: merged.head.sha };
  }
  return { pr: null, head: null };
}

export async function run(args, io) {
  const { pr, head } = await resolveTarget(args, io);
  if (!pr) return judge({ pr, head, grants: [] });
  const ids = grantIdsFrom(await io.comments(pr));
  const grants = [];
  for (const id of ids) {
    const g = await io.grant(id);
    if (g) grants.push(g);
  }
  return judge({ pr, head, grants });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (async () => {
    let out;
    try {
      out = await run(parseArgs(process.argv.slice(2)), makeIo());
    } catch (err) {
      out = { verdict: "BLIND", code: 2, reason: String(err?.message || err) };
    }
    process.stdout.write(`${out.verdict.padEnd(8)} seal  ${out.reason}\n`);
    process.exit(out.code);
  })();
}
