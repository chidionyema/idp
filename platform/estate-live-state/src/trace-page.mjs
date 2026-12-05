// Track and trace: every piece of work from the founder's words to proven yield, live (#8415).
// Served at GET /trace on https://live.meridianlabs.cloud. Data: GET /api/trace (the fold) and
// GET /api/trace/entity?id= (one lineage). Realtime: the live-state WebSocket pushes {type:"trace"}
// the moment a batch commits; the page refetches then, never on a timer. Pure 7-bit ASCII.

export const TRACE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#070a12">
<title>Meridian - Track and trace</title>
<style>
:root{--bg:#070a12;--card:#0e1421;--card2:#121a2b;--bd:#1d2840;--tx:#eaf0fb;--mut:#8796b3;--ac:#5eead4;--ac2:#818cf8;--good:#34d399;--warn:#fbbf24;--bad:#f87171;--blind:#64748b}
*{box-sizing:border-box;margin:0}
html,body{background:var(--bg);color:var(--tx);font:14px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
body{padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
header{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:10px;padding:12px 16px;background:rgba(7,10,18,.88);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-bottom:1px solid var(--bd)}
.brand{font-weight:700;letter-spacing:.01em;font-size:16px;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.live{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--mut);white-space:nowrap}
.dot{width:8px;height:8px;border-radius:50%;background:var(--blind)}
.dot.on{background:var(--ac);box-shadow:0 0 0 0 rgba(94,234,212,.7);animation:pulse 2s infinite}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(94,234,212,.6)}70%{box-shadow:0 0 0 9px rgba(94,234,212,0)}100%{box-shadow:0 0 0 0 rgba(94,234,212,0)}}
main{max-width:1180px;margin:0 auto;padding:14px 14px 40px;display:grid;gap:14px}
.tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
@media(min-width:760px){.tiles{grid-template-columns:repeat(4,minmax(0,1fr))}}
.tile{background:linear-gradient(160deg,var(--card2),var(--card));border:1px solid var(--bd);border-radius:14px;padding:12px 14px;min-width:0}
.k{color:var(--mut);font-size:11px;text-transform:uppercase;letter-spacing:.07em}
.v{font-size:26px;font-weight:750;margin-top:2px;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.s{color:var(--mut);font-size:12px;margin-top:2px;overflow-wrap:anywhere}
.v.good{color:var(--good)}.v.warn{color:var(--warn)}.v.bad{color:var(--bad)}.v.blind{color:var(--blind)}
.card{background:var(--card);border:1px solid var(--bd);border-radius:14px;padding:14px;min-width:0}
.card h2{font-size:13px;font-weight:650;letter-spacing:.02em;margin-bottom:10px;display:flex;justify-content:space-between;gap:8px;align-items:baseline}
.card h2 span{color:var(--mut);font-weight:500;font-size:12px}
.loop{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
@media(min-width:760px){.loop{grid-template-columns:repeat(6,minmax(0,1fr))}}
.step{background:var(--card2);border:1px solid var(--bd);border-radius:10px;padding:8px;text-align:center;min-width:0}
.step b{display:block;font-size:20px;font-variant-numeric:tabular-nums}
.step i{font-style:normal;font-size:11px;color:var(--mut)}
.refusal{font-size:12px;color:var(--warn);margin-top:8px;overflow-wrap:anywhere}
.row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;padding:10px 2px;border-top:1px solid var(--bd);cursor:pointer}
.row:first-of-type{border-top:0}
.name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.name small{font-weight:450;color:var(--mut);margin-left:6px;font-size:12px}
.meta{color:var(--mut);font-size:12px;text-align:right;white-space:nowrap}
.ladder{grid-column:1/-1;display:grid;grid-template-columns:repeat(10,minmax(0,1fr));gap:3px}
.seg{height:6px;border-radius:3px;background:#1a2338}
.seg.done{background:linear-gradient(90deg,var(--ac2),var(--ac))}
.seg.skip{background:repeating-linear-gradient(90deg,#24304a 0 3px,transparent 3px 6px)}
.seg.now{background:var(--ac);box-shadow:0 0 10px rgba(94,234,212,.7)}
.seg.late{background:var(--bad);box-shadow:0 0 10px rgba(248,113,113,.6)}
.eta{grid-column:1/-1;font-size:12px;color:var(--mut);display:flex;justify-content:space-between;gap:8px}
.eta b{color:var(--tx);font-weight:600}
.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:650}
.pill.bad{background:rgba(248,113,113,.15);color:var(--bad)}.pill.good{background:rgba(52,211,153,.14);color:var(--good)}.pill.blind{background:rgba(100,116,139,.18);color:#94a3b8}
table{width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}
th,td{padding:6px 4px;border-top:1px solid var(--bd);text-align:right;white-space:nowrap}
th:first-child,td:first-child{text-align:left;white-space:normal;overflow-wrap:anywhere}
th{color:var(--mut);font-weight:550;font-size:11px;border-top:0}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
.scrub{display:flex;align-items:center;gap:10px}
.scrub input{flex:1;min-width:0;accent-color:var(--ac)}
.scrub button{background:var(--card2);color:var(--tx);border:1px solid var(--bd);border-radius:8px;padding:6px 10px;font-size:12px}
#sheet{position:fixed;inset:auto 0 0 0;max-height:82vh;overflow:auto;background:#0b1120;border-top:1px solid var(--bd);border-radius:18px 18px 0 0;padding:16px 16px calc(16px + env(safe-area-inset-bottom));transform:translateY(105%);transition:transform .28s ease;z-index:9;max-width:820px;margin:0 auto}
#sheet.open{transform:none}
.wf{display:grid;gap:6px;margin-top:10px}
.wfr{display:grid;grid-template-columns:64px minmax(0,1fr);gap:8px;font-size:12px}
.wfr .tm{color:var(--mut);font-variant-numeric:tabular-nums}
.wfr .bar{border-left:2px solid var(--ac2);padding-left:8px;overflow-wrap:anywhere}
.wfr .bar.stage{border-color:var(--ac)}
.muted{color:var(--mut)}
.err{color:var(--bad);font-size:12px;overflow-wrap:anywhere}
</style>
</head>
<body>
<header>
  <div class="brand">Track and trace</div>
  <span class="live"><span class="dot" id="dot"></span><span id="mode">connecting</span></span>
</header>
<main>
  <section class="tiles">
    <div class="tile"><div class="k">Delivered</div><div class="v" id="t-del">-</div><div class="s" id="t-del-s"></div></div>
    <div class="tile"><div class="k">In flight</div><div class="v" id="t-fly">-</div><div class="s" id="t-fly-s"></div></div>
    <div class="tile"><div class="k">Overrunning</div><div class="v" id="t-exc">-</div><div class="s">past their stage p90</div></div>
    <div class="tile"><div class="k">Unevaluated</div><div class="v" id="t-inv">-</div><div class="s" id="t-inv-s"></div></div>
    <div class="tile"><div class="k">Deploys traced to work</div><div class="v" id="t-obl">-</div><div class="s" id="t-obl-s"></div></div>
    <div class="tile"><div class="k">Deploys traced to your words</div><div class="v" id="t-ins">-</div><div class="s">the seam the git door closes</div></div>
    <div class="tile"><div class="k">ETA calibration</div><div class="v" id="t-cal">-</div><div class="s" id="t-cal-s"></div></div>
    <div class="tile"><div class="k">Events in the spine</div><div class="v" id="t-ev">-</div><div class="s" id="t-ev-s"></div></div>
  </section>

  <section class="card">
    <h2>Generaliser loop<span id="g-class"></span></h2>
    <div class="loop">
      <div class="step"><b id="g-disc">-</b><i>discovered</i></div>
      <div class="step"><b id="g-der">-</b><i>obligations</i></div>
      <div class="step"><b id="g-rt">-</b><i>DoF + Solomon</i></div>
      <div class="step"><b id="g-ex">-</b><i>fleet woken</i></div>
      <div class="step"><b id="g-ver">-</b><i>yield verified</i></div>
      <div class="step"><b id="g-ms">-</b><i>tick ms</i></div>
    </div>
    <div id="g-ref"></div>
  </section>

  <section class="card">
    <h2>Work in flight<span id="w-n"></span></h2>
    <div id="work"></div>
  </section>

  <section class="card">
    <h2>Propagation delay<span>p50 / p95 / p99 / max</span></h2>
    <div class="scroll"><table id="lat"><thead><tr><th>source, hop</th><th>n</th><th>p50</th><th>p95</th><th>p99</th><th>max</th></tr></thead><tbody></tbody></table></div>
  </section>

  <section class="card">
    <h2>Stages<span>solid observed, dashed not observed yet</span></h2>
    <div class="s">captured, compiled, specified, admitted, claimed, gated, sealed, merged, deployed, yielded</div>
  </section>

  <section class="card">
    <h2>Rewind<span id="asof">now</span></h2>
    <div class="scrub"><input type="range" id="scrub" min="0" max="720" value="720" aria-label="hours back"><button id="now">Now</button></div>
  </section>
</main>
<div id="sheet" role="dialog" aria-modal="true"><div style="display:flex;justify-content:space-between;align-items:center"><b id="sh-t"></b><button id="sh-x" style="background:none;border:0;color:var(--mut);font-size:22px">x</button></div><div id="sh-b"></div></div>
<script>
(function(){
var STAGES=["captured","compiled","specified","admitted","claimed","gated","sealed","merged","deployed","yielded"];
var $=function(id){return document.getElementById(id)};
var asOf=null,timer=null,ws=null,last=null;
function dur(ms){if(ms===null||ms===undefined||!isFinite(ms))return "-";var s=Math.round(ms/1000);if(s<90)return s+"s";var m=Math.round(s/60);if(m<90)return m+"m";var h=m/60;if(h<48)return h.toFixed(1)+"h";return (h/24).toFixed(1)+"d"}
function lat(ms){if(ms===null||ms===undefined||!isFinite(ms))return "-";if(ms<1000)return ms+"ms";return dur(ms)}
function pct(x){return x===null||x===undefined?"-":Math.round(x*100)+"%"}
function esc(s){return String(s===undefined||s===null?"":s).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]})}
function setV(id,text,cls){var el=$(id);el.textContent=text;el.className="v"+(cls?" "+cls:"")}
function label(ent){var m=/^pr:(\\d+)/.exec(ent);if(m)return "#"+m[1];if(ent.indexOf("obl:")===0)return "Obligation "+ent.slice(4,16);if(ent.indexOf("inst:")===0)return "Instruction "+ent.slice(5,17);return ent}
function render(v){
  last=v;
  setV("t-del",String(v.delivered),"good");$("t-del-s").textContent=(v.closed_short||0)+" closed short";
  setV("t-fly",String(v.in_flight));$("t-fly-s").textContent=v.roots+" parcels tracked";
  setV("t-exc",String(v.exceptions.length),v.exceptions.length?"bad":"good");
  var inv=v.invariant;setV("t-inv",String(inv.count),inv.count?"warn":"good");$("t-inv-s").textContent=inv.count?"oldest "+dur(inv.oldest_age_ms):"every consequential event evaluated";
  var c=v.completeness;if(c.status==="DIRECT"){setV("t-obl",pct(c.to_obligation),c.to_obligation>=.99?"good":"warn");$("t-obl-s").textContent=c.deployed+" deploys, "+c.orphans.length+" orphans shown";setV("t-ins",pct(c.to_instruction),c.to_instruction>=.99?"good":"warn")}else{setV("t-obl","BLIND","blind");$("t-obl-s").textContent=c.reason;setV("t-ins","BLIND","blind")}
  var k=v.calibration;if(k.status==="DIRECT"){setV("t-cal",pct(k.inside_p90),Math.abs(k.inside_p90-.9)<=.07?"good":"warn");$("t-cal-s").textContent="inside p90 (target 90%), p50 "+pct(k.inside_p50)+", n "+k.n}else{setV("t-cal","BLIND","blind");$("t-cal-s").textContent=k.reason}
  setV("t-ev",String(v.events));$("t-ev-s").textContent=v.entities+" entities, head "+v.head;
  var g=v.generaliser,l=g&&g.loop;
  if(l){$("g-class").textContent=l.class;$("g-disc").textContent=l.discovered;$("g-der").textContent=l.derived;$("g-rt").textContent=l.routed;$("g-ex").textContent=l.dispatched===null?"-":(l.dispatched==="accepted"?"yes":"no");$("g-ver").textContent=l.verified;$("g-ms").textContent=g.took_ms}
  var refs=[];if(l)l.refusals.slice(0,4).forEach(function(r){refs.push("#"+r.pr+" "+r.by+": "+r.reason)});if(g&&g.errors)g.errors.slice(0,3).forEach(function(e){refs.push(e)});
  if(l&&l.dispatched&&l.dispatched!=="accepted")refs.unshift("fleet wake refused: "+l.dispatched);
  $("g-ref").innerHTML=refs.map(function(r){return '<div class="refusal">'+esc(r)+"</div>"}).join("")||(g?'<div class="s">last tick '+esc(new Date(g.at_ms).toISOString().slice(11,19))+' UTC</div>':'<div class="s">no tick recorded yet</div>');
  var late={};v.exceptions.forEach(function(e){late[e.entity]=e});
  var rows=v.work.filter(function(w){return !w.done}).concat(v.work.filter(function(w){return w.done}).slice(0,8));
  $("w-n").textContent=v.in_flight+" open";
  $("work").innerHTML=rows.map(function(w){
    var segs="";for(var i=0;i<10;i++){var seen=w.times&&w.times[STAGES[i]]!==undefined;var cl=i===w.stage_index?(late[w.entity]?"late":(w.done?"done":"now")):(i<w.stage_index?(seen?"done":"skip"):"");segs+='<div class="seg '+cl+'" title="'+STAGES[i]+(seen||i===w.stage_index?"":" (not observed)")+'"></div>'}
    var eta=w.done?(w.closed?'<span class="pill blind">'+esc(w.closed)+"</span>":'<span class="pill good">'+esc(w.stage)+"</span>"):(w.eta&&w.eta.status==="ESTIMATED"?"ETA <b>"+dur(w.eta.p50_ms)+"</b> to <b>"+dur(w.eta.p90_ms)+"</b>":'<span class="pill blind">ETA BLIND</span>');
    return '<div class="row" data-e="'+esc(w.entity)+'"><div class="name">'+esc(label(w.entity))+(w.title?"<small>"+esc(w.title)+"</small>":"")+'</div><div class="meta">'+esc(w.stage||"-")+" "+dur(w.elapsed_ms)+'</div><div class="ladder">'+segs+'</div><div class="eta"><span>'+(late[w.entity]?'<span class="pill bad">over p90 '+dur(late[w.entity].p90_ms)+"</span>":"")+"</span><span>"+eta+"</span></div></div>"}).join("")||'<div class="s">nothing tracked yet</div>';
  var tb=[];Object.keys(v.latency).sort().forEach(function(src){var hops=v.latency[src];Object.keys(hops).forEach(function(h){var x=hops[h];if(!x.n)return;tb.push("<tr><td>"+esc(src)+" "+esc(h)+"</td><td>"+x.n+"</td><td>"+lat(x.p50)+"</td><td>"+lat(x.p95)+"</td><td>"+lat(x.p99)+"</td><td>"+lat(x.max)+"</td></tr>")})});
  $("lat").tBodies[0].innerHTML=tb.join("")||'<tr><td colspan="6" class="muted">BLIND: no event carries both ends yet</td></tr>';
  window.__TRACE_LAYOUT__={overflowX:document.documentElement.scrollWidth-window.innerWidth,rows:rows.length,at:Date.now()};
}
function load(){
  var q=asOf?("?as_of_tx="+asOf):"";
  fetch("/api/trace"+q,{credentials:"same-origin"}).then(function(r){if(r.status===401){location.href="/login?next=/trace";return null}return r.json()}).then(function(v){if(v&&v.schema)render(v)}).catch(function(e){$("mode").textContent="read failed"});
}
function soon(){if(!timer)timer=setTimeout(function(){timer=null;load()},400)}
function connect(){
  try{ws=new WebSocket((location.protocol==="https:"?"wss://":"ws://")+location.host+"/ws")}catch(e){return}
  ws.onopen=function(){$("dot").className="dot on";$("mode").textContent="live"};
  ws.onclose=function(){$("dot").className="dot";$("mode").textContent="reconnecting";setTimeout(connect,2000)};
  ws.onmessage=function(ev){try{var m=JSON.parse(ev.data);if(m&&m.type==="trace"&&!asOf)soon()}catch(e){}};
}
$("work").addEventListener("click",function(e){var r=e.target.closest(".row");if(!r)return;openSheet(r.getAttribute("data-e"))});
function openSheet(ent){
  $("sh-t").textContent=label(ent);$("sh-b").innerHTML='<div class="s">reading lineage</div>';$("sheet").className="open";
  fetch("/api/trace/entity?id="+encodeURIComponent(ent),{credentials:"same-origin"}).then(function(r){return r.json()}).then(function(l){
    if(!l||!l.steps){$("sh-b").innerHTML='<div class="err">'+esc(l&&l.error)+"</div>";return}
    var t0=l.steps.length?l.steps[0].t.occurred:0;
    $("sh-b").innerHTML='<div class="s">depends on '+(l.backward.length-1)+", "+(l.forward.length-1)+' depend on it</div><div class="wf">'+l.steps.map(function(s){return '<div class="wfr"><div class="tm">+'+dur(s.t.occurred-t0)+'</div><div class="bar'+(s.stage?" stage":"")+'"><b>'+esc(s.stage||s.kind)+"</b> "+esc(s.entity)+' <span class="muted">'+esc(s.source)+(s.t.committed&&s.t.occurred?" | learned "+lat(s.t.committed-s.t.occurred)+" later":"")+"</span>"+(s.evidence?'<div class="muted">'+esc(s.evidence)+"</div>":"")+"</div></div>"}).join("")+"</div>";
  }).catch(function(){$("sh-b").innerHTML='<div class="err">lineage read failed</div>'});
}
$("sh-x").onclick=function(){$("sheet").className=""};
$("scrub").oninput=function(){var h=720-Number(this.value);asOf=h===0?null:Date.now()-h*3600000;$("asof").textContent=asOf?new Date(asOf).toISOString().slice(0,16).replace("T"," ")+" UTC":"now";soon()};
$("now").onclick=function(){$("scrub").value=720;asOf=null;$("asof").textContent="now";load()};
load();connect();
})();
</script>
</body>
</html>`;
