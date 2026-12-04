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
const SCHEMA_VERSION = 'v2';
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
 * Scheduled 5-minute handler. Idempotent, lock-protected, cursor advances every run.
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

    const cursorIso = props.getProperty('LAST_SYNC_ISO') || INITIAL_CUTOFF_ISO;
    const cursorMs = new Date(cursorIso).getTime();
    let windowHours = Number(props.getProperty('WINDOW_HOURS') || '24');
    windowHours = Math.max(MIN_WINDOW_HOURS, Math.min(MAX_WINDOW_HOURS, windowHours));
    const nowMs = Date.now();
    const windowEndMs = Math.min(cursorMs + windowHours * 3600 * 1000, nowMs + 60 * 1000);
    const windowEndIso = new Date(windowEndMs).toISOString();
    const atHead = windowEndMs >= nowMs;

    const driveToken = ScriptApp.getOAuthToken();
    const candidates = [];
    let scanned = 0;
    let timedOut = false;
    try {
      const folderIndex = fetchFolderIndex_(driveToken);
      const listed = listWindowFiles_(driveToken, cursorIso, windowEndIso, startedMs);
      scanned = listed.files.length;
      timedOut = listed.timedOut;
      if (!timedOut) {
        for (let i = 0; i < listed.files.length; i++) {
          const f = listed.files[i];
          const route = classifyDriveFile_(f, folderIndex);
          if (!route.include) continue;
          const updatedMs = Date.parse(f.modifiedTime);
          const prevSyncedMs = Number(props.getProperty('FILE_TS_' + f.id) || '0');
          if (updatedMs <= prevSyncedMs) continue;
          candidates.push({ file: f, updatedIso: f.modifiedTime, updatedMs: updatedMs, destPath: route.destPath });
        }
      }
    } catch (e) {
      // Visible from GitHub without opening this editor: the state file carries the failure.
      Logger.log('Drive scan failed: ' + String(e && e.message || e).slice(0, 300));
      writeStateOnly_(token, repo, branch, { cursor: cursorIso, window_hours: windowHours, scanned: 0, committed: 0, exhausted: false, note: 'drive_error', error: String(e && e.message || e).slice(0, 300) });
      return;
    }

    if (timedOut) {
      // The window was too big to enumerate in one run: halve it and try again; the cursor stays put.
      props.setProperty('WINDOW_HOURS', String(Math.max(MIN_WINDOW_HOURS, Math.floor(windowHours / 2))));
      Logger.log('Window of ' + windowHours + 'h not enumerable in budget (' + scanned + ' scanned); halving.');
      writeStateOnly_(token, repo, branch, { cursor: cursorIso, window_hours: windowHours, scanned: scanned, committed: 0, exhausted: false, note: 'window_halved' });
      return;
    }

    candidates.sort(function(a, b) { return a.updatedMs - b.updatedMs; });

    const prepared = [];
    let payloadBytes = 0;
    let taken = 0;
    let lastTakenIso = null;
    for (let i = 0; i < candidates.length && taken < MAX_FILES_PER_RUN; i++) {
      if (Date.now() - startedMs > SCAN_BUDGET_MS + 60 * 1000) break;
      const item = candidates[i];
      const payload = extractFilePayload_(item.file, item.destPath, driveToken);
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

    const drained = taken >= candidates.length;
    const state = {
      cursor_before: cursorIso, window_hours: windowHours, window_end: windowEndIso,
      scanned_in_window: scanned, candidates_in_window: candidates.length, committed: prepared.length,
      window_drained: drained, at_head: atHead, run_at: new Date().toISOString(), schema: SCHEMA_VERSION
    };
    const entries = prepared.slice();
    let nextCursor = cursorIso;
    if (drained) {
      nextCursor = windowEndIso;
      if (atHead) nextCursor = new Date(Math.max(cursorMs, nowMs - 5 * 60 * 1000)).toISOString();
    } else if (lastTakenIso) {
      nextCursor = new Date(new Date(lastTakenIso).getTime() - 1000).toISOString();
    }
    state.cursor_after = nextCursor;
    state.backlog_remaining_in_window = Math.max(0, candidates.length - taken);
    entries.push({ fileId: '_state', updatedMs: 0, updatedIso: state.run_at, path: 'drive-custody/_sync-state.json', base64Content: Utilities.base64Encode(JSON.stringify(state, null, 2), Utilities.Charset.UTF_8) });

    const commitSha = commitBatchToGitHub_(token, repo, branch, entries);
    for (let j = 0; j < prepared.length; j++) {
      props.setProperty('FILE_TS_' + prepared[j].fileId, String(prepared[j].updatedMs));
    }
    props.setProperty('LAST_SYNC_ISO', nextCursor);
    if (drained && scanned > 0 && windowHours < MAX_WINDOW_HOURS) props.setProperty('WINDOW_HOURS', String(Math.min(MAX_WINDOW_HOURS, windowHours * 2)));
    Logger.log('Synced ' + prepared.length + ' file(s) + state in ' + commitSha + '; cursor ' + cursorIso + ' -> ' + nextCursor + '; drained=' + drained + '; remaining=' + state.backlog_remaining_in_window);
  } finally {
    lock.releaseLock();
  }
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
  if (props.getProperty('SCHEMA') === SCHEMA_VERSION) return;
  const all = props.getKeys();
  for (let i = 0; i < all.length; i++) {
    if (all[i].indexOf('FILE_TS_') === 0) props.deleteProperty(all[i]);
  }
  props.setProperty('LAST_SYNC_ISO', INITIAL_CUTOFF_ISO);
  props.setProperty('WINDOW_HOURS', '24');
  props.setProperty('SCHEMA', SCHEMA_VERSION);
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

/** Files modified inside [fromIso, toIso), oldest first, 1000 per call; stops at the scan budget. */
function listWindowFiles_(driveToken, fromIso, toIso, startedMs) {
  const files = [];
  let pageToken = '';
  const q = "modifiedTime >= '" + fromIso + "' and modifiedTime < '" + toIso + "' and trashed = false and 'me' in owners" +
    " and mimeType != 'application/vnd.google-apps.folder'";
  do {
    let url = 'https://www.googleapis.com/drive/v3/files?pageSize=1000&orderBy=' + encodeURIComponent('modifiedTime asc') +
      '&q=' + encodeURIComponent(q) +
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

  if (mime.indexOf('application/vnd.google-apps.') === 0) {
    // Skip Sheets/Slides/Forms unless needed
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
