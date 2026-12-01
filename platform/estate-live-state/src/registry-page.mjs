// The public registry page. Its data comes from /registry.json on the same worker, which it polls.
// Every record value is written with textContent, never innerHTML, so a summary cannot inject markup.
export const REGISTRY_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Estate capability registry</title>
<style>
:root{--bg:#fbfaf8;--fg:#1d1c1a;--mute:#6b6862;--line:#e4e1db;--card:#fff;--ok:#1f7a4d;--bad:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#161514;--fg:#ecebe8;--mute:#9a968f;--line:#2e2c29;--card:#1e1d1b;--ok:#5cc28f;--bad:#f2867e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
main{max-width:1200px;margin:0 auto;padding:20px 16px}h1{font-size:20px;margin:0 0 4px}
.sub{color:var(--mute);margin:0 0 16px}.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-bottom:16px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px}.tile b{display:block;font-size:18px}
.tile span{color:var(--mute);font-size:12px}#state.ok{color:var(--ok)}#state.bad{color:var(--bad)}
input{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);margin-bottom:10px}
.wrap{overflow-x:auto;border:1px solid var(--line);border-radius:8px;background:var(--card)}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{position:sticky;top:0;background:var(--card);font-weight:600}td.id{font-family:ui-monospace,monospace;white-space:nowrap}
td.sum{color:var(--mute);min-width:280px}tr.blind td{color:var(--bad)}
</style></head><body><main>
<h1>Estate capability registry</h1>
<p class="sub">Served from the Cloudflare edge (live.meridianlabs.cloud). The 15-minute sweep in GitHub Actions publishes catalog/estate-capability-registry.json from main. A record the sweep stops sending goes BLIND.</p>
<div class="tiles">
<div class="tile"><b id="state">loading</b><span>feed</span></div>
<div class="tile"><b id="records">-</b><span>records</span></div>
<div class="tile"><b id="blind">-</b><span>BLIND</span></div>
<div class="tile"><b id="age">-</b><span>last sweep</span></div>
<div class="tile"><b id="sha">-</b><span>registry sha256</span></div>
</div>
<input id="q" type="search" placeholder="Filter by id, kind, plane, owner or summary">
<div class="wrap"><table><thead><tr><th>id</th><th>kind</th><th>plane</th><th>health</th><th>owner</th><th>summary</th></tr></thead><tbody id="rows"></tbody></table></div>
</main><script>
const $=(id)=>document.getElementById(id);let rows=[];
function cell(tr,text,cls){const td=document.createElement("td");td.textContent=text==null?"":String(text);if(cls)td.className=cls;tr.appendChild(td)}
function draw(){const q=$("q").value.toLowerCase();const body=$("rows");body.replaceChildren();let n=0;
for(const r of rows){const v=r.value||{};const hay=[r.id,v.kind,v.plane,v.owner,v.summary,r.status].join(" ").toLowerCase();if(q&&!hay.includes(q))continue;if(++n>2000)break;
const tr=document.createElement("tr");if(r.status==="BLIND")tr.className="blind";cell(tr,r.id,"id");cell(tr,v.kind);cell(tr,v.plane);
cell(tr,r.status==="BLIND"?"BLIND: "+r.reason:v.health);cell(tr,v.owner);cell(tr,v.summary,"sum");body.appendChild(tr)}}
async function load(){try{const res=await fetch("/registry.json",{cache:"no-store"});if(!res.ok)throw new Error("HTTP "+res.status);const s=await res.json();
const subj=s.subjects||{};const main=subj["capability-registry:main"];
rows=Object.entries(subj).filter(([k])=>k.startsWith("capability:")).map(([k,v])=>({id:k.slice(11),...v})).sort((a,b)=>a.id<b.id?-1:1);
$("records").textContent=rows.length;$("blind").textContent=(s.blind||[]).length;
const ok=main&&main.status!=="BLIND";$("state").textContent=ok?"live":"BLIND";$("state").className=ok?"ok":"bad";
$("sha").textContent=main&&main.evidence?String(main.evidence.sha256).slice(0,12):"-";
$("age").textContent=main&&main.ts?Math.round((Date.now()-(main.last_seen_ts||main.ts))/60000)+" min ago":"-";draw()}
catch(e){$("state").textContent="unreachable";$("state").className="bad"}}
$("q").addEventListener("input",draw);load();setInterval(load,15000);
</script></body></html>`;
