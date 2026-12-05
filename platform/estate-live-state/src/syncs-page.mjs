// Founder surface: every sync in the estate, on live.meridianlabs.cloud/syncs (idp#8165).
// Reads the heartbeat report (/api/heartbeats) and shows the entities of kind "sync". A sync nobody
// has observed is BLIND (grey), never green: the page states that, and says why each one is
// unobserved. Zero polling: one load, then a reload when the worker pushes on /ws. Every value from
// the API is written with textContent, never innerHTML.
export const SYNCS_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Syncs &#x2014; every data sync in the estate</title>
<style>
:root{--bg:#0b0c0e;--fg:#f2f4f7;--mute:#8891a0;--line:#232629;--card:#121316;--ok:#3ecf8e;--bad:#ff5c5c;--warn:#f5b73b;--blind:#6b7280;--stale:#a78bfa;--ac:#4c8dff}
@media (prefers-color-scheme:light){:root{--bg:#fbfaf8;--fg:#1d1c1a;--mute:#6b6862;--line:#e4e1db;--card:#fff;--ok:#1f7a4d;--bad:#b3261e;--warn:#9a6700;--blind:#6b7280;--stale:#6d4fc2;--ac:#175cd3}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 -apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:20px 16px}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--mute);margin:0 0 14px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-bottom:14px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px}.tile b{display:block;font-size:20px;font-variant-numeric:tabular-nums}.tile span{color:var(--mute);font-size:12px}
#banner{margin:0 0 12px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--mute)}
#banner.bad{color:var(--bad);border-color:var(--bad)}
.nav{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}
.btn{display:inline-flex;padding:7px 12px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--fg);text-decoration:none;font-size:13px}
.btn:hover{border-color:var(--ac)}
.grid{display:grid;gap:8px}
.card{background:var(--card);border:1px solid var(--line);border-left-width:4px;border-radius:8px;padding:10px 12px}
.card.OK,.card.PROVISIONAL,.card.ILLUMINATED{border-left-color:var(--ok)}.card.ANOMALY{border-left-color:var(--bad)}.card.STALE{border-left-color:var(--stale)}.card.BLIND{border-left-color:var(--blind)}
.row{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline}
.name{font-weight:600;font-family:ui-monospace,monospace}.flow{color:var(--fg);margin:4px 0}.meta{color:var(--mute);font-size:12px}
.chip{display:inline-block;padding:1px 8px;border-radius:999px;border:1px solid var(--line);font-size:12px;margin-left:6px}
.chip.ANOMALY{color:var(--bad);border-color:var(--bad)}.chip.BLIND{color:var(--blind)}.chip.STALE{color:var(--stale)}.chip.PROVISIONAL,.chip.ILLUMINATED{color:var(--ok);border-color:var(--ok)}
.home.laptop-client,.home.cluster-unverified{color:var(--warn)}
.why{margin-top:4px;color:var(--mute);font-size:12px}
</style></head><body><main>
<div class="nav"><a class="btn" href="/">Founder surface</a><a class="btn" href="/registry">Atlas</a><a class="btn" href="/aistudio">AI Studio</a></div>
<h1>Syncs</h1>
<p class="sub">Every place the estate moves data. Grey means nothing has reported yet: it is never shown as healthy.</p>
<div id="banner">Loading&hellip;</div>
<div class="tiles" id="tiles"></div>
<div class="grid" id="grid"></div>
</main>
<script>
const $ = (id) => document.getElementById(id);
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = String(text); return n; }
function age(ms) { if (ms == null) return 'never'; const s = Math.round(ms / 1000); if (s < 90) return s + 's ago'; const m = Math.round(s / 60); if (m < 90) return m + 'm ago'; const h = Math.round(m / 60); return h < 48 ? h + 'h ago' : Math.round(h / 24) + 'd ago'; }
const ORDER = { ANOMALY: 0, STALE: 1, BLIND: 2, PROVISIONAL: 3, ILLUMINATED: 4, PLANNED_SILENCE: 5 };
function tile(label, value) { const t = el('div', 'tile'); t.appendChild(el('b', '', value)); t.appendChild(el('span', '', label)); return t; }
function render(report) {
  const syncs = (report.entities || []).filter((e) => e.kind === 'sync');
  const count = (f) => syncs.filter(f).length;
  const tiles = $('tiles'); tiles.replaceChildren(
    tile('syncs', syncs.length),
    tile('observed healthy', count((e) => e.illumination === 'PROVISIONAL' || e.illumination === 'ILLUMINATED')),
    tile('failing or overdue', count((e) => e.illumination === 'ANOMALY')),
    tile('blind (nothing reporting)', count((e) => e.illumination === 'BLIND')),
    tile('on a device or unverified cluster', count((e) => e.sync && (e.sync.home_status === 'laptop-client' || e.sync.home_status === 'cluster-unverified'))));
  const grid = $('grid'); grid.replaceChildren();
  syncs.sort((a, b) => (ORDER[a.illumination] ?? 9) - (ORDER[b.illumination] ?? 9) || a.entity_id.localeCompare(b.entity_id));
  for (const e of syncs) {
    const s = e.sync || {};
    const card = el('div', 'card ' + e.illumination);
    const top = el('div', 'row');
    const name = el('span', 'name', e.entity_id.replace(/^sync:/, ''));
    name.appendChild(el('span', 'chip ' + e.illumination, e.verdict && e.illumination !== 'BLIND' ? e.illumination + ' / ' + e.verdict : e.illumination));
    top.appendChild(name);
    top.appendChild(el('span', 'meta', e.age_ms == null ? 'never observed' : 'observed ' + age(e.age_ms)));
    card.appendChild(top);
    card.appendChild(el('div', 'flow', (s.from || '?') + '  \\u2192  ' + (s.to || '?')));
    card.appendChild(el('div', 'meta', 'moves: ' + (s.data || '?') + ' \\u00b7 by: ' + (s.mechanism || '?') + ' \\u00b7 ' + (s.trigger || '?')));
    const home = el('div', 'meta'); home.appendChild(el('span', 'home ' + (s.home_status || ''), 'runs on: ' + (s.home_status || '?'))); card.appendChild(home);
    const m = e.metrics || {};
    if (e.illumination === 'BLIND') {
      card.appendChild(el('div', 'why', 'Not observed: ' + ((s.probe && s.probe.reason) || (s.probe && s.probe.kind === 'github_workflow' ? 'its probe could not read it yet (private repository, rate limit, or no finished run)' : 'no probe')) ));
    } else {
      const bits = [];
      if (m.conclusion) bits.push('last run ' + m.conclusion);
      if (m.consecutive_failures) bits.push(m.consecutive_failures + ' failed in a row');
      if (m.last_success_at) bits.push('last success ' + m.last_success_at);
      if ('last_delivery_at' in m) {
        bits.push(m.last_delivery_at ? 'last delivery ' + m.last_delivery_at + (m.last_delivery_sha ? ' (' + String(m.last_delivery_sha).slice(0, 9) + ')' : '') : 'no delivery on record');
        bits.push('door ' + (m.ingest === true ? 'armed' : 'not armed'));
      }
      if (bits.length) card.appendChild(el('div', 'why', bits.join(' \\u00b7 ')));
      if (m.run_url && /^https:\\/\\/github\\.com\\//.test(m.run_url)) { const a = el('a', 'why', 'open the run'); a.href = m.run_url; a.rel = 'noopener noreferrer'; a.target = '_blank'; card.appendChild(a); }
    }
    grid.appendChild(card);
  }
  const bad = count((e) => e.illumination === 'ANOMALY');
  const banner = $('banner'); banner.className = bad ? 'bad' : '';
  banner.textContent = syncs.length === 0 ? 'No sync is registered. That is a defect.' : bad + ' failing or overdue, ' + count((e) => e.illumination === 'BLIND') + ' blind, of ' + syncs.length + '. Updated ' + new Date().toISOString().slice(11, 19) + 'Z.';
}
async function load() {
  try {
    const res = await fetch('/api/heartbeats', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) { $('banner').className = 'bad'; $('banner').textContent = 'Sign in at / with Face ID to see live syncs (HTTP ' + res.status + ').'; return; }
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
load(); connect();
</script></body></html>`;
