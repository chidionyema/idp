#!/usr/bin/env node
// 1 unless the edge clock (a) takes its cadence from the workflow's own declared cron, (b) dispatches when due,
// (c) names every refusal and (d) beats /syncs REFUSED on a refusal (idp#9260). Prints
// optimus.edge_cron.mirror_not_dispatched=0|1. BLIND (exit 2) if the stub saw an unexpected number of dispatches.
import { runEdgeCrons } from "../src/edge-cron.mjs";

const due = Date.parse("2026-12-05T17:30:00Z");
const calls = [];
const yml = "on:\n  schedule:\n    - cron: '*/15 * * * *'\n";
const gh = (actions) => ({ workflowSource: async () => ({ ok: true, data: yml }), tokenPermissions: async () => ({ ok: true, data: { actions } }), dispatchWorkflow: async (f) => { calls.push(f); return { ok: true }; } });
const files = ["aistudio-apps-sync.yml"];
let bad = 0;
const ran = await runEdgeCrons({ gh: gh("write"), nowMs: due, files });
if (!(ran.results.length === 1 && ran.results[0].ok === true && calls[0] === files[0] && ran.beat.verdict === "OK")) bad += 1; // due and permitted: dispatched
const refused = await runEdgeCrons({ gh: gh("read"), nowMs: due, files });
if (!(refused.results.length === 1 && refused.results[0].ok === false && /actions:write/.test(refused.results[0].error ?? "") && refused.beat.verdict === "REFUSED")) bad += 1; // refused: named, beat REFUSED
const idle = await runEdgeCrons({ gh: gh("write"), nowMs: due + 60_000, files });
if (idle.results.length !== 0 || idle.beat.verdict !== "OK") bad += 1; // not due: nothing dispatched, still beats
if (calls.length !== 1) { console.error("BLIND   the stub saw an unexpected number of dispatches"); process.exit(2); }
console.log(`optimus.edge_cron.mirror_not_dispatched=${bad > 0 ? 1 : 0}`);
