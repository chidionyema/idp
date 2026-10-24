#!/usr/bin/env node
// Token-purity guard. Usage: node guards/purity.mjs <dir-or-file>...
// Refuses, in .css/.scss/.tsx/.jsx/.astro/.svelte/.vue files (skipping node_modules, dist, .next,
// and the kit's own tokens.json/tokens.css which are the only places a literal may live):
//   1. colour literals: #hex, rgb(), hsl(), oklch()
//   2. font-size with a px/rem literal instead of var(--type-*)
//   3. inline style="" attributes carrying a colour or font-size
// Prints every hit as file:line and exits 1 if any. This is the gate crew#694 CP4 asks for.
//
//   node guards/purity.mjs --budget guards/budget.json
//
// The budget mode is the ratchet that lets the founder's surfaces be guarded before they are
// clean: every entry names a path and the number of violations it may still have. The guard
// fails only when a path is *above* its budget, so today's numbers start green and every
// surface that reaches zero turns its entry into a refusal. Entries are a partition: a path's
// count excludes files under any nested entry, so each scope owns its own number.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, extname, basename, relative, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const kitRoot = join(here, '..');
const repoRoot = join(here, '..', '..', '..');
const EXT = new Set(['.css', '.scss', '.tsx', '.jsx', '.astro', '.svelte', '.vue']);
const SKIP = new Set(['node_modules', 'dist', '.next', '.astro', 'storybook-static', 'build', 'target']);
const ALLOW_FILE = /^(tokens\.(json|css|ts)|tailwind\.theme\.css)$/;
const files = [];
const collect = (p) => {
  const st = statSync(p);
  if (st.isDirectory()) { if (!SKIP.has(basename(p))) for (const e of readdirSync(p)) collect(join(p, e)); }
  else if (EXT.has(extname(p)) && !ALLOW_FILE.test(basename(p))) files.push(p);
};

const COLOR = /((?<![\w#])#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\()/;
const FONTSIZE = /font-size\s*:\s*(\d*\.?\d+)(px|rem|em|pt)/;
const INLINE = /style\s*=\s*["'{][^"'}]*(color|font-size)\s*:/;
const scan = (list) => {
  const hits = [];
  for (const f of list) {
    const lines = readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\/\*|\*|`|\{\/\*)/.test(line)) return; // comments and template text may mention hex
      line = line.replace(/\/\*.*?\*\//g, '').replace(/\/\/\s.*$/, '');
      const where = `${f}:${i + 1}`;
      if (COLOR.test(line) && !/url\(|#\w+\s*\{|href=|id=|key=/.test(line)) hits.push(`${where}  colour literal   ${line.trim().slice(0, 90)}`);
      if (FONTSIZE.test(line) && !/var\(--type-/.test(line)) hits.push(`${where}  off-scale size   ${line.trim().slice(0, 90)}`);
      if (INLINE.test(line)) hits.push(`${where}  inline style     ${line.trim().slice(0, 90)}`);
    });
  }
  return hits;
};
const counts = (hits) => hits.reduce((m, h) => { const k = h.split(/\s{2,}/)[1]; m[k] = (m[k] || 0) + 1; return m; }, {});

// ---- budget mode (the ratchet) ---------------------------------------------------------------
const budgetArg = process.argv.indexOf('--budget');
if (budgetArg !== -1) {
  const budgetPath = budgetArg + 1 < process.argv.length ? process.argv[budgetArg + 1] : join(kitRoot, 'guards', 'budget.json');
  if (!existsSync(budgetPath)) { console.error(`purity: no budget file at ${budgetPath}`); process.exit(1); }
  const budget = JSON.parse(readFileSync(budgetPath, 'utf8'));
  const roots = new Map(); // repo name -> checkout root
  const entries = Object.entries(budget).filter(([path]) => !path.startsWith('$')).map(([path, spec]) => {
    const s = typeof spec === 'number' ? { max: spec } : spec;
    const root = s.root ? s.root.replace(/^~/, process.env.HOME ?? '') : repoRoot;
    return { path, max: s.max, root, repo: s.repo ?? 'idp' };
  });
  let fail = 0;
  for (const e of entries) {
    const abs = resolve(e.root, e.path);
    if (!existsSync(abs)) { console.log(`skip   ${e.path}: not in this checkout (${e.repo})`); continue; }
    // A nested entry owns its own files: exclude them from the parent's count.
    const nested = entries.filter((o) => o !== e && o.root === e.root && o.path.startsWith(e.path + '/'));
    files.length = 0;
    collect(abs);
    const mine = files.filter((f) => !nested.some((n) => f.startsWith(resolve(n.root, n.path) + '/')));
    const hits = scan(mine);
    const n = hits.length;
    if (n > e.max) {
      console.error(`REFUSE ${e.path}: ${n} violations, budget ${e.max}`);
      console.error(hits.slice(0, 10).map((h) => '  ' + h).join('\n'));
      fail = 1;
    } else {
      const c = counts(hits);
      console.log(`ok     ${e.path}: ${n}/${e.max} violations` + (n ? ` (${Object.entries(c).map(([k, v]) => `${k}: ${v}`).join(', ')})` : ''));
    }
  }
  process.exit(fail);
}

// ---- strict mode ------------------------------------------------------------------------------
for (const a of process.argv.slice(2)) collect(a);
const hits = scan(files);
if (hits.length) {
  const c = counts(hits);
  console.error(`purity: ${hits.length} violations in ${files.length} files — ` + Object.entries(c).map(([k, v]) => `${k}: ${v}`).join(', '));
  console.error(hits.slice(0, 40).map((h) => '  ' + h).join('\n') + (hits.length > 40 ? `\n  … ${hits.length - 40} more` : ''));
  process.exit(1);
}
console.log(`purity: ${files.length} files, 0 violations`);
