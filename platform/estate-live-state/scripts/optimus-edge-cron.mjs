#!/usr/bin/env node
// 1 unless the edge's clock dispatches the AI Studio mirror when it is due and names every refusal (idp#9260).
// Prints optimus.edge_cron.mirror_not_dispatched=0|1. BLIND (exit 2) if the module cannot be measured.
import { runEdgeCrons } from "../src/edge-cron.mjs";

const due = Date.parse("2026-12-05T17:30:00Z");
const calls = [];
const gh = (actions) => ({ tokenPermissions: async () => ({ ok: true, data: { actions } }), dispatchWorkflow: async (f) => { calls.push(f); return { ok: true }; } });
let bad = 0;
const ran = await runEdgeCrons({ gh: gh("write"), nowMs: due });
if (!(ran.length === 1 && ran[0].ok === true && calls[0] === "aistudio-apps-sync.yml")) bad += 1; // due and permitted: dispatched
const refused = await runEdgeCrons({ gh: gh("read"), nowMs: due });
if (!(refused.length === 1 && refused[0].ok === false && /actions:write/.test(refused[0].error ?? ""))) bad += 1; // refused: named, never swallowed
const idle = await runEdgeCrons({ gh: gh("write"), nowMs: due + 60_000 });
if (idle.length !== 0) bad += 1; // not due: nothing dispatched
if (calls.length !== 1) { console.error("BLIND   the stub saw an unexpected number of dispatches"); process.exit(2); }
console.log(`optimus.edge_cron.mirror_not_dispatched=${bad > 0 ? 1 : 0}`);
