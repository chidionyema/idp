#!/usr/bin/env node
// optimus.estate.syncs_uncovered (idp#8165): how many sync-shaped mechanisms in the repository no
// registered sync entity accounts for. 0 means everything that moves data between stores is on the
// founder surface's Syncs page; any other number is a sync the founder cannot see.
//   node platform/estate-live-state/scripts/sync-coverage.mjs
//     -> optimus.estate.syncs_uncovered=0
// Exit 2 (nothing printed on stdout) when the scan could not look: a broken measurement is BLIND,
// never a 0.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { SYNC_ENTITIES, NOT_A_SYNC } from "../src/sync-entities.mjs";

export const SHAPE = /(sync|mirror|backup|replic|relay|ingest|outbox)/i;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** Repo-relative paths of every sync-shaped mechanism: scripts, workflows, and CronJob manifests. */
export function findSyncMechanisms(root) {
  const found = [];
  for (const d of ["bin", ".github/workflows"]) {
    for (const name of readdirSync(join(root, d))) {
      const rel = `${d}/${name}`;
      if (statSync(join(root, rel)).isFile() && SHAPE.test(name)) found.push(rel);
    }
  }
  for (const p of walk(join(root, "platform"))) {
    if (!/\.ya?ml$/.test(p) || !SHAPE.test(p)) continue;
    if (/kind:\s*CronJob/.test(readFileSync(p, "utf8"))) found.push(relative(root, p));
  }
  return found.sort();
}

export function uncovered(root) {
  const covered = new Set(SYNC_ENTITIES.flatMap((e) => e.sync.sources));
  return findSyncMechanisms(root).filter((m) => !covered.has(m) && !(m in NOT_A_SYNC));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = join(import.meta.dirname, "..", "..", "..");
  try {
    const found = findSyncMechanisms(root);
    if (!found.includes("bin/estate-bws-sync") || found.length < 10) throw new Error(`the scan found ${found.length} mechanisms and missed the Bitwarden sync`);
    console.log(`optimus.estate.syncs_uncovered=${uncovered(root).length}`);
  } catch (e) {
    console.error(`BLIND: ${e.message}`);
    process.exit(2);
  }
}
