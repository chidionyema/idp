#!/usr/bin/env node
// The control-primitive freeze, judged by the founder's Face ID (idp#9221).
//
// A change to a control primitive (workflows, CODEOWNERS, the DoF registry, the genesis protocols)
// passes only when the founder approved THIS head of THIS pull request with Face ID: a grant minted
// by verifyFounderSeal over a manifest that names {pr, head}. The old rule accepted any commit
// message line starting "X-Founder-Passkey-Seal: ", which is text an agent can type.
//
// Env: BASE, HEAD (the authored head), PR (on pull_request), REPO, GH_TOKEN (read),
//      LIVE_STATE_URL (default https://live.meridianlabs.cloud), LIVE_STATE_READ_TOKEN.
// Exit: 0 pass, 1 refused, 2 BLIND (cannot judge: a blind gate never passes).

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

// Solomon's policy (idp#8925, founder 2026-12-05) and this judge itself are control primitives: an
// agent may not change who is admitted, or the check that guards that, without the founder's seal.
export const PROTECTED = [
  "dof-registry",
  ".github/workflows/",
  "catalog/genesis-protocols.json",
  ".github/CODEOWNERS",
  "platform/estate-live-state/src/solomon.mjs",
  "platform/founder-passkey/freeze-check.mjs",
  // Every path bin/verify_three_proofs.py GUARDED_PATHS names (idp#8925): the pre-push check no longer
  // reads a typed seal line, so the Face ID check must cover each one (freeze-check.test.mjs).
  "catalog/dof-registry.json",
  "AGENTS.md",
];

export function protectedTouched(changed) {
  return changed.filter((f) => PROTECTED.some((p) => f === p || f.startsWith(p)));
}

/** Which approved head in these grants covers `head`: the same head, or an approved ancestor whose
 *  control primitives are byte-identical at `head` (main merged in since; nothing sealed changed).
 *  `ancestorSame(approved, head)` answers the git question; injected so it is testable. */
export function approvedHeadFor(grants, pr, head, ancestorSame) {
  const reasons = [];
  for (const g of grants) {
    const t = g?.targets?.[String(pr)];
    if (!t) continue;
    const v = sealCovers(g, pr, t.head);
    if (!v.ok) { reasons.push(v.why); continue; }
    if (t.head === head) return { ok: true, why: v.why };
    if (ancestorSame(t.head, head)) {
      return { ok: true, why: `${v.why}; ${head.slice(0, 12)} adds no control-primitive change since` };
    }
    reasons.push(`approved head ${t.head.slice(0, 12)} is not an ancestor of ${head.slice(0, 12)} with the same control primitives`);
  }
  return { ok: false, why: reasons.length ? reasons.join("; ") : `no founder Face ID approval for PR #${pr}` };
}

/** Does this grant record carry the founder's approval of exactly {pr, head}? */
export function sealCovers(grant, pr, head) {
  if (!grant || typeof grant !== "object") return { ok: false, why: "no grant for this head" };
  if (!grant.sealed_by) return { ok: false, why: `grant ${grant.grant_id} was not minted by a Face ID assertion` };
  if (grant.revoked) return { ok: false, why: `grant ${grant.grant_id} was revoked` };
  const t = grant.targets?.[String(pr)];
  if (!t || t.head !== head) return { ok: false, why: `grant ${grant.grant_id} does not name PR #${pr} at ${head.slice(0, 12)}` };
  if (t.revoked_at) return { ok: false, why: `grant ${grant.grant_id} target PR #${pr} was revoked` };
  return { ok: true, why: `founder Face ID grant ${grant.grant_id} approves PR #${pr} at ${head.slice(0, 12)}` };
}

/** True when `approved` is an ancestor of `head` and the pull request's OWN control-primitive change
 *  is byte-identical in both.
 *
 *  With `base` (the pull request's base, current main) the judged change is `base...tip`: what the
 *  pull request itself changes. A refresh that merges main in (merge-when-green does it to every
 *  behind pull request) brings main's own workflow changes into `approved..head`, and the old
 *  whole-range comparison read those as an edit made after the founder's tap: every approval was
 *  voided by the next refresh, and the pull request went red again with nothing left to approve
 *  (the loop the founder named "chicken and egg", 2026-12-04). Without `base` the whole range is
 *  compared, which only ever refuses more. */
export function ancestorWithSamePrimitives(approved, head, base = "") {
  const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const names = (out) => out.split("\n").filter(Boolean).sort();
  try {
    try { git("cat-file", "-e", `${approved}^{commit}`); } catch { git("fetch", "-q", "--depth=200", "origin", approved); }
    git("merge-base", "--is-ancestor", approved, head);
    if (!base || /^0+$/.test(base)) {
      return git("diff", "--name-only", approved, head, "--", ...PROTECTED).trim() === "";
    }
    const own = (tip) => names(git("diff", "--name-only", `${base}...${tip}`, "--", ...PROTECTED));
    const was = own(approved), is = own(head);
    if (was.join("\n") !== is.join("\n")) return false;
    return was.length === 0 || git("diff", "--name-only", approved, head, "--", ...was).trim() === "";
  } catch {
    return false;
  }
}

async function gh(path) {
  const r = await fetch(`https://api.github.com/repos/${process.env.REPO}${path}`, {
    headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "freeze-check" },
  });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

export async function main(env = process.env) {
  const base = env.BASE, head = env.HEAD;
  if (!base || /^0+$/.test(base)) { console.log("ok      freeze  no base: nothing to compare"); return 0; }
  const changed = execFileSync("git", ["diff", "--name-only", `${base}...${head}`], { encoding: "utf8" }).split("\n").filter(Boolean);
  const hits = protectedTouched(changed);
  if (!hits.length) { console.log("ok      freeze  no control primitive changed"); return 0; }
  let pr = Number(env.PR || 0), prHead = head;
  const queued = /\/pr-(\d+)-/.exec(env.MERGE_GROUP_HEAD_REF || "");
  if (!pr && queued) {
    // A merge-queue candidate: judge the queued pull request's own head.
    pr = Number(queued[1]);
    prHead = (await gh(`/pulls/${pr}`)).head.sha;
  } else if (!pr) {
    // A push to main: the squash commit came from a pull request; judge that PR's approved head.
    const pulls = await gh(`/commits/${head}/pulls`);
    const merged = pulls.find((p) => p.merged_at) ?? pulls[0];
    if (!merged) { console.log(`FAIL    freeze  ${hits.join(", ")} changed on main by no pull request`); return 1; }
    pr = merged.number; prHead = merged.head.sha;
  }
  if (!env.LIVE_STATE_READ_TOKEN) { console.log("BLIND   freeze  no live-state read token to look up the founder's grant"); return 2; }
  const url = `${env.LIVE_STATE_URL || "https://live.meridianlabs.cloud"}/auth/passkey/grant/status?pr=${pr}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${env.LIVE_STATE_READ_TOKEN}` } });
  const sealNeeded = () => {
    if (env.GITHUB_OUTPUT && env.PR) appendFileSync(env.GITHUB_OUTPUT, "seal_needed=1\n");
  };
  if (r.status === 404) {
    console.log(`FAIL    freeze  ${hits.join(", ")} changed; no founder Face ID approval for PR #${pr} at ${prHead.slice(0, 12)}`);
    sealNeeded();
    return 1;
  }
  if (!r.ok) { console.log(`BLIND   freeze  grant lookup HTTP ${r.status}`); return 2; }
  const v = approvedHeadFor((await r.json()).grants ?? [], pr, prHead, (a, h) => ancestorWithSamePrimitives(a, h, base));
  console.log(`${v.ok ? "ok    " : "FAIL  "}  freeze  ${hits.join(", ")}: ${v.why}`);
  if (!v.ok) sealNeeded();
  return v.ok ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((rc) => process.exit(rc), (e) => { console.log(`BLIND   freeze  ${String(e.message || e)}`); process.exit(2); });
}
