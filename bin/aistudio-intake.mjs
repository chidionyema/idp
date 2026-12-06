#!/usr/bin/env node
// aistudio-intake -- land every AI Studio app and Drive bundle in private custody under intake/aistudio/
// as its original archive, with one manifest (idp#9343).
//
//   node bin/aistudio-intake.mjs --custody <gemini-sync checkout> [--repo .] [--write]
//   node bin/aistudio-intake.mjs --verify [--repo .]   every landed archive is present with its sha256
//
// The custody checkout must have origin/main and origin/aistudio/* fetched. Without --write it only
// prints what it would land (a dry run). With --write it writes intake/aistudio/<slug>/<archive> and
// intake/aistudio/MANIFEST.json. Deterministic: the same custody gives the same files, byte for byte.
//
// What is landed:
//   - every .zip under drive-custody/ (except a computer backup's copies), one per distinct sha256;
//   - every AI Studio app branch aistudio/<id>, as `git archive` of its head tree.
// What is skipped, and said so in the manifest:
//   - a byte-identical copy of a piece already landed (duplicate_of);
//   - historical name-only already_on_main rows are not evidence; exact bytes must be recovered.
//   - an app branch with no source (empty).
// Nothing here runs a piece's code or touches any path outside intake/aistudio/.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, basename } from "node:path";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const custody = opt("--custody", "");
const repo = opt("--repo", process.cwd());
const write = args.includes("--write");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
if (args.includes("--verify")) {
  const m = JSON.parse(readFileSync(join(repo, "intake/aistudio/MANIFEST.json"), "utf8"));
  let bad = 0;
  for (const p of m.pieces.filter((x) => x.status === "landed")) {
    const ok = typeof p.path === "string" && p.path.startsWith("intake/aistudio/") && !p.path.split("/").includes("..") && existsSync(join(repo, p.path)) && sha256(readFileSync(join(repo, p.path))) === p.sha256;
    if (!ok) { bad++; console.log(`FAIL    ${p.path}  missing or sha256 differs`); }
  }
  console.log(`ok      ${m.pieces.filter((x) => x.status === "landed").length - bad} landed archive(s) match the manifest`);
  console.log(`optimus.aistudio.intake_mismatched=${bad}`);
  console.log(`unproven historical name-only matches=${m.pieces.filter((x) => x.status === "already_on_main").length}`);
  process.exit(bad ? 1 : 0);
}
if (!custody || !existsSync(custody)) { console.log("BLIND   aistudio-intake  no --custody checkout"); process.exit(2); }

const SKIP_TOPS = ["My_MacBook_Pro"];
const git = (...a) => execFileSync("git", ["-C", custody, ...a], { maxBuffer: 1 << 30 });

export function slugOf(name) {
  return name.replace(/\.(zip|tar\.gz)$/i, "").replace(/\s*\(\d+\)$/, "").replace(/^MERIDIAN[_-]/i, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
// A matching directory name is not content equivalence. Only exact archive hashes
// are deduplicated. Existing archives retain their original paths across revisions.
const manifestPath = join(repo, "intake/aistudio/MANIFEST.json");
const previous = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")).pieces : [];
if (!Array.isArray(previous)) throw new Error("invalid prior intake manifest");
const pieces = [];
const custodyHead = git("rev-parse", "origin/main").toString().trim();

for (const path of git("ls-tree", "-r", "--name-only", custodyHead, "drive-custody").toString().split("\n")) {
  if (!/\.zip$/i.test(path) || SKIP_TOPS.some((t) => path.startsWith(`drive-custody/${t}/`))) continue;
  const bytes = git("show", `${custodyHead}:${path}`);
  pieces.push({ kind: "drive-bundle", source: `gemini-sync:main:${path}`, name: basename(path), slug: slugOf(basename(path)), bytes });
}
for (const ref of git("for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/aistudio").toString().split("\n").filter(Boolean).sort()) {
  const id = ref.replace("origin/aistudio/", "");
  const head = git("rev-parse", ref).toString().trim();
  const files = git("ls-tree", "-r", "--name-only", head).toString().split("\n").filter(Boolean);
  let title = id;
  try { title = JSON.parse(git("show", `${head}:metadata.json`).toString()).name || id; } catch { /* no metadata */ }
  const hasSource = files.some(f => !/^(README(?:\.[^/]+)?|metadata\.json)$/i.test(f));
  const bytes = hasSource ? git("archive", "--format=tar.gz", head) : Buffer.alloc(0);
  pieces.push({ kind: "aistudio-app", source: `gemini-sync:aistudio/${id}@${head}`, name: "app.tar.gz", slug: `app-${id}-${slugOf(title)}`.slice(0, 80), title, files: files.length, bytes });
}

const seen = new Map();
const manifest = previous.map(p => {
  if (p.status !== "landed") return p;
  if (typeof p.path !== "string" || !p.path.startsWith("intake/aistudio/") || p.path.split("/").includes("..") || !existsSync(join(repo, p.path)) || sha256(readFileSync(join(repo, p.path))) !== p.sha256) throw new Error("prior archive custody mismatch");
  seen.set(p.sha256, p.path);
  return p;
});
for (const p of pieces.sort((a, b) => a.slug.localeCompare(b.slug) || a.source.localeCompare(b.source))) {
  const h = p.bytes.length ? sha256(p.bytes) : "";
  const row = { slug: p.slug, kind: p.kind, source: p.source, sha256: h, bytes: p.bytes.length, ...(p.title ? { title: p.title, files: p.files } : {}) };
  const prior = manifest.findIndex(m => m.source === row.source && m.sha256 === h);
  if (prior >= 0) {
    const old = manifest[prior];
    if (old.status === "landed" || (old.status === "empty" && !h) || (old.status === "duplicate" && seen.get(h) === old.duplicate_of)) continue;
    // Reconcile the historical unproved alias only when its exact bytes arrive.
    manifest.splice(prior, 1);
  }
  if (!p.bytes.length) row.status = "empty";
  else if (seen.has(h)) { row.status = "duplicate"; row.duplicate_of = seen.get(h); }
  else {
    let slug = p.slug; let n = 2;
    while (manifest.some((m) => m.status === "landed" && m.slug === slug) || existsSync(join(repo, "intake/aistudio", slug, p.name))) slug = `${p.slug}-${h.slice(0, 12)}-${n++}`;
    row.slug = slug; row.status = "landed"; row.path = `intake/aistudio/${slug}/${p.name}`; seen.set(h, row.path);
    if (write) { mkdirSync(join(repo, "intake/aistudio", slug), { recursive: true }); writeFileSync(join(repo, row.path), p.bytes, { flag: "wx" }); }
  }
  manifest.push(row);
}
const count = (s) => manifest.filter((m) => m.status === s).length;
for (const m of manifest) console.log(`${m.status.padEnd(16)} ${m.kind.padEnd(13)} ${m.slug}${m.duplicate_of ? "  = " + m.duplicate_of : m.path ? "  -> " + m.path : ""}`);
console.log(`summary  pieces=${manifest.length} landed=${count("landed")} already_on_main=${count("already_on_main")} duplicate=${count("duplicate")} empty=${count("empty")}`);
const unresolved = manifest.filter(m => m.status === "already_on_main" || (m.status === "duplicate" && seen.get(m.sha256) !== m.duplicate_of));
console.log(`optimus.aistudio.intake_unlanded=${unresolved.length}`);
if (write) {
  mkdirSync(join(repo, "intake/aistudio"), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify({ schema: "idp.aistudio-intake.v1", pieces: manifest }, null, 2) + "\n");
}
