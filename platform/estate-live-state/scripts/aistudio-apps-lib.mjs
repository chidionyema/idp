// AI Studio apps are private GitHub repos named ais-<8 hex>-<slug>, written by AI Studio itself. Their
// source is the work to ingest. Ingest here is private custody and nothing else: each app's default-branch
// head is mirrored to refs/heads/aistudio/<id> of one private custody repo, and an app is ingested exactly
// when that ref equals its head. No ledger to lose: the refs ARE the record. Nothing is executed, and
// nothing goes toward the public idp repository (the public-release fence is a separate, later promotion).
// Pure and injectable (fetchFn, run, now) so every failure mode is testable with no network.

export const APP_PREFIX = "ais-";
export const CUSTODY_REPO = "chidionyema/gemini-sync";
export const CUSTODY_REF_PREFIX = "aistudio/";
export const MIRROR_CAP = 25;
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
  for (let page = 1; page <= 10; page += 1) {
    const r = await gh(fetchFn, token, `/installation/repositories?per_page=100&page=${page}`);
    if (!r.ok) return { ok: false, reason: r.reason };
    const batch = Array.isArray(r.body?.repositories) ? r.body.repositories : null;
    if (!batch) return { ok: false, reason: "installation answer had no repositories" };
    for (const x of batch) {
      const id = appId(x?.name);
      if (id && x.name.startsWith(APP_PREFIX)) {
        repos.push({ id, name: x.name, full_name: x.full_name, private: x.private === true, default_branch: x.default_branch || "main", pushed_at: x.pushed_at ?? null });
      } else if (typeof x?.name === "string" && x.name.startsWith(APP_PREFIX)) {
        unparsed.push(x.name); // an ais- repo this module cannot name an id for is a finding, never a silent skip
      }
    }
    if (batch.length < 100) break;
  }
  return { ok: true, repos, unparsed };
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
