#!/usr/bin/env node
// aistudio-argon-intake -- every AI Studio app's latest captured version, integrated into argon
// (private) with no agent (idp#9317). Never writes AI Studio source anywhere but the argon checkout
// it is given, and never prints source: only ids, counts and hashes.
//
//   node bin/aistudio-argon-intake.mjs --custody <gemini-sync clone with origin/aistudio/* refs> --argon <argon checkout> [--write]
//   node bin/aistudio-argon-intake.mjs --verify --custody <...> --argon <...>
//
// Layout, as argon already holds the 19 Nov apps: an app's src/<path> lands at src/aistudio/<id>/<path>,
// every other file at src/aistudio/<id>/_root/<path>. src/aistudio/<id>/.source.json records the custody
// branch head it came from. A rerun is a no-op only when both head and bytes match.
// --verify proves every app in argon is byte-identical to the custody head it names.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const custody = arg("--custody", ""), argon = arg("--argon", "");
const write = process.argv.includes("--write"), verify = process.argv.includes("--verify");
if (!custody || !argon || !existsSync(custody) || !existsSync(argon)) { console.log("BLIND   aistudio-argon-intake  needs --custody and --argon checkouts"); process.exit(2); }

const git = (...a) => execFileSync("git", ["-C", custody, ...a], { maxBuffer: 1 << 30 });
const sha1 = (b) => createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
export const placeOf = (p) => (p.startsWith("src/") ? p.slice(4) : `_root/${p}`);
const appDir = (id) => join(argon, "src", "aistudio", id);
const walk = (d, base = d) => existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name), base) : [join(d, e.name).slice(base.length + 1)]) : [];

const apps = git("for-each-ref", "--format=%(refname:short) %(objectname) %(committerdate:iso-strict)", "refs/remotes/origin/aistudio")
  .toString().split("\n").filter(Boolean)
  .map((l) => { const [ref, head, date] = l.split(" "); return { id: ref.replace("origin/aistudio/", ""), ref, head, date }; })
  .filter((a) => /^[0-9a-f]{8}$/.test(a.id))
  .sort((a, b) => a.id.localeCompare(b.id));

// An empty custody catalogue is blindness, never proof of delivery.
if (!apps.length) { console.log("FAIL    aistudio-argon-intake  no custody app refs"); process.exit(1); }

let integrated = 0, current = 0, empty = 0, mismatched = 0;
for (const a of apps) {
  const files = git("ls-tree", "-rz", "--format=%(objectname) %(path)", a.head).toString().split("\0").filter(Boolean).map((l) => { const i = l.indexOf(" "); return { blob: l.slice(0, i), path: l.slice(i + 1) }; });
  const dir = appDir(a.id);
  let recorded = null;
  try { recorded = JSON.parse(readFileSync(join(dir, ".source.json"), "utf8")); } catch { /* absent or corrupt receipt must be repaired, not trusted */ }
  // GitHub's empty app placeholder may contain only a root README. A single
  // actual source file is an app and must not be discarded as "empty".
  const isEmpty = files.length === 0 || (files.length === 1 && /^README(?:\.[^/]+)?$/i.test(files[0].path));
  if (isEmpty) {
    empty++;
    console.log(`empty   ${a.id}  custody holds no source`);
    if (existsSync(dir)) {
      // A historical intake may have copied the exact placeholder without a receipt.
      // Accept only that byte-identical README, never substantive or divergent files.
      const paths = walk(dir);
      const placeholder = files.length === 1 && paths.length === 1 &&
        paths[0] === placeOf(files[0].path) &&
        sha1(readFileSync(join(dir, paths[0]))) === files[0].blob;
      if (!placeholder) { mismatched++; console.log(`FAIL    ${a.id}  prior Argon content exists for empty custody; refusing silent data loss`); }
      else console.log(`empty   ${a.id}  byte-identical historical placeholder retained`);
    }
    continue;
  }
  const want = new Map(files.map((f) => [placeOf(f.path), f.blob]));
  if (want.size !== files.length || want.has(".source.json")) {
    mismatched++; console.log(`FAIL    ${a.id}  custody path mapping collides with another file or receipt`); continue;
  }
  const have = walk(dir).filter((p) => p !== ".source.json");
  const haveSet = new Set(have);
  const bad = have.filter((p) => want.get(p) !== sha1(readFileSync(join(dir, p)))).length + [...want.keys()].filter((p) => !haveSet.has(p)).length;
  const headMatches = recorded?.head === a.head;
  if (verify) {
    if (!headMatches || bad) {
      mismatched++;
      console.log(`FAIL    ${a.id}  ${!recorded ? "missing receipt" : !headMatches ? "stale receipt" : "byte drift"}; ${bad} file(s) differ from custody ${a.head.slice(0, 9)}`);
    } else { current++; console.log(`ok      ${a.id}  matches custody ${a.head.slice(0, 9)}`); }
    continue;
  }
  if (headMatches && !bad) { current++; console.log(`current ${a.id}  ${a.head.slice(0, 9)}`); continue; }
  integrated++;
  console.log(`update  ${a.id}  ${recorded?.head ? String(recorded.head).slice(0, 9) : "absent"} -> ${a.head.slice(0, 9)}  ${files.length} file(s)`);
  if (!write) continue;
  rmSync(dir, { recursive: true, force: true });
  for (const f of files) {
    const out = join(dir, placeOf(f.path));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, git("cat-file", "blob", f.blob));
  }
  writeFileSync(join(dir, ".source.json"), JSON.stringify({ custody: "chidionyema/gemini-sync", branch: `aistudio/${a.id}`, head: a.head, captured_at: a.date, files: files.length }, null, 2) + "\n");
}
if (empty === apps.length) { mismatched++; console.log("FAIL    aistudio-argon-intake  no populated custody apps"); }
if (verify) {
  console.log(`summary  apps=${apps.length} verified=${current} empty=${empty} mismatched=${mismatched}`);
  console.log(`optimus.aistudio.argon_mismatched=${mismatched}`);
  process.exit(mismatched ? 1 : 0);
}
console.log(`summary  apps=${apps.length} integrated=${integrated} current=${current} empty=${empty}`);
console.log(`optimus.aistudio.argon_behind=${write ? mismatched : integrated + mismatched}`);
if (mismatched) process.exit(1);
