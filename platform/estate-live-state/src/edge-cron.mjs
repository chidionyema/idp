// The edge's own clock for jobs GitHub's cron cannot keep (idp#9260): GitHub's `schedule:` ran the AI Studio
// mirror twice in nine hours against a declared every-15-minutes. The worker already wakes every minute
// (wrangler.toml [triggers]). It holds NO cadence of its own: the cadence of a workflow is the `on.schedule`
// cron the workflow declares, read from main each minute, so the estate has one declaration of when a thing
// runs (bin/estate-clocks reads the same lines). wrangler.toml EDGE_CLOCKED only names which workflows the
// edge keeps. A workflow that declares no schedule, or one this parser cannot read exactly, is refused by
// name, never guessed. Dispatch needs the estate App's actions:write, read back from GitHub, never assumed.
// Every minute the clock returns a beat for /syncs, so a dead clock is visible to the founder within minutes.

const RANGE = { min: 0, max: 59 };

/** The minutes-of-hour a cron's minute field names, or null when it is not a form read exactly. Other four fields must be "*". */
export function minutesOf(cron) {
  const f = String(cron).trim().split(/\s+/);
  if (f.length !== 5 || f.slice(1).some((x) => x !== "*")) return null;
  const out = new Set();
  for (const part of f[0].split(",")) {
    const m = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) return null;
    const star = part.startsWith("*");
    const lo = star ? RANGE.min : Number(m[1]);
    const hi = star ? RANGE.max : m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? RANGE.max : lo;
    const step = m[3] !== undefined ? Number(m[3]) : 1;
    if (!(lo >= RANGE.min && hi <= RANGE.max && lo <= hi && step >= 1)) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** The cron strings a workflow file declares under on.schedule. */
export const declaredCrons = (yml) => [...String(yml).matchAll(/^\s*-\s*cron:\s*["']?([^"'#\n]+?)["']?\s*(?:#.*)?$/gm)].map((m) => m[1].trim());

/** "a.yml, b.yml" -> ["a.yml","b.yml"]; only plain workflow file names are admitted. */
export const clockedFiles = (raw) => String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const FILE = /^[A-Za-z0-9._-]+\.ya?ml$/;

/** Is any declared cron due in the minute that contains nowMs? null when a cron cannot be read exactly. */
export function dueNow(crons, nowMs) {
  const minute = new Date(nowMs).getUTCMinutes();
  let due = false;
  for (const c of crons) {
    const m = minutesOf(c);
    if (!m) return null;
    if (m.has(minute)) due = true;
  }
  return due;
}

/**
 * One minute of the edge clock. gh is githubReader(...) or null. Returns { results, beat }: results name every
 * workflow acted on or refused; beat is the /syncs heartbeat for this minute (REFUSED when anything refused).
 */
export async function runEdgeCrons({ gh, nowMs, files, recoverRelease }) {
  const results = [];
  const list = files ?? [];
  const refuse = (file, error) => results.push({ name: file, ok: false, error });
  for (const file of list) {
    if (!FILE.test(file)) { refuse(file, "not a workflow file name"); continue; }
    if (!gh) { refuse(file, "GitHub App not provisioned"); continue; }
    const src = await gh.workflowSource(file);
    if (!src.ok) { refuse(file, src.error); continue; }
    const crons = declaredCrons(src.data);
    if (!crons.length) { refuse(file, "declares no on.schedule cron, so the edge has no cadence for it"); continue; }
    const due = dueNow(crons, nowMs);
    if (due === null) { refuse(file, `cron not readable exactly: ${crons.join(" | ")}`); continue; }
    if (!due) continue;
    // This existing workflow's clock is a bounded cancellation-recovery wake,
    // not unconditional dispatch. No new cadence or runner is introduced.
    if(file==="estate-live-state-release.yml"){
      if(typeof recoverRelease!=="function"){refuse(file,"release recovery custody unavailable");continue;}
      const r=await recoverRelease();
      const ok=!["UNKNOWN","REFUSED","DISPATCH_UNCONFIRMED","RECOVERY_REQUIRES_CAUSAL_REPAIR","RECOVERY_REQUIRES_EFFECT_RECONCILIATION"].includes(r?.state);
      results.push({name:file,ok,dispatched:r?.dispatched===true,state:r?.state??"UNKNOWN",...(ok?{}:{error:r?.reason??r?.state??"UNKNOWN"})});
      continue;
    }
    const perms = await gh.tokenPermissions();
    if (!perms.ok) { refuse(file, perms.error); continue; }
    if (perms.data?.actions !== "write") { refuse(file, `installation token lacks actions:write (actions: ${perms.data?.actions ?? "none"})`); continue; }
    const d = await gh.dispatchWorkflow(file);
    if (d.ok) results.push({ name: file, ok: true }); else refuse(file, d.error);
  }
  const refused = results.filter((r) => !r.ok).length;
  const dispatched = results.filter((r) => r.ok && r.dispatched !== false).length;
  const beat = {
    entity_id: "sync:edge-clock",
    tempo_kind: refused ? "anomaly" : "heartbeat",
    verdict: refused ? "REFUSED" : "OK",
    exit_code: refused ? 1 : 0,
    source: "edge-clock",
    device_ts: nowMs,
    interval_s: 60,
    metrics: { clocked: list.length, dispatched_this_minute: dispatched, refused_this_minute: refused, refusals: results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.error}`).slice(0, 5), release_recovery: results.find(r=>r.name==="estate-live-state-release.yml")?.state??null },
  };
  return { results, beat };
}
