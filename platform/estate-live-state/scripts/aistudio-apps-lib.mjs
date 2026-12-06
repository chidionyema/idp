// AI Studio apps are private GitHub repos named ais-<8 hex>-<slug>, written by AI Studio itself. Their
// source is the work to ingest. Ingest here is private custody and nothing else: each app's default-branch
// head is mirrored to refs/heads/aistudio/<id> of one private custody repo, and an app is ingested exactly
// when that ref equals its head. No ledger to lose: the refs ARE the record. Nothing is executed, and
// nothing goes toward the public idp repository (the public-release fence is a separate, later promotion).
// Pure and injectable (fetchFn, run, now) so every failure mode is testable with no network.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const APP_PREFIX = "ais-";
export const CUSTODY_REPO = "chidionyema/gemini-sync";
export const CUSTODY_REF_PREFIX = "aistudio/";
export const MIRROR_CAP = 64;
const API = "https://api.github.com";

// AI Studio names an app ais-<8 hex>-<slug>, and an app with no title yet ais-<8 hex> alone: both are apps.
export const appId = (name) => /^ais-([0-9a-f]{8})(?:-|$)/.exec(String(name))?.[1] ?? null;

async function gh(fetchFn, token, path) {
  let res;
  try {
    res = await fetchFn(`${API}${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "estate-aistudio-custody" },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    return { ok: false, status: 0, reason: `GitHub unreachable: ${e.message}` };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { ok: res.ok, status: res.status, body, reason: res.ok ? "" : `GitHub answered HTTP ${res.status} for ${path.split("?")[0]}` };
}

/** Every AI Studio app repo the App can see. An empty list is a finding, not a pass. */
export async function listAppRepos({ fetchFn, token }) {
  const repos = [];
  const unparsed = [];
  const supplemental = [];
  let scanned = 0;
  let complete = false;
  for (let page = 1; page <= 100; page += 1) {
    const r = await gh(fetchFn, token, `/installation/repositories?per_page=100&page=${page}`);
    if (!r.ok) return { ok: false, reason: r.reason };
    const batch = Array.isArray(r.body?.repositories) ? r.body.repositories : null;
    if (!batch) return { ok: false, reason: "installation answer had no repositories" };
    scanned += batch.length;
    for (const x of batch) {
      if (x?.full_name?.toLowerCase() === "chidionyema/geaistudio") supplemental.push({ id: "bb30d281", name: x.name, full_name: x.full_name, private: x.private === true, default_branch: x.default_branch || "main", created_at: x.created_at ?? null, updated_at: x.updated_at ?? null, pushed_at: x.pushed_at ?? null, supplemental: true });
      const id = appId(x?.name);
      if (id && x.name.startsWith(APP_PREFIX)) {
        repos.push({ id, name: x.name, full_name: x.full_name, private: x.private === true, default_branch: x.default_branch || "main", created_at: x.created_at ?? null, updated_at: x.updated_at ?? null, pushed_at: x.pushed_at ?? null });
      } else if (typeof x?.name === "string" && x.name.startsWith(APP_PREFIX)) {
        unparsed.push(x.name); // an ais- repo this module cannot name an id for is a finding, never a silent skip
      }
    }
    if (batch.length < 100) {
      if (Number.isInteger(r.body.total_count) && scanned !== r.body.total_count) return { ok: false, reason: "installation census count changed or is incomplete" };
      complete = true; break;
    }
  }
  if (!complete) return { ok: false, reason: "installation pagination bound reached" };
  if (new Set([...repos, ...supplemental].map(x => x.id)).size !== repos.length + supplemental.length) return { ok: false, reason: "duplicate app identity" };
  return { ok: true, repos, unparsed, supplemental };
}

export async function readHead({ fetchFn, token, app }) {
  const r = await gh(fetchFn, token, `/repos/${app.full_name}/git/ref/heads/${encodeURIComponent(app.default_branch)}`);
  const sha = r.body?.object?.sha;
  if (!r.ok || !/^[0-9a-f]{40}$/.test(sha ?? "")) return { ok: false, reason: r.reason || `no head on ${app.name}` };
  return { ok: true, sha };
}

/** The custody refs, as {id: sha}. The custody repo must be private: a public one is refused, fail closed. */
export async function readCustody({ fetchFn, token, custody = CUSTODY_REPO }) {
  const meta = await gh(fetchFn, token, `/repos/${custody}`);
  if (!meta.ok) return { ok: false, reason: meta.reason };
  if (meta.body?.private !== true) return { ok: false, reason: `${custody} is not private: AI Studio source is never mirrored to a public repository` };
  const refs = await gh(fetchFn, token, `/repos/${custody}/git/matching-refs/heads/${CUSTODY_REF_PREFIX}`);
  if (!refs.ok || !Array.isArray(refs.body)) return { ok: false, reason: refs.reason || "custody refs answer was not a list" };
  const map = {};
  for (const r of refs.body) {
    const id = String(r.ref ?? "").replace(`refs/heads/${CUSTODY_REF_PREFIX}`, "");
    if (/^[0-9a-f]{8}$/.test(id) && /^[0-9a-f]{40}$/.test(r.object?.sha ?? "")) map[id] = r.object.sha;
  }
  return { ok: true, map };
}

/** GREEN needs every visible app mirrored at its current head. No apps visible, or any behind, is an anomaly. */
export function gradeCustody({ apps, custody }) {
  const behind = apps.filter((a) => custody[a.id] !== a.head);
  const newest = apps.map((a) => a.pushed_at).filter(Boolean).sort().at(-1) ?? null;
  const metrics = {
    apps: apps.length,
    mirrored: apps.length - behind.length,
    behind: behind.length,
    behind_ids: behind.slice(0, 20).map((a) => a.id),
    newest_app_push_at: newest,
  };
  if (apps.length === 0) return { tempo_kind: "anomaly", verdict: "NO_APPS_VISIBLE", exit_code: 1, metrics };
  if (behind.length > 0) return { tempo_kind: "anomaly", verdict: "PENDING_INGEST", exit_code: 1, metrics };
  return { tempo_kind: "heartbeat", verdict: "OK", exit_code: 0, metrics };
}

/**
 * Mirror one app head into private custody. The token travels in the environment (git config over env),
 * never in an argument, a URL or a log line. `run(args, env)` returns {code, out}.
 */
export async function mirrorApp({ run, token, app, head, custody = CUSTODY_REPO, tmp }) {
  const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
  const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`, GIT_TERMINAL_PROMPT: "0" };
  const dir = `${tmp}/${app.id}.git`;
  for (const args of [
    ["init", "--bare", "--quiet", dir],
    ["-C", dir, "fetch", "--quiet", "--no-tags", `https://github.com/${app.full_name}.git`, `+refs/heads/${app.default_branch}:refs/mirror/head`],
  ]) {
    const r = await run(args, env);
    if (r.code !== 0) return { ok: false, reason: `git ${args.find((a) => ["init", "fetch"].includes(a))} failed for ${app.name}` };
  }
  const push = await run(["-C", dir, "push", "--quiet", `https://github.com/${custody}.git`, `+${head}:refs/heads/${CUSTODY_REF_PREFIX}${app.id}`], env);
  if (push.code !== 0) return { ok: false, reason: `git push to custody failed for ${app.name}` };
  return { ok: true };
}

export function beatFor(entityId, grade, intervalS, now) {
  return { entity_id: entityId, tempo_kind: grade.tempo_kind, verdict: grade.verdict, exit_code: grade.exit_code, source: "aistudio-custody", device_ts: now, interval_s: intervalS, metrics: grade.metrics };
}

// Immutable branch-head snapshots live outside aistudio/<id>, so Argon's
// existing intake continues to consume only the canonical application head.
export const HISTORY_PREFIX = "aistudio-history/";
const validSha = s => /^[0-9a-f]{40}$/.test(s ?? "");
export async function readBranchInventory({ fetchFn, token, app }) {
  const branches = [];
  for (let page = 1; page <= 100; page++) {
    const r = await gh(fetchFn, token, `/repos/${app.full_name}/branches?per_page=100&page=${page}`);
    if (!r.ok || !Array.isArray(r.body)) return { ok: false, reason: r.reason || "invalid branch inventory" };
    for (const b of r.body) {
      if (typeof b.name !== "string" || !b.name || !validSha(b.commit?.sha)) return { ok: false, reason: "malformed branch" };
      branches.push({ name: b.name, sha: b.commit.sha });
    }
    if (r.body.length < 100) {
      if (new Set(branches.map(b => b.name)).size !== branches.length) return { ok: false, reason: "duplicate branch or changing pagination" };
      const head = branches.find(b => b.name === app.default_branch)?.sha;
      if (!head) return { ok: false, reason: "default branch absent" };
      return { ok: true, head, branches: branches.sort((a,b) => a.name.localeCompare(b.name)) };
    }
  }
  return { ok: false, reason: "branch pagination bound reached" };
}
export async function readHistory({ fetchFn, token }) {
  const r = await gh(fetchFn, token, "/repos/" + CUSTODY_REPO + "/git/matching-refs/heads/" + HISTORY_PREFIX);
  if (!r.ok || !Array.isArray(r.body)) return { ok: false, reason: r.reason || "history inventory unreadable" };
  const keys = new Set();
  for (const x of r.body) {
    const key = String(x.ref ?? "").replace("refs/heads/" + HISTORY_PREFIX, "");
    if (!/^[0-9a-f]{8}\/[0-9a-f]{40}$/.test(key) || !validSha(x.object?.sha) || !key.endsWith("/" + x.object.sha)) return { ok: false, reason: "immutable history reference mismatch" };
    keys.add(key);
  }
  return { ok: true, keys };
}
export const historyKey = (id, sha) => id + "/" + sha;
export function missingHistory(app, history, previous) {
  const heads = new Set(app.branches.map(b => b.sha));
  if (previous) heads.add(previous);
  return [...heads].filter(sha => !history.has(historyKey(app.id, sha)));
}
export async function archiveApp({ run, token, app, previous, history, tmp }) {
  if (!/^[0-9a-f]{8}$/.test(app.id) || !validSha(app.head) || app.branches.some(b=>!validSha(b.sha)) || (previous && !validSha(previous))) return { ok:false, reason:"invalid source identity" };
  const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
  const env = { GIT_CONFIG_COUNT:"1", GIT_CONFIG_KEY_0:"http.extraheader", GIT_CONFIG_VALUE_0:`AUTHORIZATION: basic ${auth}`, GIT_TERMINAL_PROMPT:"0" };
  const dir = join(tmp, app.id + ".history.git");
  const source = `https://github.com/${app.full_name}.git`, dest = `https://github.com/${CUSTODY_REPO}.git`;
  const missing = missingHistory(app, history, previous);
  const commands = [
    ["init","--bare","--quiet",dir],
    ["-C",dir,"fetch","--quiet","--no-tags",source,"+refs/heads/*:refs/mirror/heads/*"],
  ];
  // Preserve a previous canonical revision even if the producer force-pushed it away.
  if (previous && missing.includes(previous)) commands.push(["-C",dir,"fetch","--quiet","--no-tags",dest,`refs/heads/aistudio/${app.id}:refs/mirror/previous`]);
  for (const args of commands) if ((await run(args,env)).code !== 0) return {ok:false,reason:"source/history fetch failed"};
  const push = ["-C",dir,"push","--quiet","--atomic"];
  if (!app.supplemental && app.head !== previous) push.push(`--force-with-lease=refs/heads/aistudio/${app.id}:${previous || ""}`);
  push.push(dest,...missing.map(sha=>`${sha}:refs/heads/${HISTORY_PREFIX}${historyKey(app.id,sha)}`));
  if (!app.supplemental && app.head !== previous) push.push(`${app.head}:refs/heads/aistudio/${app.id}`);
  const result = await run(push,env);
  if (result.code !== 0) return {ok:false,reason:"atomic history/canonical push refused (" + (result.reason ? result.reason + ")" : "UNCLASSIFIED)")};
  return {ok:true};
}
export function gradeCoverage({apps, supplemental, custody, history, failures, discovered, unparsed, publicCount, missingKnown}) {
  const grade = gradeCustody({apps,custody});
  const missing = [...apps,...supplemental].filter(a=>missingHistory(a,history).length>0);
  Object.assign(grade.metrics,{
    discovered_apps:discovered, unreadable_or_changed:failures.length, unparsed_apps:unparsed,
    public_exports_excluded:publicCount, missing_known_apps:missingKnown.length,
    branch_history_pending:missing.length, observed_branches:[...apps,...supplemental].reduce((n,a)=>n+a.branches.length,0),
    supplemental_producers:supplemental.length, native_workspace_verified:0,
    coverage_scope:"visible GitHub branch heads and reachable history; native workspace not certified"
  });
  if (failures.length || unparsed || publicCount || missingKnown.length || missing.length || apps.length !== discovered || supplemental.length!==1) {
    grade.verdict="INVENTORY_GAP";grade.tempo_kind="anomaly";grade.exit_code=1;
  }
  return grade;
}
// Detailed receipt stays in private custody, not public logs or artifacts.
export async function persistCensus({run,fetchFn,token,tmp,receipt,now=Date.now()}) {
  const ref="aistudio-census", dest=`https://github.com/${CUSTODY_REPO}.git`;
  const prior=await gh(fetchFn,token,`/repos/${CUSTODY_REPO}/git/ref/heads/${ref}`);
  if ((!prior.ok && prior.status!==404) || (prior.ok && !validSha(prior.body?.object?.sha))) return {ok:false,reason:"census ref unreadable"};
  const dir=join(tmp,"census");
  const env={GIT_CONFIG_COUNT:"1",GIT_CONFIG_KEY_0:"http.extraheader",GIT_CONFIG_VALUE_0:`AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,GIT_TERMINAL_PROMPT:"0"};
  const commands=[["init","--quiet","--initial-branch="+ref,dir]];
  if(prior.ok) commands.push(["-C",dir,"fetch","--quiet","--no-tags",dest,`refs/heads/${ref}:refs/remotes/origin/${ref}`],["-C",dir,"checkout","--quiet","--detach",prior.body.object.sha]);
  for(const args of commands) if((await run(args,env)).code!==0)return {ok:false,reason:"census checkout failed"};
  const bytes=JSON.stringify(receipt,null,2)+"\n";
  const digest=createHash("sha256").update(bytes).digest("hex");
  const path=`receipts/${new Date(now).toISOString().replace(/[:.]/g,"-")}-${digest}.json`;
  mkdirSync(join(dir,"receipts"),{recursive:true});
  writeFileSync(join(dir,path),bytes,{flag:"wx"});
  for(const args of [["-C",dir,"add","--",path],["-C",dir,"-c","user.name=estate-agents[bot]","-c","user.email=estate-agents[bot]@users.noreply.github.com","commit","--quiet","-m","Record private AI Studio source census "+digest],["-C",dir,"push","--quiet",dest,`HEAD:refs/heads/${ref}`]]) {
    if((await run(args,env)).code!==0)return {ok:false,reason:"census receipt write failed"};
  }
  const check=await gh(fetchFn,token,`/repos/${CUSTODY_REPO}/contents/${path}?ref=${ref}`);
  const readback=check.ok && check.body?.encoding==="base64" ? Buffer.from(check.body.content,"base64") : null;
  if(!readback || createHash("sha256").update(readback).digest("hex")!==digest)return {ok:false,reason:"census receipt readback mismatch"};
  return {ok:true,digest};
}
