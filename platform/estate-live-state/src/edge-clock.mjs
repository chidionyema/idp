// The edge's clock for work GitHub's own schedule cannot keep (idp#9048).
//
// Measured 2026-12-04: argon-guardian-relay is `cron: "*/10 * * * *"`, yet GitHub fired it at
// 2026-12-04 08:56Z and 17:41Z only, so the public-sites watch it wakes ran twice a day and the
// "5-minute monitor" of #9048 did not exist. This Worker's cron fires every minute
// (wrangler.toml [triggers]); each EDGE_CLOCK entry is a repository_dispatch sent when the
// minute is a multiple of its period, and every tick's outcome is written to the live state
// (DIRECT when GitHub accepted it, BLIND with the reason when it did not), so a silent clock
// shows on the founder surface instead of passing for a quiet one.

import { githubDispatcher } from "./github-dispatch.mjs";

export const EDGE_CLOCK = Object.freeze([
  Object.freeze({
    event: "public-sites-watch",
    every_min: 5,
    workflow: ".github/workflows/public-sites-edge.yml",
  }),
]);

/** The entries due at this scheduled time (ms): those whose period divides the UTC minute. */
export function dueAt(scheduledTimeMs, clock = EDGE_CLOCK) {
  const t = Number(scheduledTimeMs);
  if (!Number.isFinite(t)) return [];
  const minute = Math.floor(t / 60000);
  return clock.filter((c) => Number.isInteger(c.every_min) && c.every_min > 0 && minute % c.every_min === 0);
}

/** One live-state event per dispatch attempt; BLIND carries the reason and no value. */
export function clockEvent(entry, scheduledTimeMs, result) {
  const base = {
    source: "edge-clock",
    kind: "clock",
    subject: entry.event,
    ts: Number(scheduledTimeMs),
    interval_s: entry.every_min * 60,
    evidence: "estate-live-state scheduled()",
  };
  if (result?.ok) return { ...base, status: "DIRECT", value: { dispatched: entry.workflow, every_min: entry.every_min } };
  return { ...base, status: "BLIND", value: null, reason: String(result?.error || "dispatch refused").slice(0, 200) };
}

/**
 * Dispatch every due entry and record each outcome. Never throws: a failure is a BLIND event.
 * deps.dispatch(eventType, payload) -> {ok} | {ok:false, error}; deps.clock overrides EDGE_CLOCK.
 */
export async function runEdgeClock(env, scheduledTimeMs, deps = {}) {
  const due = dueAt(scheduledTimeMs, deps.clock ?? EDGE_CLOCK);
  if (due.length === 0) return [];
  const dispatch =
    deps.dispatch ??
    githubDispatcher({
      repo: env?.FLEET_REPO ?? "chidionyema/idp",
      appId: env?.FLEET_GH_APP_ID,
      privateKeyPem: env?.FLEET_GH_APP_PEM,
    });
  const events = [];
  for (const entry of due) {
    let result;
    if (typeof dispatch !== "function") {
      result = { ok: false, error: "GitHub App not provisioned (FLEET_GH_APP_ID, FLEET_GH_APP_PEM)" };
    } else {
      try {
        result = await dispatch(entry.event, { clock: "edge", scheduled_ms: Number(scheduledTimeMs) });
      } catch (e) {
        result = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    events.push(clockEvent(entry, scheduledTimeMs, result));
  }
  if (env?.LIVE_STATE) {
    const stub = env.LIVE_STATE.get(env.LIVE_STATE.idFromName("estate"));
    await stub.fetch(
      new Request("https://live-state/append", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(events),
      }),
    );
  }
  return events;
}
