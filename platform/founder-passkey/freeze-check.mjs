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

export const PROTECTED = ["dof-registry", ".github/workflows/", "catalog/genesis-protocols.json", ".github/CODEOWNERS"];

export function protectedTouched(changed) {
  return changed.filter((f) => PROTECTED.some((p) => f === p || f.startsWith(p)));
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
  if (!pr) {
    // A push to main: the squash commit came from a pull request; judge that PR's approved head.
    const pulls = await gh(`/commits/${head}/pulls`);
    const merged = pulls.find((p) => p.merged_at) ?? pulls[0];
    if (!merged) { console.log(`FAIL    freeze  ${hits.join(", ")} changed on main by no pull request`); return 1; }
    pr = merged.number; prHead = merged.head.sha;
  }
  if (!env.LIVE_STATE_READ_TOKEN) { console.log("BLIND   freeze  no live-state read token to look up the founder's grant"); return 2; }
  const url = `${env.LIVE_STATE_URL || "https://live.meridianlabs.cloud"}/auth/passkey/grant/status?pr=${pr}&head=${prHead}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${env.LIVE_STATE_READ_TOKEN}` } });
  if (r.status === 404) {
    console.log(`FAIL    freeze  ${hits.join(", ")} changed; no founder Face ID approval for PR #${pr} at ${prHead.slice(0, 12)}`);
    return 1;
  }
  if (!r.ok) { console.log(`BLIND   freeze  grant lookup HTTP ${r.status}`); return 2; }
  const v = sealCovers((await r.json()).grant, pr, prHead);
  console.log(`${v.ok ? "ok    " : "FAIL  "}  freeze  ${hits.join(", ")}: ${v.why}`);
  return v.ok ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((rc) => process.exit(rc), (e) => { console.log(`BLIND   freeze  ${String(e.message || e)}`); process.exit(2); });
}
