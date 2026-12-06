#!/usr/bin/env node
// aistudio-ledger -- every piece of AI Studio and Drive work, one row each, on the founder surface (idp#9317).
//
//   node aistudio-ledger.mjs build --custody <dir> --repo <idp checkout> --out ledger.json
//   node aistudio-ledger.mjs post  --ledger ledger.json           (needs LIVE_STATE_INGEST_TOKEN)
//
// The source of truth is what EXISTS, not what a pipe happened to copy: AI Studio's own app index
// (Google_AI_Studio/applet_access_history.json, which Drive custody carries), every file in the AI
// Studio Drive folder, and every bundle archive in custody. Each item is then placed on one stage:
//
//   UNCAPTURED     exists in AI Studio, its source is not in custody
//   STALE          captured, but edited in AI Studio after the copy was taken
//   CAPTURED       in custody, not on idp main
//   MERGED         integrated: an app in argon at its captured head; a bundle on idp main; nothing runs it yet
//   LIVE           merged and a health check says it runs (none declared yet: never claimed)
//
// with the one next step that moves it. The build reads files only; post sends one heartbeat per
// item (entity item:aistudio:<kind>:<id>) and nothing else.
import { readFileSync, existsSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const STAGES = ["UNCAPTURED", "STALE", "CAPTURED", "MERGED", "LIVE"];
// Google's own starter samples appear in the index but are not the founder's work.
export const STOCK_APPS = new Set(["My Closet - Final Step"]);
const STALE_SLACK_MS = 60 * 60 * 1000;

const readJson = (p, d = null) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return d; } };
const walk = (dir) => {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p)); else out.push(p);
  }
  return out;
};
const clip = (s, n = 200) => String(s ?? "").slice(0, n);

/** Builds the ledger from a custody tree, its branch list, and the idp checkout. Pure over the files given. */
export function buildLedger({ custody, repo }) {
  const dc = join(custody, "drive-custody");
  const index = readJson(join(dc, "Google_AI_Studio", "applet_access_history.json"), null);
  const branches = readJson(join(custody, "aistudio-branches.json"), {}) || {};
  // argon (private) is where AI Studio apps are integrated: src/aistudio/<id>/.source.json names the
  // custody head each app was integrated at. Public idp never holds AI Studio source.
  const argon = readJson(join(custody, "argon-aistudio.json"), {}) || {};
  const manifest = readJson(join(repo, "intake", "aistudio", "MANIFEST.json"), { pieces: [] }) || { pieces: [] };
  const pieces = Array.isArray(manifest.pieces) ? manifest.pieces : [];
  const items = [];

  // 1. AI Studio apps, from AI Studio's own index.
  const applets = Array.isArray(index?.applets) ? index.applets : [];
  for (const a of applets) {
    const name = clip(a.name || "Untitled", 120);
    if (STOCK_APPS.has(name)) continue;
    const sid = String(a?.source?.spanner?.id || "");
    if (!/^[0-9a-f]{8}/.test(sid)) continue;
    const id = sid.slice(0, 8);
    const branch = branches[id] || null;
    const lastWorked = Date.parse(a.lastAccessTime) || null;
    const row = {
      kind: "app", id, name, about: clip(a.description, 240),
      first_worked: a.firstAccessTime || null, last_worked: a.lastAccessTime || null,
      captured_at: branch?.date || null, captured_where: branch ? `gemini-sync:aistudio/${id}` : null,
      captured_files: branch?.files ?? null,
      merged_where: argon[id] ? `argon:src/aistudio/${id}` : null, merged_head: argon[id] || null,
    };
    if (!branch) { row.stage = "UNCAPTURED"; row.next = "its source exists only inside AI Studio: export it (Save to GitHub or Download app)"; }
    else if (branch.files != null && branch.files <= 1) { row.stage = "UNCAPTURED"; row.next = "the captured copy has no source: export it again from AI Studio"; }
    else if (lastWorked && Date.parse(branch.date) + STALE_SLACK_MS < lastWorked) {
      row.stage = "STALE"; row.next = `edited in AI Studio on ${a.lastAccessTime.slice(0, 10)}, captured ${String(branch.date).slice(0, 10)}: export it again`;
    } else if (!row.merged_where) { row.stage = "CAPTURED"; row.next = "integrate it into argon (aistudio-argon-intake runs every 30 minutes)"; }
    else if (row.merged_head !== branch.head) { row.stage = "CAPTURED"; row.next = `argon holds an older copy (${String(row.merged_head).slice(0, 9)}): aistudio-argon-intake brings it up to ${String(branch.head).slice(0, 9)}`; }
    else { row.stage = "MERGED"; row.next = "nothing runs it yet: declare where it runs and its health check"; }
    items.push(row);
  }

  // 2. Bundles: every archive in custody, placed by the intake manifest.
  const zips = walk(dc).filter((p) => /\.zip$/i.test(p) && !p.includes("/My_MacBook_Pro/"));
  const seen = new Set();
  for (const p of pieces.filter((x) => x.kind === "drive-bundle")) {
    if (p.status === "duplicate" || seen.has(p.slug)) continue;
    seen.add(p.slug);
    items.push({
      kind: "bundle", id: p.slug, name: clip(String(p.source || "").split("/").pop(), 120), about: "",
      captured_where: p.source || null, merged_where: p.path || null,
      stage: p.status === "landed" || p.status === "already_on_main" ? "MERGED" : "CAPTURED",
      next: p.status === "landed" ? "merged as its original archive: unpack and switch it on" : p.status === "already_on_main" ? "merged unpacked: switch it on" : "land it on idp main",
    });
  }
  const inManifest = new Set(pieces.map((p) => String(p.source || "").replace(/^gemini-sync:main:/, "")));
  for (const z of zips) {
    const rel = z.slice(custody.length + 1);
    if (inManifest.has(rel)) continue;
    const base = rel.split("/").pop();
    const slug = base.replace(/\.zip$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 70);
    if (seen.has(slug)) continue;
    seen.add(slug);
    items.push({ kind: "bundle", id: slug, name: clip(base, 120), about: "", captured_where: `gemini-sync:main:${rel}`, merged_where: null, stage: "CAPTURED", next: "land it on idp main (bin/aistudio-intake.mjs)" });
  }

  // 3. Every other file in the AI Studio Drive folder: saved prompts and chats.
  for (const f of walk(join(dc, "Google_AI_Studio"))) {
    const base = f.split("/").pop();
    if (base === "applet_access_history.json") continue;
    const slug = base.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 70);
    items.push({ kind: "prompt", id: slug, name: clip(base, 120), about: "", captured_where: `gemini-sync:main:${f.slice(custody.length + 1)}`, merged_where: null, stage: "CAPTURED", next: "land it on idp main" });
  }

  const count = (s) => items.filter((i) => i.stage === s).length;
  return {
    schema: "idp.aistudio-ledger.v1",
    index_present: Boolean(index),
    totals: { items: items.length, ...Object.fromEntries(STAGES.map((s) => [s.toLowerCase(), count(s)])) },
    items,
  };
}

/** One heartbeat per item; anything short of MERGED is an anomaly, so the page is red until it moves. */
export function heartbeatsOf(ledger, now = Date.now()) {
  return (ledger.items || []).map((i) => ({
    entity_id: `item:aistudio:${i.kind}:${i.id}`.slice(0, 96).replace(/[^a-zA-Z0-9._:/-]/g, "-"),
    tempo_kind: i.stage === "MERGED" || i.stage === "LIVE" ? "heartbeat" : "anomaly",
    verdict: i.stage, exit_code: i.stage === "MERGED" || i.stage === "LIVE" ? 0 : 1,
    source: "aistudio-ledger", device_ts: now, interval_s: 1800,
    metrics: {
      item_kind: i.kind, name: i.name, about: i.about, stage: i.stage, next: i.next,
      first_worked: i.first_worked ?? null, last_worked: i.last_worked ?? null,
      captured_at: i.captured_at ?? null, captured_where: i.captured_where ?? null, merged_where: i.merged_where ?? null,
    },
  }));
}

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const cmd = process.argv[2];
if (cmd === "build") {
  const custody = arg("--custody"); const repo = arg("--repo", ".");
  if (!custody || !existsSync(custody) || !statSync(custody).isDirectory()) { console.log("BLIND   aistudio-ledger  no --custody tree"); process.exit(2); }
  const ledger = buildLedger({ custody, repo });
  if (!ledger.index_present) console.log("BLIND   aistudio-ledger  AI Studio's app index is not in custody: apps cannot be counted");
  writeFileSync(arg("--out", "aistudio-ledger.json"), JSON.stringify(ledger, null, 2) + "\n");
  for (const i of ledger.items) console.log(`${i.stage.padEnd(11)} ${i.kind.padEnd(7)} ${i.name}`);
  const t = ledger.totals;
  console.log(`summary  items=${t.items} uncaptured=${t.uncaptured} stale=${t.stale} captured=${t.captured} merged=${t.merged} live=${t.live}`);
  console.log(`optimus.aistudio.items_not_merged=${t.uncaptured + t.stale + t.captured}`);
} else if (cmd === "post") {
  const ledger = readJson(arg("--ledger", "aistudio-ledger.json"));
  const token = process.env.LIVE_STATE_INGEST_TOKEN || "";
  if (!ledger || !Array.isArray(ledger.items)) { console.log("UNCONFIGURED  aistudio-ledger  no ledger to post"); process.exit(2); }
  if (!token) { console.log("BLIND   aistudio-ledger  no LIVE_STATE_INGEST_TOKEN"); process.exit(2); }
  const beats = heartbeatsOf(ledger);
  const res = await fetch(process.env.LIVE_STATE_URL || "https://live.meridianlabs.cloud/api/heartbeats", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(beats),
  });
  console.log(`beat  ${beats.length} AI Studio item(s)  HTTP ${res.status}`);
  process.exit(res.ok ? 0 : 1);
}
