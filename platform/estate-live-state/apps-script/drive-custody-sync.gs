/**
 * Drive -> GitHub custody from inside your Google account (idp#9260, v2, idp#9317).
 *
 * v1 only accepted six folder names and a root-name prefix list, so most of the founder's Drive work
 * (agy-*, receipts, session-pointers, quarantine, root files such as Gemini_3D_...) never reached
 * custody, and its cursor only advanced when the whole backlog drained inside one 150 s run, which
 * never happens with thousands of matches. v2:
 *   - includes every file the account owns, except junk folders and unexportable Google types;
 *   - walks the backlog in adaptive time windows, oldest first, and advances the cursor on EVERY run
 *     (a batch is a prefix of the sorted window, so nothing is skipped);
 *   - commits drive-custody/_sync-state.json each run (cursor, window, scanned, committed, exhausted),
 *     so the drain is provable from GitHub with no access to this editor.
 *   - scans through the Drive REST API (one list call per 1000 files plus one folder map held in
 *     memory). The DriveApp iterator took over 150 s to return its first file on this Drive, so the
 *     first v2 run scanned 0 files and halved its window; no window size fixes that.
 */
const DEFAULT_GITHUB_REPO = 'chidionyema/gemini-sync';
const DEFAULT_BRANCH = 'main';
const INITIAL_CUTOFF_ISO = '2026-11-19T00:00:00.000Z';
const SCHEMA_VERSION = 'v3';
const HEAD_LOOKBACK_HOURS = 48;
// The bundles-and-documents lane reaches back to here, before the 19 Nov start of the bulk sync:
// AI Studio prompts saved from 30 Oct were never copied because they predate it (idp#9317).
const WORK_START_ISO = '2026-10-01T00:00:00.000Z';
const MAX_FILES_PER_RUN = 40;
const MAX_FILE_BYTES = 9 * 1024 * 1024;
const MAX_RUN_PAYLOAD_BYTES = 28 * 1024 * 1024;
const SCAN_BUDGET_MS = 150 * 1000;
const MIN_WINDOW_HOURS = 1;
const MAX_WINDOW_HOURS = 24 * 14;
const IGNORED_FOLDER_NAMES = ['Lost and Found', '.venv', 'venv', 'node_modules', '.git', '__pycache__', '.Trash', 'target', 'dist', '.next', 'site-packages'];
const IGNORED_NAME_PATTERN = /(^\.DS_Store$|^Thumbs\.db$|~\$|\.tmp$|\.pyc$|\.log$)/i;

/**
 * Run this function ONCE from the Apps Script toolbar.
 * Verifies GitHub connectivity, sets the 19 Nov 2026 recovery cursor,
 * installs the 5-minute background trigger, and runs the first sync batch immediately.
 */
function setupOnce() {
  const props = PropertiesService.getScriptProperties();
  const token = (props.getProperty('GITHUB_TOKEN') || '').trim();
  if (!token) {
    throw new Error('Missing GITHUB_TOKEN in Project Settings -> Script Properties.');
  }

  const repo = (props.getProperty('GITHUB_REPO') || DEFAULT_GITHUB_REPO).trim();
  verifyGitHubRepo_(token, repo);

  if (!props.getProperty('LAST_SYNC_ISO')) {
    props.setProperty('LAST_SYNC_ISO', INITIAL_CUTOFF_ISO);
  }

  // Remove any duplicate triggers for syncDriveToGitHub
  const existing = ScriptApp.getProjectTriggers();
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === 'syncDriveToGitHub') {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }

  ScriptApp.newTrigger('syncDriveToGitHub')
    .timeBased()
    .everyMinutes(5)
    .create();

  Logger.log('Trigger installed (every 5 minutes). Running initial sync batch now...');
  syncDriveToGitHub();
}

/**
 * Scheduled 5-minute handler. Two lanes share one run and one ledger:
 *   head  - the last 48 hours first, then every minute-old change, so today's work lands within a run;
 *   work  - every zip and document since 19 Nov, ahead of the bulk backlog, only when head has nothing;
 *   back  - the whole older backlog (19 Nov up to where head starts), only when head and work have nothing.
 * Each lane's cursor advances on every run; the ledger says how far behind now each one is.
 */
function syncDriveToGitHub() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('Another sync run is already active; skipping.');
    return;
  }
  const startedMs = Date.now();
  try {
    const props = PropertiesService.getScriptProperties();
    const token = (props.getProperty('GITHUB_TOKEN') || '').trim();
    if (!token) throw new Error('Missing GITHUB_TOKEN in Script Properties.');
    const repo = (props.getProperty('GITHUB_REPO') || DEFAULT_GITHUB_REPO).trim();
    const branch = (props.getProperty('GITHUB_BRANCH') || DEFAULT_BRANCH).trim();

    migrateToV2_(props);
    migrateToV3_(props);
    migrateWorkStart_(props);

    const ctx = { props: props, driveToken: ScriptApp.getOAuthToken(), startedMs: startedMs, folderIndex: null, folderMs: 0, foldersIndexed: 0 };
    const head = scanLane_(ctx, LANES.head, 0);
    if (head.error) {
      // Visible from GitHub without opening this editor: the ledger carries the failure.
      Logger.log('Drive scan failed: ' + head.error);
      writeStateOnly_(token, repo, branch, { cursor: head.cursorIso, window_hours: head.windowHours, scanned: 0, committed: 0, exhausted: false, note: 'drive_error', error: head.error });
      return;
    }
    // head, then work, then back: a lane yields only to a lane before it that filled the run.
    // (A file that changes every few minutes, such as AI Studio's access log, used to keep head
    // 'busy' forever, so the bundles lane never ran: 4 of ~66 bundles reached custody by 4 Dec.)
    const backEndMs = Number(ctx.props.getProperty('BACK_END_MS') || '0');
    const lanes = [head];
    const skips = {};
    let blocker = head.timedOut ? 'head_window_halved' : (head.candidates.length >= MAX_FILES_PER_RUN ? 'head_has_work' : '');
    const later = [LANES.work, LANES.back];
    for (let q = 0; q < later.length; q++) {
      const lane = later[q];
      if (blocker) { skips[lane.name] = blocker; continue; }
      if (Date.now() - startedMs >= 100 * 1000) { skips[lane.name] = 'no_time_left'; blocker = 'no_time_left'; continue; }
      const r = scanLane_(ctx, lane, backEndMs);
      if (r.error) { skips[lane.name] = 'drive_error: ' + r.error; blocker = lane.name + '_error'; continue; }
      if (r.skipped) { skips[lane.name] = lane.name === 'back' ? 'backfill_done' : lane.name + '_done'; continue; }
      lanes.push(r);
      if (r.timedOut) blocker = lane.name + '_window_halved';
      else if (r.candidates.length >= MAX_FILES_PER_RUN) blocker = lane.name + '_has_work';
    }

    const entries = [];
    const results = {};
    for (let li = 0; li < lanes.length; li++) {
      const r = lanes[li];
      if (r.timedOut) {
        props.setProperty(r.lane.windowKey, String(Math.max(MIN_WINDOW_HOURS, Math.floor(r.windowHours / 2))));
        Logger.log(r.lane.name + ': window of ' + r.windowHours + 'h not enumerable in budget; halving.');
      }
      const took = r.timedOut ? emptyTake_() : takeFromLane_(ctx, r);
      r.took = took;
      for (let k = 0; k < took.prepared.length; k++) entries.push(took.prepared[k]);
      results[r.lane.name] = laneState_(r, took);
    }

    const state = results.head;
    state.run_at = new Date().toISOString();
    state.schema = SCHEMA_VERSION;
    state.folders_indexed = ctx.foldersIndexed;
    state.folder_ms = ctx.folderMs;
    state.elapsed_ms = Date.now() - startedMs;
    state.work = results.work || { skipped: skips.work || '', done: workIsDone_(props) };
    state.backfill = results.back || { skipped: skips.back || '', done: backIsDone_(props) };
    entries.push({ fileId: '_state', updatedMs: 0, updatedIso: state.run_at, path: 'drive-custody/_sync-state.json', base64Content: Utilities.base64Encode(JSON.stringify(state, null, 2), Utilities.Charset.UTF_8) });

    const commitSha = commitBatchToGitHub_(token, repo, branch, entries);
    for (let li = 0; li < lanes.length; li++) {
      const r = lanes[li];
      for (let j = 0; j < r.took.prepared.length; j++) {
        props.setProperty('FILE_TS_' + r.took.prepared[j].fileId, String(r.took.prepared[j].updatedMs));
      }
      if (!r.timedOut) {
        props.setProperty(r.lane.cursorKey, results[r.lane.name].cursor_after);
        if (r.took.drained && r.scanned > 0 && r.windowHours < MAX_WINDOW_HOURS) props.setProperty(r.lane.windowKey, String(Math.min(MAX_WINDOW_HOURS, r.windowHours * 2)));
      }
    }
    Logger.log('Synced ' + entries.length + ' entr(ies) in ' + commitSha + '; head ' + state.cursor_before + ' -> ' + state.cursor_after + ' drained=' + state.window_drained);
  } finally {
    lock.releaseLock();
  }
}

const PRIORITY_WORK_TOPS = ['Meridian-Submit-Outbox', 'Meridian-Direct-Inbox', 'Google_AI_Studio', 'Meridian-Deliverables-2026-11-22', 'root-specs'];

const LANES = {
  head: { name: 'head', cursorKey: 'HEAD_CURSOR', windowKey: 'HEAD_WINDOW_HOURS', isHead: true, defaultWindow: 48 },
  // Bundles, packets, specs, and spreadsheets: the founder's high-signal work products, swept
  // ahead of bulk files, with priority custody folders ordered ahead of _root repo clutter.
  work: { name: 'work', cursorKey: 'WORK_CURSOR', windowKey: 'WORK_WINDOW_HOURS', isHead: false, defaultWindow: MAX_WINDOW_HOURS,
    extraQ: " and (mimeType = 'application/zip' or mimeType = 'application/x-zip-compressed' or mimeType = 'application/vnd.google-apps.document' or mimeType = 'application/vnd.google-apps.spreadsheet' or mimeType = 'text/markdown' or mimeType = 'application/json' or mimeType contains 'makersuite' or name contains '.zip')",
    // Computer backup worktrees and estate-offload pointers belong in bulk backfill, not work.
    skipTops: ['My_MacBook_Pro', 'estate-offload'],
    priorityTops: PRIORITY_WORK_TOPS,
    jsonOnlyInPriority: true },
  back: { name: 'back', cursorKey: 'LAST_SYNC_ISO', windowKey: 'WINDOW_HOURS', isHead: false, defaultWindow: 24 }
};

function workIsDone_(props) {
  return new Date(props.getProperty('WORK_CURSOR') || INITIAL_CUTOFF_ISO).getTime() >= Number(props.getProperty('BACK_END_MS') || '0');
}

function backIsDone_(props) {
  return new Date(props.getProperty('LAST_SYNC_ISO') || INITIAL_CUTOFF_ISO).getTime() >= Number(props.getProperty('BACK_END_MS') || '0');
}

function emptyTake_() {
  return { prepared: [], taken: 0, lastTakenIso: null, drained: false };
}

/** Lists one lane's window through REST and sorts out what is a candidate. Never writes anything. */
function scanLane_(ctx, lane, capMs) {
  const props = ctx.props;
  const cursorIso = props.getProperty(lane.cursorKey) || INITIAL_CUTOFF_ISO;
  const cursorMs = new Date(cursorIso).getTime();
  let windowHours = Number(props.getProperty(lane.windowKey) || String(lane.defaultWindow || 24));
  windowHours = Math.max(MIN_WINDOW_HOURS, Math.min(MAX_WINDOW_HOURS, windowHours));
  const nowMs = Date.now();
  let windowEndMs = Math.min(cursorMs + windowHours * 3600 * 1000, nowMs + 60 * 1000);
  if (!lane.isHead) windowEndMs = Math.min(windowEndMs, capMs);
  const r = {
    lane: lane, cursorIso: cursorIso, cursorMs: cursorMs, windowHours: windowHours, windowEndMs: windowEndMs,
    windowEndIso: new Date(Math.max(windowEndMs, cursorMs)).toISOString(),
    atHead: lane.isHead && windowEndMs >= nowMs, nowMs: nowMs, capMs: capMs,
    candidates: [], scanned: 0, excluded: 0, timedOut: false, listMs: 0, topDirs: {}, error: '', skipped: false
  };
  if (!lane.isHead && cursorMs >= capMs) { r.skipped = true; return r; }
  try {
    if (!ctx.folderIndex) {
      const t0 = Date.now();
      ctx.folderIndex = fetchFolderIndex_(ctx.driveToken);
      ctx.folderMs = Date.now() - t0;
      ctx.foldersIndexed = Object.keys(ctx.folderIndex).length;
    }
    const tList = Date.now();
    const listed = listWindowFiles_(ctx.driveToken, cursorIso, r.windowEndIso, ctx.startedMs, lane.extraQ);
    r.listMs = Date.now() - tList;
    r.scanned = listed.files.length;
    r.timedOut = listed.timedOut;
    if (!r.timedOut) {
      for (let i = 0; i < listed.files.length; i++) {
        const f = listed.files[i];
        const route = classifyDriveFile_(f, ctx.folderIndex);
        if (!route.include) { r.excluded++; continue; }
        const top = route.destPath.split('/')[1];
        if (lane.skipTops && lane.skipTops.indexOf(top) !== -1) { r.excluded++; continue; }
        const inPriority = Boolean(lane.priorityTops && lane.priorityTops.indexOf(top) !== -1);
        if (lane.jsonOnlyInPriority && (f.mimeType || '') === 'application/json' && !inPriority) { r.excluded++; continue; }
        r.topDirs[top] = (r.topDirs[top] || 0) + 1;
        const updatedMs = Date.parse(f.modifiedTime);
        const prevSyncedMs = Number(props.getProperty('FILE_TS_' + f.id) || '0');
        if (updatedMs <= prevSyncedMs) continue;
        const priorityRank = inPriority ? 0 : 1;
        r.candidates.push({ file: f, updatedIso: f.modifiedTime, updatedMs: updatedMs, destPath: route.destPath, priorityRank: priorityRank });
      }
      r.candidates.sort(function(a, b) {
        if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
        return a.updatedMs - b.updatedMs;
      });
    }
  } catch (e) {
    r.error = String(e && e.message || e).slice(0, 300);
  }
  return r;
}

/** Downloads up to MAX_FILES_PER_RUN of a lane's candidates, oldest first, within the run budget. */
function takeFromLane_(ctx, r) {
  const props = ctx.props;
  const prepared = [];
  let payloadBytes = 0;
  let taken = 0;
  let lastTakenIso = null;
  for (let i = 0; i < r.candidates.length && taken < MAX_FILES_PER_RUN; i++) {
    if (Date.now() - ctx.startedMs > SCAN_BUDGET_MS + 60 * 1000) break;
    const item = r.candidates[i];
    const payload = extractFilePayload_(item.file, item.destPath, ctx.driveToken);
    const size = payload ? payload.base64Content.length * 0.75 : 0;
    if (payload && prepared.length > 0 && payloadBytes + size > MAX_RUN_PAYLOAD_BYTES) break;
    taken++;
    lastTakenIso = item.updatedIso;
    if (payload) {
      payloadBytes += size;
      prepared.push({ fileId: item.file.id, updatedMs: item.updatedMs, updatedIso: item.updatedIso, path: payload.finalPath, base64Content: payload.base64Content });
    } else {
      props.setProperty('FILE_TS_' + item.file.id, String(item.updatedMs));
    }
  }
  return { prepared: prepared, taken: taken, lastTakenIso: lastTakenIso, drained: taken >= r.candidates.length };
}

/** One lane's slice of the ledger, including the cursor it will move to. */
function laneState_(r, took) {
  let next = r.cursorIso;
  if (!r.timedOut) {
    if (took.drained) {
      next = new Date(Math.max(r.cursorMs, r.windowEndMs)).toISOString();
      if (r.lane.isHead && r.atHead) next = new Date(Math.max(r.cursorMs, r.nowMs - 5 * 60 * 1000)).toISOString();
    } else if (took.lastTakenIso) {
      next = new Date(new Date(took.lastTakenIso).getTime() - 1000).toISOString();
    }
  }
  const st = {
    cursor_before: r.cursorIso, cursor_after: next, window_hours: r.windowHours, window_end: r.windowEndIso,
    scanned_in_window: r.scanned, candidates_in_window: r.candidates.length, committed: took.prepared.length,
    window_drained: r.timedOut ? false : took.drained, at_head: r.atHead,
    backlog_remaining_in_window: Math.max(0, r.candidates.length - took.taken),
    excluded_in_window: r.excluded, list_ms: r.listMs, top_dirs: topDirsOf_(r.topDirs)
  };
  if (r.timedOut) st.note = 'window_halved';
  if (!r.lane.isHead) {
    st.end = new Date(r.capMs).toISOString();
    st.done = !r.timedOut && took.drained && r.windowEndMs >= r.capMs;
  }
  return st;
}

/** The ten biggest top-level folders in this window, so what is flooding custody is visible. */
function topDirsOf_(counts) {
  const rows = Object.keys(counts).map(function(k) { return [k.slice(0, 60), counts[k]]; });
  rows.sort(function(a, b) { return b[1] - a[1]; });
  return rows.slice(0, 10);
}

function writeStateOnly_(token, repo, branch, state) {
  state.run_at = new Date().toISOString();
  state.schema = SCHEMA_VERSION;
  commitBatchToGitHub_(token, repo, branch, [{ fileId: '_state', updatedMs: 0, updatedIso: state.run_at, path: 'drive-custody/_sync-state.json', base64Content: Utilities.base64Encode(JSON.stringify(state, null, 2), Utilities.Charset.UTF_8) }]);
}

/**
 * One-time: v1 marked files it did not include as seen, and its cursor never moved. v2 includes
 * more, so every per-file mark is cleared and the cursor restarts at the recovery date; identical
 * bytes commit as a no-op, so nothing is duplicated.
 */
function migrateToV2_(props) {
  const have = props.getProperty('SCHEMA');
  if (have === 'v2' || have === SCHEMA_VERSION) return;
  const all = props.getKeys();
  for (let i = 0; i < all.length; i++) {
    if (all[i].indexOf('FILE_TS_') === 0) props.deleteProperty(all[i]);
  }
  props.setProperty('LAST_SYNC_ISO', INITIAL_CUTOFF_ISO);
  props.setProperty('WINDOW_HOURS', '24');
  props.setProperty('SCHEMA', 'v2');
}

/**
 * v3: the newest 48 hours get their own lane so today's files land first; the older backlog (the
 * existing cursor) keeps draining up to where that lane starts. Per-file marks are kept.
 */
function migrateToV3_(props) {
  if (props.getProperty('SCHEMA') === SCHEMA_VERSION) return;
  const headStart = Date.now() - HEAD_LOOKBACK_HOURS * 3600 * 1000;
  props.setProperty('HEAD_CURSOR', new Date(headStart).toISOString());
  props.setProperty('HEAD_WINDOW_HOURS', String(HEAD_LOOKBACK_HOURS));
  props.setProperty('BACK_END_MS', String(headStart));
  props.setProperty('SCHEMA', SCHEMA_VERSION);
}

/** Once per WORK_START_ISO: the bundles-and-documents lane restarts from it. Per-file marks keep
 * anything already copied from being copied again. */
function migrateWorkStart_(props) {
  if (props.getProperty('WORK_START') === WORK_START_ISO) return;
  props.setProperty('WORK_CURSOR', WORK_START_ISO);
  props.setProperty('WORK_WINDOW_HOURS', String(MAX_WINDOW_HOURS));
  props.setProperty('WORK_START', WORK_START_ISO);
}

/**
 * Static scope anchor: keeps the Drive OAuth scope in this project's authorisation, because the
 * token used for the REST calls below comes from ScriptApp.getOAuthToken().
 */
function oauthScopeAnchor_() {
  if (false) DriveApp.getRootFolder();
}

function driveGetJson_(driveToken, url) {
  const res = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + driveToken }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('Drive REST ' + res.getResponseCode() + ': ' + String(res.getContentText()).slice(0, 160));
  return JSON.parse(res.getContentText());
}

/** Every folder the account owns, in one pass: id -> {name, parent}. */
function fetchFolderIndex_(driveToken) {
  const index = {};
  let pageToken = '';
  let pages = 0;
  do {
    const q = "mimeType = 'application/vnd.google-apps.folder' and trashed = false and 'me' in owners";
    let url = 'https://www.googleapis.com/drive/v3/files?pageSize=1000&q=' + encodeURIComponent(q) +
      '&fields=' + encodeURIComponent('nextPageToken,files(id,name,parents)');
    if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);
    const res = driveGetJson_(driveToken, url);
    const rows = res.files || [];
    for (let i = 0; i < rows.length; i++) {
      index[rows[i].id] = { name: rows[i].name || 'folder', parent: rows[i].parents && rows[i].parents.length ? rows[i].parents[0] : null };
    }
    pageToken = res.nextPageToken || '';
    pages++;
  } while (pageToken && pages < 50);
  return index;
}

/** Files modified inside [fromIso, toIso), 1000 per call (unsorted); stops at the scan budget. */
function listWindowFiles_(driveToken, fromIso, toIso, startedMs, extraQ) {
  const files = [];
  let pageToken = '';
  const q = "modifiedTime >= '" + fromIso + "' and modifiedTime < '" + toIso + "' and trashed = false and 'me' in owners" +
    " and mimeType != 'application/vnd.google-apps.folder'" + (extraQ || '');
  do {
    // No orderBy: the whole window is listed and sorted here, and a server-side sort over this many
    // files is what made each page take half a minute.
    let url = 'https://www.googleapis.com/drive/v3/files?pageSize=1000&q=' + encodeURIComponent(q) +
      '&fields=' + encodeURIComponent('nextPageToken,files(id,name,mimeType,size,modifiedTime,parents)');
    if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);
    const res = driveGetJson_(driveToken, url);
    const rows = res.files || [];
    for (let i = 0; i < rows.length; i++) files.push(rows[i]);
    pageToken = res.nextPageToken || '';
    if (Date.now() - startedMs > SCAN_BUDGET_MS) return { files: files, timedOut: true };
  } while (pageToken);
  return { files: files, timedOut: false };
}

function folderChainFromIndex_(index, parentId) {
  const chain = [];
  let cur = parentId;
  let depth = 0;
  while (cur && index[cur] && depth < 20) {
    if (index[cur].name !== 'My Drive') chain.unshift(index[cur].name);
    cur = index[cur].parent;
    depth++;
  }
  return chain;
}

/**
 * Includes every owned file unless a parent folder is junk, the name is junk, or the type cannot
 * be exported. Path mirrors the Drive folder chain; root files go under drive-custody/_root/.
 */
function classifyDriveFile_(f, folderIndex) {
  const mime = f.mimeType || '';
  if (
    mime === 'application/vnd.google-apps.folder' ||
    mime === 'application/vnd.google-apps.shortcut' ||
    mime === 'application/vnd.google-apps.script' ||
    mime === 'inode/symlink'
  ) {
    return { include: false };
  }
  if (IGNORED_NAME_PATTERN.test(f.name || '')) return { include: false };
  const chain = folderChainFromIndex_(folderIndex, f.parents && f.parents.length ? f.parents[0] : null);
  for (let i = 0; i < chain.length; i++) {
    if (IGNORED_FOLDER_NAMES.indexOf(chain[i]) !== -1) return { include: false };
  }
  const safeName = sanitizeSegment_(f.name);
  const dir = chain.length ? chain.map(sanitizeSegment_).join('/') : '_root';
  return { include: true, destPath: 'drive-custody/' + dir + '/' + safeName };
}

function sanitizeSegment_(name) {
  return String(name || 'untitled')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '_');
}

/**
 * Exports Google Docs cleanly to Markdown (.md) and binary/JSON/AI Studio prompts as raw bytes,
 * all through the Drive REST API.
 */
function extractFilePayload_(f, baseDestPath, driveToken) {
  const mime = f.mimeType || '';
  const auth = { headers: { Authorization: 'Bearer ' + driveToken }, muteHttpExceptions: true };
  const id = encodeURIComponent(f.id);

  if (mime === 'application/vnd.google-apps.document') {
    let res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '/export?mimeType=text/markdown', auth);
    let ext = '.md';
    if (res.getResponseCode() !== 200) {
      res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '/export?mimeType=text/plain', auth);
      ext = '.txt';
    }
    if (res.getResponseCode() !== 200) {
      Logger.log('Skipping unexportable Google Doc: ' + f.name);
      return null;
    }
    const finalPath = baseDestPath.endsWith(ext) ? baseDestPath : baseDestPath + ext;
    return { finalPath: finalPath, base64Content: Utilities.base64Encode(res.getContent()) };
  }

  if (mime === 'application/vnd.google-apps.spreadsheet') {
    let res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '/export?mimeType=' + encodeURIComponent('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), auth);
    let ext = '.xlsx';
    if (res.getResponseCode() !== 200) {
      res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '/export?mimeType=text/csv', auth);
      ext = '.csv';
    }
    if (res.getResponseCode() !== 200) {
      Logger.log('Skipping unexportable Google Sheet: ' + f.name);
      return null;
    }
    const finalPath = baseDestPath.endsWith(ext) ? baseDestPath : baseDestPath + ext;
    return { finalPath: finalPath, base64Content: Utilities.base64Encode(res.getContent()) };
  }

  if (mime.indexOf('application/vnd.google-apps.') === 0) {
    // Skip Slides/Forms/Drawings unless needed
    return null;
  }

  const size = Number(f.size || '0');
  if (size > MAX_FILE_BYTES) {
    const pointer = JSON.stringify({
      skipped_reason: 'exceeds_9mb_apps_script_limit',
      name: f.name,
      size_bytes: size,
      updated_at: f.modifiedTime
    }, null, 2);
    return { finalPath: baseDestPath + '.large-pointer.json', base64Content: Utilities.base64Encode(pointer, Utilities.Charset.UTF_8) };
  }

  const mediaRes = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '?alt=media', auth);
  if (mediaRes.getResponseCode() !== 200) return null;
  const bytes = mediaRes.getContent();
  if (!bytes) return null;

  let finalPath = baseDestPath;
  if ((mime.indexOf('makersuite') !== -1 || mime.indexOf('aistudio') !== -1) && finalPath.indexOf('.') === -1) {
    finalPath = finalPath + '.aistudio.json';
  }
  return { finalPath: finalPath, base64Content: Utilities.base64Encode(bytes) };
}

/**
 * Commits all modified files in a SINGLE atomic Git commit on GitHub (zero PRs, zero branch clutter).
 */
function commitBatchToGitHub_(token, repo, branch, entries) {
  const apiBase = 'https://api.github.com/repos/' + repo;

  // Check if target branch exists (handles brand-new empty repositories cleanly)
  const refRes = ghRequest_(token, 'get', apiBase + '/git/ref/heads/' + encodeURIComponent(branch), null, true);
  if (refRes.code === 404 || refRes.code === 409) {
    // Bootstrap empty repository with first file via Contents API
    const first = entries[0];
    ghRequest_(token, 'put', apiBase + '/contents/' + encodePath_(first.path), {
      message: 'chore(custody): bootstrap drive sync (' + first.path + ')',
      content: first.base64Content,
      branch: branch
    }, false);
    if (entries.length === 1) return 'bootstrap-init';
    entries = entries.slice(1);
  }

  const headRef = ghRequest_(token, 'get', apiBase + '/git/ref/heads/' + encodeURIComponent(branch), null, false).body;
  const parentCommitSha = headRef.object.sha;
  const parentCommit = ghRequest_(token, 'get', apiBase + '/git/commits/' + parentCommitSha, null, false).body;
  const baseTreeSha = parentCommit.tree.sha;

  const treeItems = [];
  for (let i = 0; i < entries.length; i++) {
    const blob = ghRequest_(token, 'post', apiBase + '/git/blobs', {
      content: entries[i].base64Content,
      encoding: 'base64'
    }, false).body;

    treeItems.push({
      path: entries[i].path,
      mode: '100644',
      type: 'blob',
      sha: blob.sha
    });
  }

  const newTree = ghRequest_(token, 'post', apiBase + '/git/trees', {
    base_tree: baseTreeSha,
    tree: treeItems
  }, false).body;

  if (newTree.sha === baseTreeSha) {
    return parentCommitSha; // Byte-identical content; skip empty commit
  }

  const newCommit = ghRequest_(token, 'post', apiBase + '/git/commits', {
    message: 'chore(drive-custody): auto-sync ' + entries.length + ' Drive artifact(s)',
    tree: newTree.sha,
    parents: [parentCommitSha]
  }, false).body;

  ghRequest_(token, 'patch', apiBase + '/git/refs/heads/' + encodeURIComponent(branch), {
    sha: newCommit.sha,
    force: false
  }, false);

  return newCommit.sha;
}

function verifyGitHubRepo_(token, repo) {
  const res = ghRequest_(token, 'get', 'https://api.github.com/repos/' + repo, null, false);
  Logger.log('Connected to GitHub repository: ' + res.body.full_name + ' (private=' + res.body.private + ')');
}

function encodePath_(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

function ghRequest_(token, method, url, payloadObj, allowErrors) {
  const opts = {
    method: method,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Meridian-AppsScript-Custody-Sync/1.0'
    },
    muteHttpExceptions: true
  };
  if (payloadObj !== null) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(payloadObj);
  }
  const res = UrlFetchApp.fetch(url, opts);
  const code = res.getResponseCode();
  const text = res.getContentText();
  if (!allowErrors && (code < 200 || code >= 300)) {
    throw new Error('GitHub API ' + method.toUpperCase() + ' ' + url + ' failed (' + code + '): ' + text);
  }
  return {
    code: code,
    body: text ? JSON.parse(text) : {}
  };
}
