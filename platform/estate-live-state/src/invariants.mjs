// The estate's invariant console, served from the edge so no device has to be on for it to answer
// (founder, 2026-11-30: "nothing here to be macbook dependent"). The page carries no data and no
// secret: it asks the person for the read token once, keeps it in this browser's localStorage and
// sends it as a Bearer header, never in the URL. The data is the live-state fold, so a producer
// that goes silent becomes BLIND by the fold's own rule (loss of signal), not by this file's.

export const KIND = "invariant";

const RANK = { WARNING: 0, BLIND: 1, CAUTION: 2, ADVISORY: 3, GO: 4 };

/** The invariant subjects of a live-state snapshot, worst first, every one with the time it was read. */
export function invariantRows(snapshot, now) {
  const rows = [];
  for (const [key, s] of Object.entries(snapshot.subjects ?? {})) {
    if (!key.startsWith(`${KIND}:`)) continue;
    const v = s.value && typeof s.value === "object" ? s.value : {};
    const blind = s.status === "BLIND";
    rows.push({
      id: key.slice(KIND.length + 1),
      status: blind ? "BLIND" : String(v.status ?? "BLIND"),
      title: v.title ?? key,
      console: v.console ?? "",
      value: blind ? null : (v.value ?? null),
      detail: blind ? s.reason : (v.detail ?? ""),
      source: s.source ?? null,
      read_at_ms: typeof v.checked_at === "number" ? Math.round(v.checked_at * 1000) : (s.ts ?? s.last_seen_ts ?? null),
      changed_at_ms: typeof v.changed_at === "number" ? Math.round(v.changed_at * 1000) : null,
      reported_at_ms: s.ts ?? s.last_seen_ts ?? null,
      interval_s: s.interval_s,
      seq: s.seq,
    });
  }
  rows.sort((a, b) => (RANK[a.status] ?? 1) - (RANK[b.status] ?? 1) || a.id.localeCompare(b.id));
  const worst = rows.length === 0 ? "BLIND" : rows.reduce((w, r) => ((RANK[r.status] ?? 1) < (RANK[w] ?? 1) ? r.status : w), "GO");
  const verdict = rows.length > 0 && (worst === "GO" || worst === "ADVISORY") ? "GO" : "NO-GO";
  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return { as_of_ms: now, seq: snapshot.seq ?? 0, hash: snapshot.hash ?? null, verdict, worst, counts, rows };
}

export const PAGE = `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>Estate invariants</title>
<style>
:root{--bg:#0b0c0e;--s1:#121316;--s2:#17191d;--bd:#262a30;--tx:#f2f4f7;--tx2:#9aa3ad;--go:#3ecf8e;--adv:#6aa9ff;--cau:#f5c542;--blind:#b58cff;--warn:#ff5d5d}
@media (prefers-color-scheme:light){:root{--bg:#f6f7f9;--s1:#fff;--s2:#f0f2f5;--bd:#d9dde3;--tx:#14171a;--tx2:#586069;--go:#13875a;--adv:#1f6feb;--cau:#a66f00;--blind:#7a45d6;--warn:#c62828}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:14px/1.45 -apple-system,system-ui,sans-serif}
header{padding:12px 16px;border-bottom:1px solid var(--bd)}
#verdict{display:inline-block;font-weight:700;font-size:20px;padding:6px 14px;border-radius:6px;border:2px solid var(--bd)}
.GO{color:var(--go)}.ADVISORY{color:var(--adv)}.CAUTION{color:var(--cau)}.BLIND{color:var(--blind)}.WARNING,.NO-GO{color:var(--warn)}
#when{margin-top:6px;color:var(--tx2);font-size:12px}
main{padding:12px 16px;max-width:900px;margin:0 auto}
.card{border:1px solid var(--bd);border-left:4px solid var(--bd);border-radius:6px;padding:8px 10px;margin-bottom:8px;background:var(--s2)}
.card.WARNING{border-left-color:var(--warn)}.card.CAUTION{border-left-color:var(--cau)}.card.GO{border-left-color:var(--go)}.card.BLIND{border-left-color:var(--blind)}
.val{font:18px ui-monospace,Menlo,monospace;margin:2px 0;overflow-wrap:anywhere}.det{color:var(--tx2);font-size:13px;overflow-wrap:anywhere}
.tm{color:var(--tx2);font:11px ui-monospace,Menlo,monospace;margin-top:4px}
#gate{padding:16px}input,button{font:inherit;padding:8px;border-radius:6px;border:1px solid var(--bd);background:var(--s1);color:var(--tx)}
</style></head><body>
<header><span id=verdict class=BLIND>CONNECTING</span><div id=when></div></header>
<div id=gate style="display:none">Read token (kept only in this browser, never in the address):<br><br>
<input id=tok type=password autocomplete=off style="width:70%"> <button id=save>Save</button></div>
<main id=rows></main>
<script>
var pad=function(n){return String(n).padStart(2,'0')};
function ts(ms){if(ms===null||ms===undefined)return 'never';var d=new Date(ms);return d.getUTCFullYear()+'-'+pad(d.getUTCMonth()+1)+'-'+pad(d.getUTCDate())+' '+pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())+':'+pad(d.getUTCSeconds())+'Z'}
function ago(ms){if(ms===null||ms===undefined)return '';var a=Math.max(0,Math.round((Date.now()-ms)/1000));return a<90?a+'s ago':a<5400?Math.round(a/60)+'m ago':Math.round(a/3600)+'h ago'}
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!==undefined)e.textContent=x;return e}
var T='';try{T=localStorage.getItem('live_read_token')||''}catch(e){}
document.getElementById('save').onclick=function(){T=document.getElementById('tok').value.trim();try{localStorage.setItem('live_read_token',T)}catch(e){}poll()};
var last=0,ok=false;
function draw(d){
  var v=document.getElementById('verdict');var stale=Date.now()-last>20000;
  v.className=stale?'BLIND':d.verdict;v.textContent=stale?'LOSS OF SIGNAL':d.verdict;
  var c=Object.keys(d.counts).map(function(k){return k+' '+d.counts[k]}).join(' · ');
  document.getElementById('when').textContent='as of '+ts(d.as_of_ms)+' ('+ago(d.as_of_ms)+') · fetched '+ts(last)+' · log #'+d.seq+' · hash '+String(d.hash).slice(0,12)+' · '+c;
  var box=document.getElementById('rows');box.textContent='';
  d.rows.forEach(function(r){var k=el('div','card '+r.status);var t=el('div','');t.append(el('b',r.status,r.status),el('span','',' '+r.console+' · '+r.title));
    k.append(t,el('div','val',r.value===null?'no signal':String(r.value)),el('div','det',r.detail),
      el('div','tm','read '+ts(r.read_at_ms)+' ('+ago(r.read_at_ms)+') · status since '+ts(r.changed_at_ms)+' · reported '+ts(r.reported_at_ms)+' · via '+(r.source||'-')+' · interval '+r.interval_s+'s'));box.append(k)});
}
function poll(){
  if(!T){document.getElementById('gate').style.display='block';return}
  fetch('/invariants/data',{headers:{Authorization:'Bearer '+T},cache:'no-store'}).then(function(r){
    if(r.status===401){T='';try{localStorage.removeItem('live_read_token')}catch(e){}document.getElementById('gate').style.display='block';return null}
    document.getElementById('gate').style.display='none';return r.json()}).then(function(d){if(d&&d.rows){last=Date.now();draw(d)}}).catch(function(){});
}
poll();setInterval(poll,5000);
</script></body></html>`;
