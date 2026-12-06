// The Apps Script that moves Drive work into private custody, proven against a mocked Drive (idp#9317).
// It runs in the founder's Google account, so what it does cannot be observed from the repo; these
// tests hold what must be true of it: every file lands exactly once, the cursor moves on every run,
// timestamp ties across a batch edge lose nothing, junk is excluded and agy-*, quarantine and root
// files are included, a v1 install is migrated, and a window too big to scan halves instead of skipping.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const code = fs.readFileSync(new URL("../apps-script/drive-custody-sync.gs", import.meta.url), "utf8");

function run({ breakList = false, files, startCursor = '2026-11-19T00:00:00.000Z', nowMs, maxRuns = 200, scanCost = 0, perItemMs = 0, initProps = null }) {
  const props = initProps || { GITHUB_TOKEN: 't', SCHEMA: 'v2', LAST_SYNC_ISO: startCursor };
  const committed = {}; const commits = []; let clock = nowMs; const states = [];
  const folders = {};
  const mkFolder = (id, name, parent) => (folders[id] = { id, name, parents: parent ? [parent] : ['root'] });
  mkFolder('f1', 'agy-20261130'); mkFolder('f2', 'quarantine'); mkFolder('f3', 'node_modules'); mkFolder('mac', 'My MacBook Pro'); mkFolder('offload', 'estate-offload'); mkFolder('outbox', 'Meridian-Submit-Outbox');
  const resp = (code, body) => ({ getResponseCode: () => code, getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)), getContent: () => Buffer.from(typeof body === 'string' ? body : 'c') });
  const byId = Object.fromEntries(files.map((f) => [f.id, f]));
  const fetches = [];
  const fetchMock = (url) => {
    fetches.push(url);
    const u = new URL(url);
    const m = /\/files\/([^/?]+)(\/export)?$/.exec(u.pathname);
    if (m) return m[2] ? resp(200, '# doc ' + m[1]) : resp(200, 'x' + m[1]);
    const q = u.searchParams.get('q') || '';
    if (breakList) return resp(403, 'rateLimitExceeded');
    if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) return resp(200, { files: Object.values(folders).map((f) => ({ id: f.id, name: f.name, parents: f.parents })) });
    const ge = /modifiedTime >= '([^']+)'/.exec(q)[1], lt = /modifiedTime < '([^']+)'/.exec(q)[1];
    let hit = files.filter((f) => f.ms >= Date.parse(ge) && f.ms < Date.parse(lt)).sort((a, b) => a.ms - b.ms);
    if (q.includes("mimeType = 'application/zip'")) hit = hit.filter((f) => ['application/zip', 'application/vnd.google-apps.document', 'application/vnd.google-apps.spreadsheet', 'text/markdown', 'application/json'].includes(f.mime || 'text/markdown') || (f.mime || '').includes('makersuite') || f.name.endsWith('.zip'));
    clock += scanCost + perItemMs * hit.length;
    const start = Number(u.searchParams.get('pageToken') || 0), page = 300;
    const rows = hit.slice(start, start + page).map((f) => ({ id: f.id, name: f.name, mimeType: f.mime || 'text/markdown', size: String(f.size || 10), modifiedTime: new Date(f.ms).toISOString(), parents: f.parent ? [f.parent] : ['root'] }));
    return resp(200, start + page < hit.length ? { files: rows, nextPageToken: String(start + page) } : { files: rows });
  };
  const sandbox = {
    console, Date: class extends Date { constructor(...a) { a.length ? super(...a) : super(clock); } static now() { return clock; } },
    Logger: { log: () => {} },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = String(v); },
      deleteProperty: (k) => { delete props[k]; }, getKeys: () => Object.keys(props) }) },
    ScriptApp: { getOAuthToken: () => 'o' },
    Utilities: { base64Encode: (x) => Buffer.from(x).toString('base64'), Charset: { UTF_8: 'utf8' } },
    UrlFetchApp: { fetch: fetchMock },
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nglobalThis.__sync = syncDriveToGitHub; globalThis.__commit = (f) => { commitBatchToGitHub_ = f; };', sandbox);
  sandbox.__commit((token, repo, branch, entries) => {
    commits.push(entries.map((e) => e.path));
    for (const e of entries) {
      if (e.path === 'drive-custody/_sync-state.json') states.push(JSON.parse(Buffer.from(e.base64Content, 'base64').toString()));
      else committed[e.path] = (committed[e.path] || 0) + 1;
    }
    return 'sha' + commits.length;
  });
  let cursors = [props.LAST_SYNC_ISO];
  for (let r = 0; r < maxRuns; r++) {
    clock += 5 * 60 * 1000;
    sandbox.__sync();
    cursors.push(props.LAST_SYNC_ISO);
    const last = states[states.length - 1];
    if (last && last.window_drained && last.at_head && last.committed === 0 && last.backfill && (last.backfill.done || last.backfill.skipped === 'backfill_done')) break;
  }
  return { committed, commits, states, cursors, props, fetches };
}

const D = Date.parse("2026-11-19T00:00:00Z");
const mk = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test("a 500-file backlog with 60 timestamp ties lands exactly once and the cursor never moves backwards", () => {
  const files = mk(500, (i) => ({ id: "a" + i, name: "doc" + i + ".md", ms: D + (i < 60 ? 3 * 86400000 : Math.floor(i * 1.9e6)), parent: i % 3 === 0 ? "f1" : null }));
  const r = run({ files, nowMs: D + 12 * 86400000 });
  assert.equal(Object.keys(r.committed).length, 500);
  assert.ok(Object.values(r.committed).every((n) => n === 1), "each exactly once");
  assert.ok(r.cursors.every((c, i) => i === 0 || c >= r.cursors[i - 1]), "cursor never moves backwards");
  assert.ok(r.states.length > 0 && r.states.every((s) => s.schema === "v3"), "a drain-state file every run");
});

test("junk is excluded; agy-*, quarantine and root files are included under their folder path", () => {
  const files = [
    { id: "j1", name: "x.md", ms: D + 1e6, parent: "f3" }, { id: "j2", name: ".DS_Store", ms: D + 2e6 },
    { id: "k1", name: "lane-census.md", ms: D + 3e6, parent: "f1" },
    { id: "k2", name: "Gemini_3D_Estate_Audit", ms: D + 4e6, mime: "application/vnd.google-apps.document" },
    { id: "q1", name: "recovered.py", ms: D + 5e6, parent: "f2" },
  ];
  const r = run({ files, nowMs: D + 2 * 86400000 });
  assert.deepEqual(Object.keys(r.committed).sort(), ["drive-custody/_root/Gemini_3D_Estate_Audit.md", "drive-custody/agy-20261130/lane-census.md", "drive-custody/quarantine/recovered.py"]);
});

test("a v1 install is migrated: stale per-file marks are cleared, the cursor restarts, files v1 skipped now land", () => {
  const files = [{ id: "m1", name: "agy.md", ms: D + 86400000, parent: "f1" }, { id: "m2", name: "receipt.md", ms: D + 2 * 86400000 }];
  const v1 = { GITHUB_TOKEN: "t", LAST_SYNC_ISO: "2026-11-25T00:00:00.000Z", FILE_TS_m1: String(D + 86400000), FILE_TS_m2: String(D + 2 * 86400000) };
  const r = run({ files, nowMs: D + 4 * 86400000, initProps: v1 });
  assert.deepEqual(Object.keys(r.committed).sort(), ["drive-custody/_root/receipt.md", "drive-custody/agy-20261130/agy.md"]);
  assert.equal(r.props.SCHEMA, "v3");
});

test("a window too big to enumerate inside the 150 s budget halves, and nothing is skipped", () => {
  const files = mk(400, (i) => ({ id: "h" + i, name: "h" + i + ".md", ms: D + Math.floor(i * 1.2e6) }));
  const r = run({ files, nowMs: D + 9 * 86400000, perItemMs: 4000, maxRuns: 400 });
  assert.ok(r.states.some((s) => s.note === "window_halved" || (s.backfill && s.backfill.note === "window_halved")), "a window halved at least once");
  assert.equal(Object.keys(r.committed).length, 400);
  assert.ok(Object.values(r.committed).every((n) => n === 1));
});

test("the scan uses the Drive REST API and never the DriveApp iterator that stalled the first v2 run", () => {
  assert.ok(!/DriveApp\.(searchFiles|getFileById|getFolderById)|\.getParents\(|\.getBlob\(/.test(code), "no DriveApp iteration");
  const files = mk(700, (i) => ({ id: "r" + i, name: "r" + i + ".md", ms: D + 3600000 + i * 1000 }));
  const r = run({ files, nowMs: D + 2 * 86400000 });
  assert.equal(Object.keys(r.committed).length, 700, "700 files across 3 list pages all land");
  assert.ok(r.fetches.some((u) => u.includes("pageToken=")), "paging exercised");
});

test("a Drive REST failure is written to the state file instead of failing silently", () => {
  const files = [{ id: "e1", name: "e.md", ms: D + 1e6 }];
  const r = run({ files, nowMs: D + 2 * 86400000, maxRuns: 1, breakList: true });
  assert.equal(r.states[0].note, "drive_error");
  assert.equal(Object.keys(r.committed).length, 0);
});

test("the script reads its token from a script property and never contains one", () => {
  assert.ok(code.includes("getProperty('GITHUB_TOKEN')"));
  assert.ok(!/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/.test(code), "no token literal");
});

test("a file name containing a slash stays one path segment, not a nested directory", () => {
  const files = [{ id: "s1", name: "IDP Slice 3 \u2014 platform/internet-plane (submit/internet-plane-v1)", ms: D + 1e6, mime: "application/vnd.google-apps.document" }];
  const r = run({ files, nowMs: D + 2 * 86400000 });
  const path = Object.keys(r.committed)[0];
  assert.equal(path.split("/").length, 3, path);
  assert.ok(path.startsWith("drive-custody/_root/IDP_Slice_3"), path);
});

test("today's files land before the old backlog: the first run with both present commits the newest 48 hours first", () => {
  const now = D + 20 * 86400000;
  const files = [
    ...mk(50, (i) => ({ id: "old" + i, name: "old" + i + ".md", ms: D + 86400000 + i * 60000 })),
    ...mk(5, (i) => ({ id: "new" + i, name: "new" + i + ".md", ms: now - 3600000 - i * 60000 })),
  ];
  const r = run({ files, nowMs: now, maxRuns: 1 });
  for (let i = 0; i < 5; i++) assert.equal(r.committed["drive-custody/_root/new" + i + ".md"], 1, "new" + i + " lands in the first run");
});

test("once head is idle the old backlog drains, every file exactly once, and the ledger says backfill is done", () => {
  const now = D + 20 * 86400000;
  const files = [...mk(120, (i) => ({ id: "o" + i, name: "o" + i + ".md", ms: D + 86400000 + i * 600000 })), { id: "n0", name: "n0.md", ms: now - 3600000 }];
  const r = run({ files, nowMs: now, maxRuns: 60 });
  assert.equal(Object.keys(r.committed).length, 121);
  assert.ok(Object.values(r.committed).every((n) => n === 1));
  const last = r.states[r.states.length - 1];
  assert.ok(last.backfill.done || last.backfill.skipped === "backfill_done");
});

test("bundles and documents in the old backlog land before a flood of small files in the same window", () => {
  const now = D + 20 * 86400000;
  const files = [
    ...mk(900, (i) => ({ id: "s" + i, name: "session-" + i + ".json", mime: "application/json", ms: D + 12 * 3600000 + i * 1000, parent: "f2" })),
    { id: "z1", name: "MERIDIAN_TEMPO_AND_TEMP_CLASS_IMMUNITY_V1.zip", mime: "application/zip", ms: D + 13 * 3600000 },
    { id: "z2", name: "Gemini_3D_Estate_Audit", mime: "application/vnd.google-apps.document", ms: D + 9 * 86400000 },
  ];
  const r = run({ files, nowMs: now, maxRuns: 6 });
  assert.ok(r.committed["drive-custody/_root/MERIDIAN_TEMPO_AND_TEMP_CLASS_IMMUNITY_V1.zip"] === 1, JSON.stringify(Object.keys(r.committed).slice(0, 5)));
  assert.ok(r.committed["drive-custody/_root/Gemini_3D_Estate_Audit.md"] === 1);
  assert.ok(Object.keys(r.committed).filter((k) => k.includes("session-")).length < 900, "the flood has not all landed before the bundles");
});

test("the work lane leaves a computer backup's markdown to the bulk backlog, so bundles are not queued behind it", () => {
  const now = D + 20 * 86400000;
  const files = [
    ...mk(200, (i) => ({ id: "m" + i, name: "README" + i + ".md", ms: D + 3600000 + i * 1000, parent: "mac" })),
    { id: "z9", name: "MERIDIAN_GEOMETRY_TOPOLOGY_CHRONOS_INTEGRATION_V2.zip", mime: "application/zip", ms: D + 5 * 86400000 },
  ];
  const r = run({ files, nowMs: now, maxRuns: 6 });
  assert.equal(r.committed["drive-custody/_root/MERIDIAN_GEOMETRY_TOPOLOGY_CHRONOS_INTEGRATION_V2.zip"], 1);
  const st = r.states.find((s) => s.work && s.work.committed > 0);
  assert.ok(st && st.work.excluded_in_window >= 200, "the backup's files were excluded from the work lane");
});

test("a file that changes every run never starves the bundles lane", () => {
  const now = D + 20 * 86400000;
  const files = [
    { id: "log", name: "applet_access_history.json", mime: "application/json", ms: now - 60000 },
    ...mk(30, (i) => ({ id: "b" + i, name: "MERIDIAN_B" + i + ".zip", mime: "application/zip", ms: D + 86400000 + i * 3600000 })),
  ];
  let ms = now;
  const r = run({ files, nowMs: now, maxRuns: 3 });
  const zips = Object.keys(r.committed).filter((k) => k.endsWith(".zip"));
  assert.equal(zips.length, 30, "every bundle lands although head always has the log to take");
});

test("AI Studio prompts saved before the bulk sync's start date are captured by the bundles lane", () => {
  const now = D + 20 * 86400000;
  const files = [{ id: "p1", name: "Project Crescendo: Operational Orchestration", mime: "application/vnd.google-makersuite.prompt", ms: Date.parse("2026-11-16T10:00:00Z") }];
  const r = run({ files, nowMs: now, maxRuns: 6 });
  assert.equal(Object.keys(r.committed).filter((k) => k.includes("Project_Crescendo")).length, 1, JSON.stringify(Object.keys(r.committed)));
});

test("Google Sheets master ledgers export to .xlsx and land via work lane", () => {
  const now = D + 20 * 86400000;
  const files = [{ id: "sh1", name: "Meridian Master Instruction Ledger (2026-12-05)", mime: "application/vnd.google-apps.spreadsheet", ms: D + 2 * 86400000 }];
  const r = run({ files, nowMs: now, maxRuns: 6 });
  const hit = Object.keys(r.committed).filter((k) => k.endsWith(".xlsx"));
  assert.equal(hit.length, 1, JSON.stringify(Object.keys(r.committed)));
});

test("priority custody folders (Meridian-Submit-Outbox JSON) drain ahead of _root clutter and estate-offload is skipped from work", () => {
  const now = D + 20 * 86400000;
  const files = [
    ...mk(80, (i) => ({ id: "off" + i, name: "ptr" + i + ".json", mime: "application/json", ms: D + 1000 + i * 1000, parent: "offload" })),
    ...mk(80, (i) => ({ id: "root" + i, name: "noise" + i + ".md", mime: "text/markdown", ms: D + 2000 + i * 1000 })),
    { id: "pkt1", name: "PACKET_20261130_2110Z_BRAIN_HUB_WORKER_DOORS.json", mime: "application/json", ms: D + 500000, parent: "outbox" },
  ];
  const r = run({ files, nowMs: now, maxRuns: 5 });
  assert.equal(r.committed["drive-custody/Meridian-Submit-Outbox/PACKET_20261130_2110Z_BRAIN_HUB_WORKER_DOORS.json"], 1);
  const st = r.states.find((s) => s.work && s.work.committed > 0);
  assert.ok(st && st.work.excluded_in_window >= 80, "estate-offload files were excluded from the work lane");
  const workCommit = r.commits.find((c) => c.some((p) => String(p).includes("PACKET_20261130_2110Z")));
  assert.ok(workCommit && String(workCommit[0]).includes("Meridian-Submit-Outbox/PACKET_20261130_2110Z"), "Outbox packet ranked before _root noise");
});

test("Standing Order #1 negative falsifier: drive-custody-sync.gs carries zero GCP WIF or gcloud dependencies", () => {
  assert.equal(/gcloud|workload_identity|GCP_WORKLOAD_IDENTITY/i.test(code), false);
});
