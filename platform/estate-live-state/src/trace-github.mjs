// GitHub as a writer into the trace spine (#8415). The links after the founder's words already exist
// as GitHub facts (PR -> issue, merge commit -> PR, run on main -> commit), so they are DERIVED here,
// not asked of every agent. Reads use the estate App's installation token (secrets by name only:
// FLEET_GH_APP_ID, FLEET_GH_APP_PEM); nothing in this file holds or prints a value.
//
// GitHub stamps its times in whole seconds. The spine keeps milliseconds; for these events the
// resolution of `occurred` is 1 s, and the record says so (value.occurred_resolution_ms).


const API = "https://api.github.com";
const H = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "estate-trace-spine",
});

// Runs on main whose success is a deploy.
export const DEPLOY_RE = /(release|deploy|promote|publish)/i;
export const BACKFILL_DAYS = 30;
const GH_RES_MS = 1000;

/**
 * The reader. Every call returns {ok:true, data} or {ok:false, error}; a refusal is a value the
 * caller records as BLIND, never a silent empty list.
 */
// Complete, bounded enumeration before admitting a failure batch. Newest-only pages
// starve older unhandled runs when producers outpace the four-run consumer.
export async function readFailedRuns(rest, repo, sinceIso, untilMs, maxPages = 10) {
  const start = Date.parse(sinceIso);
  if (!Number.isFinite(start) || !Number.isFinite(untilMs) || start > untilMs) return { ok: false, error: "invalid failure window" };
  const range = encodeURIComponent(new Date(start).toISOString() + ".." + new Date(untilMs).toISOString());
  const due = new Map();
  for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
    let expected = null;
    const seen = new Set();
    for (let page = 1; page <= maxPages; page++) {
      const result = await rest("GET", `/repos/${repo}/actions/runs?status=${conclusion}&created=${range}&per_page=100&page=${page}`);
      if (!result.ok) return result;
      const rows = result.data?.workflow_runs;
      const total = result.data?.total_count;
      if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < 0 || total > 1000 || (expected !== null && total !== expected)) return { ok: false, error: "failure enumeration invalid, truncated or changed: " + conclusion };
      expected = total;
      for (const run of rows) {
        if (!Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || !Number.isFinite(Date.parse(run.created_at)) || seen.has(run.id) || due.has(run.id)) return { ok: false, error: "failure identity invalid or changed: " + conclusion };
        seen.add(run.id);
        due.set(run.id, run);
      }
      if (seen.size === expected) break;
      if (rows.length < 100 || seen.size > expected || page === maxPages) return { ok: false, error: "failure enumeration incomplete: " + conclusion };
    }
  }
  const workflow_runs = [...due.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
  return { ok: true, data: { total_count: workflow_runs.length, workflow_runs } };
}

// Exact-attempt evidence is complete or explicitly unavailable. The first page is
// not the job census, and the latest attempt cannot witness an earlier failure.
export async function readRunJobs(read, repo, id, attempt, maxPages = 10) {
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(attempt) || attempt < 1 ||
      !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 20)
    return {ok:false,error:"invalid exact-attempt job census"};
  const jobs = new Map();
  let expected = null;
  for (let page=1;page<=maxPages;page++) {
    const result=await read(`/repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
    if (!result?.ok) return {ok:false,error:result?.error??"job census refused"};
    const rows=result.data?.jobs,total=result.data?.total_count;
    if (!Array.isArray(rows)||rows.length>100||!Number.isSafeInteger(total)||total<0||
        total>maxPages*100||(expected!==null&&total!==expected))
      return {ok:false,error:"job census malformed, truncated or changed"};
    expected=total;
    for (const job of rows) {
      if (!Number.isSafeInteger(job?.id)||job.id<1||jobs.has(job.id)||
          (job.run_id!==undefined&&job.run_id!==id)||
          (job.run_attempt!==undefined&&job.run_attempt!==attempt))
        return {ok:false,error:"job identity invalid, duplicated or mismatched"};
      jobs.set(job.id,job);
    }
    if(jobs.size===expected)return {ok:true,data:{total_count:expected,jobs:[...jobs.values()]}};
    if(jobs.size>expected||rows.length<100)return {ok:false,error:"incomplete job census"};
  }
  return {ok:false,error:"job census bound exhausted"};
}

export function githubReader({ repo, appId, privateKeyPem, fetchImpl = (u, i) => fetch(u, i), now = Date.now }) {
  if (!repo || !appId || !privateKeyPem) return null;
  const [owner, name] = repo.split("/");
  let cached = null;
  let installationId = null;
  let slug = null;
  async function token() {
    const t = now();
    if (cached && cached.expiresAt - t > 5 * 60 * 1000) return cached.token;
    // Loaded on first use: the edge bundles it; a reader of this module elsewhere (the second
    // home's verifier, any Node without TypeScript) never needs the signer.
    const { signGithubAppJwt } = await import("../../lightspeed-promoter/src/github.ts");
    const jwt = await signGithubAppJwt(String(appId), privateKeyPem, Math.floor(t / 1000));
    if (installationId === null) {
      const r = await fetchImpl(`${API}/repos/${repo}/installation`, { headers: H(jwt) });
      if (!r.ok) throw new Error(`installation lookup HTTP ${r.status}`);
      const inst = await r.json();
      installationId = inst.id;
      slug = typeof inst.app_slug === "string" ? inst.app_slug : null;
    }
    // No permissions narrowing in the request: the installation's own grant is the ceiling, and a
    // call the App may not make fails with GitHub's own status, recorded as such.
    const r = await fetchImpl(`${API}/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: { ...H(jwt), "Content-Type": "application/json" },
      body: JSON.stringify({ repositories: [name] }),
    });
    if (!r.ok) throw new Error(`token mint HTTP ${r.status}`);
    const d = await r.json();
    const exp = Date.parse(d.expires_at ?? "");
    // What the installation actually granted, from GitHub's own answer, not from a request.
    cached = { token: d.token, expiresAt: Number.isFinite(exp) ? exp : t + 50 * 60 * 1000, permissions: d.permissions ?? {} };
    return cached.token;
  }
  async function rest(method, path, body) {
    try {
      const r = await fetchImpl(`${API}${path}`, {
        method,
        headers: { ...H(await token()), ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (r.status === 204) return { ok: true, status: 204, data: null };
      const data = await r.json().catch(() => null);
      return r.ok ? { ok: true, status: r.status, data } : { ok: false, status: r.status, error: `${method} ${path.split("?")[0]} HTTP ${r.status}` };
    } catch (err) {
      return { ok: false, status: 0, error: String(err?.message ?? err).slice(0, 200) };
    }
  }
  async function graphql(query, variables) {
    const r = await rest("POST", "/graphql", { query, variables: { owner, name, ...variables } });
    if (!r.ok) return r;
    if (r.data?.errors?.length) return { ok: false, status: 200, error: `graphql: ${String(r.data.errors[0]?.message).slice(0, 160)}` };
    return { ok: true, data: r.data?.data };
  }
  return {
    repo,
    rest,
    graphql,
    openPrs: () => graphql(OPEN_PRS, {}).then((r) => (r.ok ? { ok: true, data: r.data.repository.pullRequests.nodes } : r)),
    mergedOn: (day, after) => graphql(MERGED_ON, { q: `repo:${repo} is:pr is:merged merged:${day}`, after: after ?? null }),
    runsOn: (day, page) => rest("GET", `/repos/${repo}/actions/runs?branch=main&created=${day}&per_page=100&page=${page}&exclude_pull_requests=true`),
    pull: (n) => rest("GET", `/repos/${repo}/pulls/${n}`),
    workflowSource: async (file) => {
      const r = await rest("GET", `/repos/${repo}/contents/.github/workflows/${file}?ref=main`);
      if (!r.ok) return r;
      try { return { ok: true, data: atob(String(r.data?.content ?? "").replace(/\s/g, "")) }; } catch { return { ok: false, error: `workflow ${file} content not decodable` }; }
    },
    dispatchWorkflow: (file) => rest("POST", `/repos/${repo}/actions/workflows/${file}/dispatches`, { ref: "main" }),
    workflowRuns: (file, sinceIso) => rest("GET", `/repos/${repo}/actions/workflows/${file}/runs?created=%3E%3D${encodeURIComponent(sinceIso)}&per_page=30`),
    repoInfo: () => rest("GET", `/repos/${repo}`),
    failedRuns: (sinceIso) => readFailedRuns(rest, repo, sinceIso, now()),
    runAttempt: (id, attempt) => rest("GET", `/repos/${repo}/actions/runs/${id}/attempts/${attempt}`),
    runJobs: (id, attempt) => readRunJobs(path=>rest("GET",path),repo,id,attempt),
    commit: (sha) => rest("GET", `/repos/${repo}/commits/${sha}`),
    tokenPermissions: async () => {
      try {
        await token();
        return { ok: true, data: cached.permissions };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err).slice(0, 200) };
      }
    },
    botLogin: async () => {
      try {
        await token();
        return slug ? { ok: true, data: `${slug}[bot]` } : { ok: false, error: "installation names no app slug" };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err).slice(0, 200) };
      }
    },
  };
}

const CHECKS = `commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100){nodes{__typename
  ... on CheckRun{name conclusion status startedAt completedAt}
  ... on StatusContext{context state createdAt}}}}}}}`;

export const OPEN_PRS = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  pullRequests(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{
    number title body isDraft createdAt updatedAt headRefOid headRefName ${CHECKS}}}}}`;

export const MERGED_ON = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:50,after:$after){
  pageInfo{hasNextPage endCursor}
  nodes{... on PullRequest{number title body createdAt mergedAt closedAt headRefOid mergeCommit{oid}}}}}`;


// ------------------------------------------------------------------------------------ mapping

const ms = (iso) => {
  const v = Date.parse(iso ?? "");
  return Number.isFinite(v) ? v : null;
};

/** Obligations a PR declares: refs in its title, and Claim/Closes/Fixes/Resolves lines in its body. */
export function issueRefs(pr) {
  const refs = new Set();
  for (const m of String(pr.title ?? "").matchAll(/#(\d{2,6})\b/g)) refs.add(Number(m[1]));
  for (const m of String(pr.body ?? "").matchAll(/^\s*(?:Claim|Closes|Fixes|Resolves|Refs)\s*:?\s*(?:[\w.-]+\/[\w.-]+)?#(\d{2,6})\b/gim)) refs.add(Number(m[1]));
  refs.delete(Number(pr.number));
  return [...refs].slice(0, 8);
}

/** The time the head went green: the latest completion among its checks, when the rollup is SUCCESS. */
export function greenAt(pr) {
  const roll = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  if (!roll || roll.state !== "SUCCESS") return null;
  let last = null;
  for (const c of roll.contexts?.nodes ?? []) {
    const t = ms(c.completedAt ?? c.createdAt);
    if (t !== null && (last === null || t > last)) last = t;
  }
  return last;
}

/** Spine events for one pull request, as GitHub knows it at `nowMs`. */
export function prEvents(pr, nowMs, source = "github-live") {
  const n = Number(pr.number);
  const ent = `pr:${n}`;
  const out = [];
  const base = (id, kind, occurred, extra = {}) => ({
    id,
    source,
    kind,
    entity: ent,
    t: { occurred, observed: Math.max(occurred, nowMs) },
    value: { occurred_resolution_ms: GH_RES_MS, ...(extra.value ?? {}) },
    ...extra,
  });
  const opened = ms(pr.createdAt);
  if (opened !== null) {
    out.push(
      base(`gh:pr:${n}:opened`, "pr.opened", opened, {
        stage: "claimed",
        links: issueRefs(pr).map((k) => ({ rel: "part_of", to: `issue:${k}` })),
        value: { title: String(pr.title ?? "").slice(0, 140) },
      }),
    );
  }
  const head = String(pr.headRefOid ?? "");
  const green = greenAt(pr);
  if (green !== null && head) {
    out.push(base(`gh:pr:${n}:gated:${head.slice(0, 12)}`, "pr.gated", green, { stage: "gated", value: { head } }));
  }
  const merged = ms(pr.mergedAt);
  if (merged !== null) {
    out.push(base(`gh:pr:${n}:merged`, "pr.merged", merged, { stage: "merged" }));
    const mc = pr.mergeCommit?.oid;
    if (mc) {
      out.push({
        id: `gh:commit:${mc}`,
        source,
        kind: "commit.landed",
        entity: `commit:${mc}`,
        t: { occurred: merged, observed: Math.max(merged, nowMs) },
        links: [{ rel: "part_of", to: ent }],
        value: { occurred_resolution_ms: GH_RES_MS },
      });
    }
  } else if (ms(pr.closedAt) !== null) {
    out.push(base(`gh:pr:${n}:closed`, "pr.closed", ms(pr.closedAt)));
  }
  return out;
}

/** Spine events for one workflow run on main: deploys (success) and failures (consequential). */
export function runEvents(run, nowMs, source = "github-live") {
  if (run?.head_branch !== "main" || run.status !== "completed") return [];
  const ended = ms(run.updated_at);
  if (ended === null) return [];
  const link = run.head_sha ? [{ rel: "derived_from", to: `commit:${run.head_sha}` }] : [];
  const common = {
    source,
    entity: `run:${run.id}`,
    t: { occurred: ended, observed: Math.max(ended, nowMs) },
    links: link,
  };
  const name = String(run.name ?? run.path ?? "");
  if (run.conclusion === "success" && DEPLOY_RE.test(name)) {
    return [{ ...common, id: `gh:run:${run.id}:deployed`, kind: "run.deployed", stage: "deployed", value: { workflow: name.slice(0, 80), occurred_resolution_ms: GH_RES_MS } }];
  }
  if (run.conclusion === "failure") {
    return [
      {
        ...common,
        id: `gh:run:${run.id}:failed`,
        kind: "run.failed",
        value: { workflow: name.slice(0, 80), occurred_resolution_ms: GH_RES_MS },
      },
    ];
  }
  return [];
}

/** ISO day, UTC. */
export const dayOf = (msv) => new Date(msv).toISOString().slice(0, 10);

/**
 * The replay cursor. It walks day by day from (start - BACKFILL_DAYS) to today, merged PRs then
 * runs, one page per step. The window is where replay STARTS, not a limit: after today it keeps
 * following the present, and `older` lets mining run further back without changing the record.
 */
export function nextCursor(cursor, nowMs) {
  return cursor ?? { day: dayOf(nowMs - BACKFILL_DAYS * 86_400_000), phase: "prs", after: null, page: 1, done: false };
}

export function advanceCursor(c, { hasMore, endCursor }, nowMs) {
  if (c.phase === "prs") {
    if (hasMore) return { ...c, after: endCursor };
    return { ...c, phase: "runs", after: null, page: 1 };
  }
  if (hasMore) return { ...c, page: c.page + 1 };
  const today = dayOf(nowMs);
  if (c.day >= today) return { ...c, phase: "prs", after: null, page: 1, done: true };
  const next = dayOf(Date.parse(`${c.day}T00:00:00Z`) + 86_400_000);
  return { ...c, day: next, phase: "prs", after: null, page: 1 };
}

/** One replay step: fetch one page, map it, advance. Returns {events, cursor, error?}. */
export async function replayStep(gh, cursor, nowMs) {
  const c = nextCursor(cursor, nowMs);
  // Once caught up, revisit only today (merges and runs of the last day keep arriving).
  const cur = c.done ? { ...c, day: dayOf(nowMs) } : c;
  const source = c.done ? "github-live" : "github-replay";
  const keep = (next) => (c.done ? { ...next, done: true } : next);
  if (cur.phase === "prs") {
    const r = await gh.mergedOn(cur.day, cur.after);
    if (!r.ok) return { events: [], cursor: c, error: r.error };
    const s = r.data.search;
    const events = s.nodes.filter((p) => p && p.number).flatMap((p) => prEvents(p, nowMs, source));
    return { events, cursor: keep(advanceCursor(cur, { hasMore: s.pageInfo.hasNextPage, endCursor: s.pageInfo.endCursor }, nowMs)) };
  }
  const r = await gh.runsOn(cur.day, cur.page);
  if (!r.ok) return { events: [], cursor: c, error: r.error };
  const runs = r.data?.workflow_runs ?? [];
  const events = runs.flatMap((run) => runEvents(run, nowMs, source));
  return { events, cursor: keep(advanceCursor(cur, { hasMore: runs.length === 100 }, nowMs)) };
}

/**
 * Mining further back once the present is followed: one page per step, day by day backwards from
 * the start of the replay window to the repository's creation day. 30 days is where replay starts;
 * this is where it stops being a limit.
 */
export async function olderStep(gh, older, nowMs) {
  let o = older;
  if (!o) {
    const info = await gh.repoInfo();
    if (!info.ok) return { events: [], older: null, error: `repository info: ${info.error}` };
    const floor = String(info.data?.created_at ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(floor)) return { events: [], older: null, error: "repository has no creation date" };
    o = { day: dayOf(nowMs - (BACKFILL_DAYS + 1) * 86_400_000), floor, phase: "prs", after: null, page: 1, done: false };
  }
  if (o.done) return { events: [], older: o };
  if (o.phase === "prs") {
    const r = await gh.mergedOn(o.day, o.after);
    if (!r.ok) return { events: [], older: o, error: r.error };
    const s = r.data.search;
    const events = s.nodes.filter((p) => p && p.number).flatMap((p) => prEvents(p, nowMs, "github-history"));
    return { events, older: s.pageInfo.hasNextPage ? { ...o, after: s.pageInfo.endCursor } : { ...o, phase: "runs", after: null, page: 1 } };
  }
  const r = await gh.runsOn(o.day, o.page);
  if (!r.ok) return { events: [], older: o, error: r.error };
  const runs = r.data?.workflow_runs ?? [];
  const events = runs.flatMap((run) => runEvents(run, nowMs, "github-history"));
  if (runs.length === 100) return { events, older: { ...o, page: o.page + 1 } };
  if (o.day <= o.floor) return { events, older: { ...o, done: true } };
  return { events, older: { ...o, day: dayOf(Date.parse(`${o.day}T00:00:00Z`) - 86_400_000), phase: "prs", after: null, page: 1 } };
}
