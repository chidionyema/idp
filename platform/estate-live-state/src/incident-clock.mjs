// The incident loop's clock (idp#9197). incident-loop.yml is scheduled every 15 minutes, but GitHub
// fired that schedule about once a day on 2026-12-01..04 (its last run before this: 12-03 11:44),
// so every failure in between went unclassified. The edge is the estate's clock (wrangler.toml
// [triggers], every minute): at the same minutes the workflow names it sends the repository_dispatch
// `incident-loop-tick` with the GitHub App the fleet exchange already uses. Never throws; an
// unprovisioned App or a refused dispatch is a named verdict, not a silent drop.

import { githubDispatcher } from "./github-dispatch.mjs";

export const INCIDENT_TICK_MINUTES = Object.freeze([4, 19, 34, 49]);

export function incidentTickDue(at) {
  const d = new Date(Number(at));
  return Number.isFinite(d.getTime()) && INCIDENT_TICK_MINUTES.includes(d.getUTCMinutes());
}

export async function wakeIncidentLoop(env, at) {
  const dispatch =
    env?.__incidentDispatch ??
    githubDispatcher({
      repo: env?.FLEET_REPO ?? "chidionyema/idp",
      appId: env?.FLEET_GH_APP_ID,
      privateKeyPem: env?.FLEET_GH_APP_PEM,
    });
  if (typeof dispatch !== "function") {
    console.log("incident-loop-tick BLIND: GitHub App not provisioned (FLEET_GH_APP_ID, FLEET_GH_APP_PEM)");
    return { ok: false, error: "GitHub App not provisioned" };
  }
  try {
    const r = await dispatch("incident-loop-tick", { scheduled_time: new Date(Number(at)).toISOString() });
    console.log(`incident-loop-tick ${r.ok ? "dispatched" : `FAILED ${r.error}`}`);
    return r;
  } catch (e) {
    console.log(`incident-loop-tick FAILED ${String(e?.message || e)}`);
    return { ok: false, error: String(e?.message || e) };
  }
}
