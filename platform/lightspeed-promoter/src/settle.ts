// Delivery settlement (#9284, Meridian 2300: "No deployment obligation is settled without verified
// operational effect"). LightSpeed does not judge production itself: production-proof.yml, a job that
// did not deploy, marks production-proof/<surface> on the deployed commit. LightSpeed reads those marks
// and settles the delivery only when every surface that shipped is proven. Recovery in flight
// (production-recovery/<surface> pending) keeps the obligation open; it is never abandoned.

export type Status = { context: string; state: string; description?: string };
export type Verdict = "SETTLED" | "FAILED" | "RECOVERING" | "PENDING" | "UNPROVEN";

export interface Settlement {
  sha: string;
  verdict: Verdict;
  settled: boolean;
  surfaces: Record<string, { proof: string; recovery?: string; why?: string }>;
}

const PROOF = "production-proof/";
const RECOVERY = "production-recovery/";

/** Pure: the statuses GitHub holds for one commit, newest first per context, to one verdict. */
export function settle(sha: string, statuses: Status[]): Settlement {
  const surfaces: Settlement["surfaces"] = {};
  const seen = new Set<string>();
  for (const s of statuses) {
    if (seen.has(s.context)) continue; // the combined-status API lists the newest per context first
    seen.add(s.context);
    if (s.context.startsWith(PROOF)) {
      const name = s.context.slice(PROOF.length);
      surfaces[name] = { ...(surfaces[name] ?? {}), proof: s.state, ...(s.description ? { why: s.description } : {}) };
    } else if (s.context.startsWith(RECOVERY)) {
      const name = s.context.slice(RECOVERY.length);
      surfaces[name] = { proof: surfaces[name]?.proof ?? "pending", ...(surfaces[name] ?? {}), recovery: s.state };
    }
  }
  const all = Object.values(surfaces);
  let verdict: Verdict;
  if (all.length === 0) verdict = "UNPROVEN";
  else if (all.every((x) => x.proof === "success")) verdict = "SETTLED";
  else if (all.some((x) => x.proof !== "success" && x.recovery === "pending")) verdict = "RECOVERING";
  else if (all.some((x) => x.proof === "failure" || x.proof === "error")) verdict = "FAILED";
  else verdict = "PENDING";
  return { sha, verdict, settled: verdict === "SETTLED", surfaces };
}
