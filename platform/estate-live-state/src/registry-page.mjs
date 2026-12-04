// Atlas (Backstage Lite) public capability registry page on live.meridianlabs.cloud.
// Forensically supersedes legacy argon@6a75b9c public/backstage.html (laptop /router/dash iframe)
// and retired idp/backstage/ v1.0.0.
// - Zero polling: loads /registry.json once on mount, listens for event-driven BroadcastChannel
//   updates from an active AEI-2300 WebSocket session, and exposes an explicit Refresh button.
// - Every record value is written with textContent, never innerHTML.
export const REGISTRY_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Atlas &#x2014; Estate Capability Registry</title>
<style>
:root{--bg:#0b0c0e;--fg:#f2f4f7;--mute:#8891a0;--line:#232629;--card:#121316;--card2:#17191d;--ok:#3ecf8e;--bad:#ff5c5c;--ac:#4c8dff}
@media (prefers-color-scheme:light){:root{--bg:#fbfaf8;--fg:#1d1c1a;--mute:#6b6862;--line:#e4e1db;--card:#fff;--card2:#f4f3ef;--ok:#1f7a4d;--bad:#b3261e;--ac:#175cd3}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 -apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif}
main{max-width:1280px;margin:0 auto;padding:20px 16px}
.head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:8px}
h1{font-size:20px;margin:0}
.nav{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--fg);font:13px/1 inherit;text-decoration:none;cursor:pointer}
.btn:hover{border-color:var(--ac)}.btn.active{border-color:var(--ac);color:var(--ac);background:var(--card2)}
.sub{color:var(--mute);margin:0 0 16px}.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-bottom:14px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px}.tile b{display:block;font-size:18px;font-variant-numeric:tabular-nums}
.tile span{color:var(--mute);font-size:12px}#state.ok{color:var(--ok)}#state.bad{color:var(--bad)}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;align-items:center}
input{flex:1;min-width:220px;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg)}
.chips{display:flex;gap:6px;flex-wrap:wrap}
.wrap{overflow-x:auto;border:1px solid var(--line);border-radius:8px;background:var(--card)}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{position:sticky;top:0;background:var(--card);font-weight:600}td.id{font-family:ui-monospace,monospace;white-space:nowrap}
td.sum{color:var(--mute);min-width:280px}tr.blind td{color:var(--bad)}
</style></head><body><main>
<div class="head">
<h1>Atlas &#x2014; Estate Capability Registry</h1>
<div class="nav">
<a class="btn" href="/">AEI-2300 Shell</a>
<a class="btn" href="/syncs">Syncs</a>
<a class="btn" href="https://llm.meridianlabs.cloud/health" rel="noopener noreferrer" target="_blank">Cloud Router Health</a>
<button class="btn" id="refreshBtn" type="button">Refresh Snapshot</button>
</div>
</div>
<p class="sub">Backstage Lite cloud capability authority served from Cloudflare Edge (live.meridianlabs.cloud). Event-driven (zero polling): initial /registry.json load plus live AEI WebSocket push channel. A record the sweep stops sending goes BLIND.</p>
<div class="tiles">
<div class="tile"><b id="state">loading</b><span>feed</span></div>
<div class="tile"><b id="records">-</b><span>records</span></div>
<div class="tile"><b id="blind">-</b><span>BLIND</span></div>
<div class="tile"><b id="age">-</b><span>last sweep</span></div>
<div class="tile"><b id="sha">-</b><span>registry sha256</span></div>
<div class="tile"><b id="mode">event-driven</b><span>transport</span></div>
</div>
<div class="toolbar">
<input id="q" type="search" placeholder="Filter by id, kind, plane, owner or summary">
<div class="chips" id="filters">
<button class="btn active" type="button" data-filter="all">All</button>
<button class="btn" type="button" data-filter="blind">BLIND</button>
<button class="btn" type="button" data-filter="verified">Verified</button>
<button class="btn" type="button" data-filter="declared">Declared</button>
</div>
</div>
<div class="wrap"><table><thead><tr><th>id</th><th>kind</th><th>plane</th><th>health</th><th>owner</th><th>summary</th></tr></thead><tbody id="rows"></tbody></table></div>
</main><script>
const $=(id)=>document.getElementById(id);let rows=[];let activeFilter="all";
function cell(tr,text,cls){const td=document.createElement("td");td.textContent=text==null?"":String(text);if(cls)td.className=cls;tr.appendChild(td)}
function matchesFilter(r){if(activeFilter==="all")return true;if(activeFilter==="blind")return r.status==="BLIND";const h=String((r.value&&r.value.health)||"").toLowerCase();if(activeFilter==="verified")return r.status!=="BLIND"&&(h==="verified"||h==="operational"||h==="live"||h==="healthy");if(activeFilter==="declared")return r.status!=="BLIND"&&(h===""||h==="declared"||h==="unverified");return true}
function draw(){const q=$("q").value.toLowerCase();const body=$("rows");body.replaceChildren();let n=0;
for(const r of rows){if(!matchesFilter(r))continue;const v=r.value||{};const hay=[r.id,v.kind,v.plane,v.owner,v.summary,r.status,v.health].join(" ").toLowerCase();if(q&&!hay.includes(q))continue;if(++n>2000)break;
const tr=document.createElement("tr");if(r.status==="BLIND")tr.className="blind";cell(tr,r.id,"id");cell(tr,v.kind);cell(tr,v.plane);
cell(tr,r.status==="BLIND"?"BLIND: "+r.reason:v.health);cell(tr,v.owner);cell(tr,v.summary,"sum");body.appendChild(tr)}}
function applySnapshot(s){const subj=(s&&s.subjects)||{};const main=subj["capability-registry:main"];
rows=Object.entries(subj).filter(([k])=>k.startsWith("capability:")).map(([k,v])=>({id:k.slice(11),...v})).sort((a,b)=>a.id<b.id?-1:1);
$("records").textContent=rows.length;$("blind").textContent=((s&&s.blind)||[]).filter((k)=>k.startsWith("capability")).length;
const ok=main&&main.status!=="BLIND";$("state").textContent=ok?"live":"BLIND";$("state").className=ok?"ok":"bad";
$("sha").textContent=main&&main.evidence?String(main.evidence.sha256).slice(0,12):"-";
$("age").textContent=main&&main.ts?Math.round((Date.now()-(main.last_seen_ts||main.ts))/60000)+" min ago":"-";draw()}
async function load(){try{const res=await fetch("/registry.json",{cache:"no-store"});if(!res.ok)throw new Error("HTTP "+res.status);applySnapshot(await res.json())}
catch(e){$("state").textContent="unreachable";$("state").className="bad"}}
$("q").addEventListener("input",draw);
$("refreshBtn").addEventListener("click",load);
$("filters").addEventListener("click",(ev)=>{const b=ev.target.closest("button[data-filter]");if(!b)return;activeFilter=b.dataset.filter;for(const x of $("filters").querySelectorAll("button"))x.classList.toggle("active",x===b);draw()});
if(typeof BroadcastChannel==="function"){const ch=new BroadcastChannel("meridian-live-state");ch.onmessage=(ev)=>{if(ev.data&&ev.data.type==="snapshot"&&ev.data.snapshot){$("mode").textContent="ws-push";applySnapshot(ev.data.snapshot)}}}
load();
</script></body></html>`;
