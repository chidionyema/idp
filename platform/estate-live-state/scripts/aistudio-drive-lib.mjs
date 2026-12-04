// Pulls the founder's Google AI Studio folder from Google Drive into private Git custody.
// AI Studio keeps every app and prompt in Drive; exporting to GitHub is a manual button, so
// this reads Drive directly. Runs in GitHub Actions on a schedule; never on a device.
// Library: run() pulls the folder into outDir; the CLI is scripts/aistudio-drive.mjs.
import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const API = "https://www.googleapis.com/drive/v3";
const FOLDER = "application/vnd.google-apps.folder";
const EXPORTS = {
  "application/vnd.google-apps.document": ["text/markdown", ".md"],
  "application/vnd.google-apps.spreadsheet": ["text/csv", ".csv"],
  "application/vnd.google-apps.presentation": ["application/pdf", ".pdf"],
};

export const safeName = (n) => String(n).replace(/[\/\\\0]/g, "_").replace(/^\.+$/, "_").slice(0, 200);

export function plan(files) {
  // files: [{id,name,mimeType,path}] -> [{id, rel, mode: "media"|"export"|"skip", exportMime}]
  return files.map((f) => {
    if (f.mimeType === FOLDER) return null;
    if (EXPORTS[f.mimeType]) {
      const [mime, ext] = EXPORTS[f.mimeType];
      return { ...f, rel: f.path + ext, mode: "export", exportMime: mime };
    }
    if (String(f.mimeType).startsWith("application/vnd.google-apps.")) return { ...f, rel: f.path, mode: "skip" };
    return { ...f, rel: f.path, mode: "media" };
  }).filter(Boolean);
}

async function api(token, url, fetchFn, raw = false) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetchFn(url, { headers: { authorization: `Bearer ${token}` } });
    if (res.ok) return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
    if (res.status >= 500 && attempt < 4) { await new Promise((r) => setTimeout(r, attempt * 5000)); continue; }
    throw new Error(`DRIVE_HTTP_${res.status} ${url.split("?")[0]}`);
  }
}

async function list(token, q, fetchFn) {
  const out = [];
  let page = "";
  do {
    const u = `${API}/files?q=${encodeURIComponent(q)}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true` +
      `&fields=${encodeURIComponent("nextPageToken,files(id,name,mimeType,modifiedTime,md5Checksum,size)")}` +
      (page ? `&pageToken=${page}` : "");
    const r = await api(token, u, fetchFn);
    out.push(...(r.files || []));
    page = r.nextPageToken || "";
  } while (page);
  return out;
}

export async function walk(token, root, fetchFn, prefix = "") {
  const kids = await list(token, `'${root}' in parents and trashed=false`, fetchFn);
  const out = [];
  const seen = new Map();
  for (const k of kids.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
    let n = safeName(k.name);
    const c = seen.get(n) || 0; seen.set(n, c + 1);
    if (c) n = `${n}~${k.id.slice(0, 8)}`;
    const path = prefix ? `${prefix}/${n}` : n;
    out.push({ ...k, path });
    if (k.mimeType === FOLDER) out.push(...(await walk(token, k.id, fetchFn, path)));
  }
  return out;
}

export async function run({ token, outDir, names, fetchFn = fetch }) {
  const roots = [];
  for (const name of names) {
    const q = `name='${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and mimeType='${FOLDER}' and trashed=false`;
    roots.push(...(await list(token, q, fetchFn)));
  }
  if (!roots.length) {
    return { verdict: "NO_AISTUDIO_FOLDER_VISIBLE", files: 0, skipped: 0, newest: null };
  }
  await rm(outDir, { recursive: true, force: true });
  const manifest = [];
  let skipped = 0;
  for (const root of roots) {
    const base = roots.length > 1 ? `${safeName(root.name)}~${root.id.slice(0, 8)}` : safeName(root.name);
    for (const f of plan(await walk(token, root.id, fetchFn, base))) {
      if (f.mode === "skip") { skipped++; manifest.push({ id: f.id, path: f.rel, mimeType: f.mimeType, modifiedTime: f.modifiedTime, stored: false }); continue; }
      const url = f.mode === "export"
        ? `${API}/files/${f.id}/export?mimeType=${encodeURIComponent(f.exportMime)}`
        : `${API}/files/${f.id}?alt=media&supportsAllDrives=true`;
      const bytes = await api(token, url, fetchFn, true);
      const dest = join(outDir, f.rel);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, bytes);
      manifest.push({ id: f.id, path: f.rel, mimeType: f.mimeType, modifiedTime: f.modifiedTime, md5: f.md5Checksum || null, bytes: bytes.length, stored: true });
    }
  }
  manifest.sort((a, b) => a.path.localeCompare(b.path));
  await writeFile(join(outDir, ".aistudio-manifest.json"), JSON.stringify({ roots: roots.map((r) => ({ id: r.id, name: r.name })), files: manifest }, null, 2) + "\n");
  const newest = manifest.map((m) => m.modifiedTime).filter(Boolean).sort().pop() || null;
  return { verdict: "OK", files: manifest.filter((m) => m.stored).length, skipped, newest };
}
