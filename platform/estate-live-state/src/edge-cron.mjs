// The edge's own clock for jobs GitHub's cron cannot keep (idp#9260): GitHub's `schedule:` ran the AI Studio
// mirror twice in nine hours against a declared every-15-minutes. The worker already wakes every minute
// (wrangler.toml [triggers]); this file decides which workflows are due that minute and asks GitHub to run
// them with the estate App's installation token (workflow_dispatch needs actions:write, and the token's real
// permissions are read back from GitHub, never assumed). A refusal is returned and logged, never swallowed:
// the mirror's own heartbeat on /syncs goes stale when no run arrives, so a dead clock is visible there.

export const EDGE_CRONS = Object.freeze([
  Object.freeze({ name: "aistudio-apps-sync", workflow: "aistudio-apps-sync.yml", everyMinutes: 15 }),
]);

/** The crons due in the minute that contains nowMs: aligned to the epoch, so :00 :15 :30 :45 for 15. */
export const dueCrons = (nowMs, crons = EDGE_CRONS) => crons.filter((c) => Math.floor(nowMs / 60_000) % c.everyMinutes === 0);

/** Dispatch every due workflow. gh is githubReader(...) or null (App not provisioned: reported, never silent). */
export async function runEdgeCrons({ gh, nowMs, crons = EDGE_CRONS }) {
  const due = dueCrons(nowMs, crons);
  const out = [];
  for (const c of due) {
    if (!gh) { out.push({ name: c.name, ok: false, error: "GitHub App not provisioned" }); continue; }
    const perms = await gh.tokenPermissions();
    if (!perms.ok) { out.push({ name: c.name, ok: false, error: perms.error }); continue; }
    if (perms.data?.actions !== "write") { out.push({ name: c.name, ok: false, error: `installation token lacks actions:write (actions: ${perms.data?.actions ?? "none"})` }); continue; }
    const d = await gh.dispatchWorkflow(c.workflow);
    out.push(d.ok ? { name: c.name, ok: true } : { name: c.name, ok: false, error: d.error });
  }
  return out;
}
