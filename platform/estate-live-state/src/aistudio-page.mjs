// Founder surface: Google AI Studio -- what the estate can see of it, on live.meridianlabs.cloud/aistudio
// (idp#9260). Replaces a client-only "console" whose every verdict (ES256 enforced, 4/4 bundles
// recovered, Optimus 3/3, production live) was a string a button wrote into page state: no request,
// no source, bundle hashes that were sha256("") and sha256("foo"). This page computes every value
// from a live source at load time and reloads when the worker pushes on /ws (zero polling). A part
// of the programme with no source in the estate is BLIND and names the source that would light it;
// it is never shown as done. Every value from the API is written with textContent, never innerHTML.

// The parts of the AI Studio programme that have no source the estate can read today. Each is a
// statement of absence with the one source that would end it -- not a verdict, so nothing here can
// read as healthy. When a source exists, its section moves out of this list and reads that source.
export const UNSOURCED = [
  {
    part: "Identity and mandate",
    why: "No AI Studio identity exists in the estate: no signing key, no key id, no scoped permission record, and nothing enforces a mandate for it.",
    lights_when: "an AI Studio identity is admitted by the estate's admission machinery and its grants are a record this worker can read",
  },
  {
    part: "Candidate submission and failure feedback",
    why: "AI Studio submits nothing to the submit door, and no failure is routed back to it.",
    lights_when: "AI Studio pushes submit/** candidates under its own Agent: identity and the door's verdicts reach it",
  },
  {
    part: "Legion allocation",
    why: "No allocation policy in the estate names AI Studio.",
    lights_when: "a routing policy that names AI Studio is committed and served",
  },
  {
    part: "Mission #7838 (Meridian website)",
    why: "No live source on this worker reports #7838's candidate, staging or verification state.",
    lights_when: "the release's candidate, staging verdict and public verification are beats on /api/heartbeats",
  },
];

// A sync belongs to the AI Studio programme when its entity id names it.
export const AISTUDIO_SYNC = /^sync:(ge)?aistudio/;

export const AISTUDIO_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI Studio &#x2014; what the estate can see</title>
<style>
:root{--bg:#0b0c0e;--fg:#f2f4f7;--mute:#8891a0;--line:#232629;--card:#121316;--ok:#3ecf8e;--bad:#ff5c5c;--warn:#f5b73b;--blind:#6b7280;--stale:#a78bfa;--ac:#4c8dff}
@media (prefers-color-scheme:light){:root{--bg:#fbfaf8;--fg:#1d1c1a;--mute:#6b6862;--line:#e4e1db;--card:#fff;--ok:#1f7a4d;--bad:#b3261e;--warn:#9a6700;--blind:#6b7280;--stale:#6d28d9;--ac:#1f5fd6}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 -apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:20px 16px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:22px 0 8px}.sub{color:var(--mute);margin:0 0 14px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:14px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px}.tile b{display:block;font-size:20px;font-variant-numeric:tabular-nums}.tile span{color:var(--mute);font-size:12px}
#banner{margin:0 0 12px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--mute)}
#banner.bad{color:var(--bad);border-color:var(--bad)}
.nav{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}
.btn{display:inline-flex;padding:7px 12px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--fg);text-decoration:none;font-size:13px}
.btn:hover{border-color:var(--ac)}
.grid{display:grid;gap:8px}
.card{background:var(--card);border:1px solid var(--line);border-left-width:4px;border-radius:8px;padding:10px 12px}
.card.PROVISIONAL,.card.ILLUMINATED{border-left-color:var(--ok)}.card.ANOMALY{border-left-color:var(--bad)}.card.STALE{border-left-color:var(--stale)}.card.BLIND{border-left-color:var(--blind)}
.row{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline}
.name{font-weight:600;font-family:ui-monospace,monospace}.flow{margin:4px 0}.meta{color:var(--mute);font-size:12px}
.chip{display:inline-block;padding:1px 8px;border-radius:999px;border:1px solid var(--line);font-size:12px;margin-left:6px}
.chip.ANOMALY{color:var(--bad);border-color:var(--bad)}.chip.BLIND{color:var(--blind)}.chip.STALE{color:var(--stale)}.chip.PROVISIONAL,.chip.ILLUMINATED{color:var(--ok);border-color:var(--ok)}
.why{margin-top:4px;color:var(--mute);font-size:12px}
.card.UNCAPTURED,.card.STALE_ITEM,.card.CAPTURED{border-left-color:var(--bad)}.card.MERGED{border-left-color:var(--warn)}.card.LIVE{border-left-color:var(--ok)}
.chip.UNCAPTURED,.chip.STALE_ITEM,.chip.CAPTURED{color:var(--bad);border-color:var(--bad)}.chip.MERGED{color:var(--warn);border-color:var(--warn)}.chip.LIVE{color:var(--ok);border-color:var(--ok)}
</style></head><body><main>
<div class="nav"><a class="btn" href="/">Founder surface</a><a class="btn" href="/syncs">Syncs</a></div>
<h1>Google AI Studio</h1>
<p class="sub">What the estate can actually see of AI Studio, read live. Grey means no source reports it: it is never shown as done.</p>
<div id="banner">Loading&hellip;</div>
<div class="tiles" id="tiles"></div>
<h2>Custody: AI Studio work into the estate (live)</h2>
<div class="grid" id="custody"></div>
<h2>Every item of AI Studio work, one row each (live)</h2>
<div class="tiles" id="itemtiles"></div>
<div class="grid" id="items"></div>
<h2>Not yet visible to the estate</h2>
<div class="grid" id="unsourced"></div>
</main>
<script>
const UNSOURCED = __UNSOURCED__;
const AISTUDIO_SYNC = __AISTUDIO_SYNC__;
const $ = (id) => document.getElementById(id);
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = String(text); return n; }
function age(ms) { if (ms == null) return 'never'; const s = Math.round(ms / 1000); if (s < 90) return s + 's ago'; const m = Math.round(s / 60); if (m < 90) return m + 'm ago'; const h = Math.round(m / 60); return h < 48 ? h + 'h ago' : Math.round(h / 24) + 'd ago'; }
function tile(label, value) { const t = el('div', 'tile'); t.appendChild(el('b', '', value)); t.appendChild(el('span', '', label)); return t; }
const healthy = (e) => e.illumination === 'PROVISIONAL' || e.illumination === 'ILLUMINATED';
function lastDelivery(syncs) {
  const at = syncs.map((e) => (e.metrics || {}).last_delivery_at || (e.metrics || {}).last_success_at).filter(Boolean).sort();
  return at.length ? at[at.length - 1] : null;
}
function renderUnsourced() {
  const box = $('unsourced'); box.replaceChildren();
  for (const u of UNSOURCED) {
    const card = el('div', 'card BLIND');
    const top = el('div', 'row'); const name = el('span', 'name', u.part); name.appendChild(el('span', 'chip BLIND', 'BLIND')); top.appendChild(name); card.appendChild(top);
    card.appendChild(el('div', 'why', u.why));
    card.appendChild(el('div', 'meta', 'Lights up when ' + u.lights_when + '.'));
    box.appendChild(card);
  }
}
// Stages in the order the founder acts on them: what is not even captured first, running last.
const STAGE_ORDER = ['UNCAPTURED', 'STALE', 'CAPTURED', 'MERGED', 'LIVE'];
const STAGE_LABEL = { UNCAPTURED: 'not captured', STALE: 'edited since captured', CAPTURED: 'captured, not merged', MERGED: 'merged, not running', LIVE: 'live' };
function renderItems(report) {
  const items = (report.entities || []).filter((e) => /^item:aistudio:/.test(e.entity_id || ''));
  const stageOf = (e) => (e.metrics || {}).stage || e.verdict || 'UNCAPTURED';
  const n = (s) => items.filter((e) => stageOf(e) === s).length;
  $('itemtiles').replaceChildren(tile('items', items.length), ...STAGE_ORDER.map((s) => tile(STAGE_LABEL[s], n(s))));
  const box = $('items'); box.replaceChildren();
  if (!items.length) { const c = el('div', 'card BLIND'); c.appendChild(el('div', 'why', 'No item ledger has been posted yet: the drive-custody-operate workflow posts one per item every 15 minutes.')); box.appendChild(c); return 0; }
  const sorted = items.slice().sort((a, b) => STAGE_ORDER.indexOf(stageOf(a)) - STAGE_ORDER.indexOf(stageOf(b)) || String((a.metrics || {}).name).localeCompare(String((b.metrics || {}).name)));
  for (const e of sorted) {
    const m = e.metrics || {}; const st = stageOf(e); const cls = st === 'STALE' ? 'STALE_ITEM' : st;
    const card = el('div', 'card ' + cls);
    const top = el('div', 'row'); const name = el('span', 'name', m.name || e.entity_id);
    name.appendChild(el('span', 'chip ' + cls, STAGE_LABEL[st] || st)); top.appendChild(name);
    top.appendChild(el('span', 'meta', (m.item_kind || '') + (m.last_worked ? ' \u00b7 last worked ' + String(m.last_worked).slice(0, 16).replace('T', ' ') : '')));
    card.appendChild(top);
    if (m.about) card.appendChild(el('div', 'flow', m.about));
    const where = [];
    if (m.captured_where) where.push('captured: ' + m.captured_where + (m.captured_at ? ' (' + String(m.captured_at).slice(0, 10) + ')' : ''));
    if (m.merged_where) where.push('merged: ' + m.merged_where);
    if (where.length) card.appendChild(el('div', 'meta', where.join(' \u00b7 ')));
    if (m.next) card.appendChild(el('div', 'why', 'Next: ' + m.next));
    box.appendChild(card);
  }
  return n('UNCAPTURED') + n('STALE') + n('CAPTURED');
}
function render(report) {
  const notMerged = renderItems(report);
  const syncs = (report.entities || []).filter((e) => e.kind === 'sync' && AISTUDIO_SYNC.test(e.entity_id || ''));
  const count = (f) => syncs.filter(f).length;
  const last = lastDelivery(syncs);
  $('tiles').replaceChildren(
    tile('AI Studio syncs', syncs.length),
    tile('observed healthy', count(healthy)),
    tile('failing or overdue', count((e) => e.illumination === 'ANOMALY')),
    tile('blind (nothing reporting)', count((e) => e.illumination === 'BLIND')),
    tile('last delivery', last || 'none on record'),
    tile('programme parts with no source', UNSOURCED.length));
  const grid = $('custody'); grid.replaceChildren();
  for (const e of syncs) {
    const s = e.sync || {}; const m = e.metrics || {};
    const card = el('div', 'card ' + e.illumination);
    const top = el('div', 'row'); const name = el('span', 'name', e.entity_id.replace(/^sync:/, ''));
    name.appendChild(el('span', 'chip ' + e.illumination, e.verdict && e.illumination !== 'BLIND' ? e.illumination + ' / ' + e.verdict : e.illumination));
    top.appendChild(name); top.appendChild(el('span', 'meta', e.age_ms == null ? 'never observed' : 'observed ' + age(e.age_ms))); card.appendChild(top);
    card.appendChild(el('div', 'flow', (s.from || '?') + '  \\u2192  ' + (s.to || '?')));
    card.appendChild(el('div', 'meta', 'moves: ' + (s.data || '?') + ' \\u00b7 by: ' + (s.mechanism || '?') + ' \\u00b7 ' + (s.trigger || '?')));
    if (e.illumination === 'BLIND') {
      card.appendChild(el('div', 'why', 'Not observed: ' + ((s.probe && s.probe.reason) || 'nothing has reported it yet')));
    } else {
      const bits = [];
      if (m.conclusion) bits.push('last run ' + m.conclusion);
      if (m.consecutive_failures) bits.push(m.consecutive_failures + ' failed in a row');
      if (m.last_success_at) bits.push('last success ' + m.last_success_at);
      if ('last_delivery_at' in m) bits.push(m.last_delivery_at ? 'last delivery ' + m.last_delivery_at : 'no delivery on record');
      if (bits.length) card.appendChild(el('div', 'why', bits.join(' \\u00b7 ')));
      if (m.run_url && /^https:\\/\\/github\\.com\\//.test(m.run_url)) { const a = el('a', 'why', 'open the run'); a.href = m.run_url; a.rel = 'noopener noreferrer'; a.target = '_blank'; card.appendChild(a); }
    }
    grid.appendChild(card);
  }
  const bad = count((e) => e.illumination === 'ANOMALY');
  const banner = $('banner'); banner.className = (bad || syncs.length === 0) ? 'bad' : '';
  if (notMerged) banner.className = 'bad';
  banner.textContent = (notMerged ? notMerged + ' item(s) of AI Studio work are not on main. ' : '') + (syncs.length === 0
    ? 'No AI Studio sync is registered. That is a defect: AI Studio work has no way into the estate.'
    : count(healthy) + ' of ' + syncs.length + ' AI Studio syncs observed healthy, ' + bad + ' failing, ' + count((e) => e.illumination === 'BLIND') + ' blind. ' + UNSOURCED.length + ' parts of the programme have no source yet. Updated ' + new Date().toLocaleTimeString() + '.');
}
async function load() {
  try {
    const res = await fetch('/api/heartbeats', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) { $('banner').className = 'bad'; $('banner').textContent = 'Sign in at / with Face ID to see AI Studio live (HTTP ' + res.status + ').'; return; }
    render(await res.json());
  } catch (e) { $('banner').className = 'bad'; $('banner').textContent = 'The live-state worker could not be reached: ' + e.message; }
}
let timer = null, opened = false;
function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  try {
    const ws = new WebSocket(proto + '//' + location.host + '/ws');
    ws.onopen = () => { opened = true; };
    ws.onmessage = () => { if (!timer) timer = setTimeout(() => { timer = null; load(); }, 1500); };
    ws.onclose = () => { if (opened) setTimeout(connect, 4000); };
  } catch (_) {}
}
renderUnsourced(); load(); connect();
</script></body></html>`
  .replace("__UNSOURCED__", JSON.stringify(UNSOURCED).replace(/</g, "\\u003c"))
  .replace("__AISTUDIO_SYNC__", AISTUDIO_SYNC.toString());
