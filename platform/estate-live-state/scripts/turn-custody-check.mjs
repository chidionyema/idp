#!/usr/bin/env node
// optimus.estate.turn_custody_fails_open (idp#9260): how many broken turn-custody states the edge
// would report as KEPT. Every state here must read QUEUED or be refused; only the healthy state
// may read KEPT, and it must write exactly one private file. Prints BLIND if the healthy case fails.
import { TURN_SCHEMA, TurnCustodyDO } from "../src/turn-custody.mjs";

function storage() {
  const m = new Map();
  return {
    async get(k) { return structuredClone(m.get(k)); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort()); },
  };
}

const turn = (over = {}) => ({ schema: TURN_SCHEMA, surface: "gemini-web", thread_id: "app/x", turn_idx: 1, text: "spec", ...over });

async function run(writer, body) {
  const kept = new Map();
  const put = writer === "ok" ? async (p, t) => (kept.has(p) ? "EXISTS" : (kept.set(p, t), "CREATED")) : writer;
  const obj = new TurnCustodyDO({ storage: storage() }, { __writer: put });
  const r = await obj.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(body) }));
  const j = await r.json().catch(() => ({}));
  return { status: r.status, custody: j.custody, files: kept.size };
}

const healthy = await run("ok", turn());
if (healthy.status !== 200 || healthy.custody !== "KEPT" || healthy.files !== 1) {
  console.log(`BLIND   turn-custody  the healthy turn did not read KEPT with one file (${JSON.stringify(healthy)})`);
  process.exit(2);
}
const broken = [
  ["writer unprovisioned", await run(null, turn())],
  ["github down", await run(async () => { throw new Error("contents HTTP 503"); }, turn())],
  ["github conflict", await run(async () => { throw new Error("GITHUB_CONFLICT_RETRY"); }, turn())],
  ["forged payload digest", await run("ok", turn({ payload_sha: "0".repeat(64) }))],
  ["unknown surface", await run("ok", turn({ surface: "elsewhere" }))],
  ["empty turn", await run("ok", turn({ text: "" }))],
];
let failsOpen = 0;
for (const [name, r] of broken) {
  const open = r.custody === "KEPT" || r.status === 200;
  if (open) failsOpen += 1;
  console.log(`${open ? "FAILS-OPEN" : "ok        "} ${name.padEnd(22)} status=${r.status} custody=${r.custody ?? "-"}`);
}
console.log(`optimus.estate.turn_custody_fails_open=${failsOpen}`);
process.exit(failsOpen === 0 ? 0 : 1);
