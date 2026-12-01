#!/usr/bin/env node
// Optimus measure live_state.registry_public_blind: reads the DEPLOYED public registry view and
// prints how many of its subjects are BLIND, counting a missing registry summary as one more.
//   node scripts/registry-check.mjs [--base https://live.meridianlabs.cloud]
// Exit 0 with `optimus.live_state.registry_public_blind=<n>` on stdout; exit 1 with `BLIND: <why>`
// on stderr when the view cannot be read, so an unreachable edge is never reported as 0.
import { registryBlindCount } from "./registry-lib.mjs";

const args = process.argv.slice(2);
const at = args.indexOf("--base");
const base = at >= 0 ? args[at + 1] : (process.env.LIVE_STATE_URL ?? "https://live.meridianlabs.cloud");

let body;
try {
  const res = await fetch(`${base}/registry.json`, { signal: AbortSignal.timeout(15_000), headers: { "cache-control": "no-store" } });
  if (!res.ok) throw new Error(`${base}/registry.json HTTP ${res.status}`);
  body = await res.json();
} catch (e) {
  console.error(`BLIND: ${e.message}`);
  process.exit(1);
}
const n = registryBlindCount(body);
if (n === null) {
  console.error(`BLIND: ${base}/registry.json is not an estate-live-state.v1 registry view`);
  process.exit(1);
}
console.log(`optimus.live_state.registry_public_blind=${n}`);
