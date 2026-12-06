// AEI-24000 Multidimensional Estate Registry & Capability Atlas (/registry).
// Inverts capability blindness completely across all 7 AEI axes:
// - 3D Authority-Layered Canvas Topology (60fps, drag-to-orbit, zoom, node picking, dependency/mirror filaments)
// - Blindness Inversion Radar (axis-by-axis visibility breakdown, stitch/mirror & orphan exposure)
// - Multidimensional Pivot Matrix (Row x Column cross-tab over Plane, Kind, Health, Owner, Writer, Cost, Latency)
// - Every-Iota Atomic Ledger + 7-Axis Molecular Inspector (Time, Identity, Capability, State, Causality, Authority, Cost)
// - Event-driven (zero polling): initial /registry.json load + BroadcastChannel WS push + explicit Refresh.
// - Strictly zero innerHTML, zero setInterval, deterministic geometry only, zero loopback, responsive 390x844/dark zero overflow.
import { FOUNDER_TOKENS } from "./founder-ui.mjs";
import { BACKSTAGE_LITE_PROVENANCE } from "./atlas-catalog.mjs";

export const REGISTRY_PAGE = `<!doctype html>
<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AEI-24000 &#x2014; Estate Registry &amp; Capability Atlas</title>
<style>
${FOUNDER_TOKENS}
:root{--bg:var(--ui-canvas,#0b0c0e);--fg:var(--ui-text,#f2f4f7);--mute:var(--ui-text-2,#9aa3b2);--line:var(--ui-border-subtle,#232629);--line2:var(--ui-border,#2e3238);--card:var(--ui-surface-1,#121316);--card2:var(--ui-surface-2,#17191d);--ok:var(--ui-ok,#3ecf8e);--warn:var(--ui-warn,#f5b942);--bad:var(--ui-danger,#ff5c5c);--stale:#a78bfa;--ac:var(--ui-accent,#4c8dff)}
@media (prefers-color-scheme:light){:root{--bg:#fbfaf8;--fg:#1d1c1a;--mute:#5f5c56;--line:#e4e1db;--line2:#d0ccc4;--card:#fff;--card2:#f4f3ef;--ok:#1f7a4d;--warn:#b45309;--bad:#b3261e;--stale:#6d28d9;--ac:#175cd3}}
*{box-sizing:border-box}
html,body{margin:0;max-width:100%;overflow-x:hidden;background:var(--bg);color:var(--fg);font:13px/1.45 -apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif}
main{max-width:1440px;margin:0 auto;padding:16px 14px 48px}
.head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px}
h1{font-size:19px;margin:0;letter-spacing:-.02em}
.badge{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:999px;font:600 11px/1 ui-monospace,monospace;border:1px solid var(--line2);background:var(--card2);color:var(--ac)}
.nav,.row,.chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;gap:5px;min-height:36px;padding:6px 11px;border-radius:6px;border:1px solid var(--line2);background:var(--card);color:var(--fg);font:500 12px/1 inherit;text-decoration:none;cursor:pointer}
.btn:hover{border-color:var(--ac)}
.btn.active{border-color:var(--ac);color:var(--ac);background:var(--card2)}
.sub{color:var(--mute);margin:0 0 12px;font-size:12px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:8px;margin-bottom:12px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px;min-width:0}
.tile b{display:block;font-size:18px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.tile span{color:var(--mute);font-size:11px;text-transform:uppercase;letter-spacing:.05em}
#state.ok,.ok{color:var(--ok)}#state.bad,.bad{color:var(--bad)}.warn{color:var(--warn)}.stale{color:var(--stale)}
.lenses{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid var(--line)}
.panel{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;margin-bottom:12px;min-width:0}
.panel.hidden{display:none}
.panel-head{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}
.panel-head h2{margin:0;font-size:14px}
.cosmos-wrap{position:relative;width:100%;height:420px;border:1px solid var(--line);border-radius:8px;background:radial-gradient(ellipse at 50% 42%,rgba(76,141,255,.11),transparent 70%),var(--bg);overflow:hidden;touch-action:none}
canvas{display:block;width:100%;height:100%;cursor:grab}
canvas:active{cursor:grabbing}
.cosmos-hud{position:absolute;left:10px;bottom:10px;right:10px;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;pointer-events:none;font:11px/1.4 ui-monospace,monospace;color:var(--mute)}
.cosmos-hud span{background:rgba(11,12,14,.78);padding:4px 8px;border-radius:5px;border:1px solid var(--line)}
.legend{display:flex;gap:12px;flex-wrap:wrap;font:11px ui-monospace,monospace;color:var(--mute)}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:middle}
.bars{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.bar-card{background:var(--card2);border:1px solid var(--line);border-radius:8px;padding:10px;cursor:pointer;text-align:left;color:var(--fg);width:100%}
.bar-card:hover{border-color:var(--ac)}
.bar-top{display:flex;justify-content:space-between;gap:8px;font-size:12px;margin-bottom:6px}
.bar-track{height:6px;background:var(--line);border-radius:999px;overflow:hidden}
.bar-fill{height:100%;border-radius:999px;background:var(--warn)}
.bar-fill.bad{background:var(--bad)}
.bar-fill.ok{background:var(--ok)}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;align-items:center}
input,select{padding:7px 10px;border:1px solid var(--line2);border-radius:6px;background:var(--card2);color:var(--fg);font:12px inherit;max-width:100%}
input[type=search]{flex:1;min-width:180px}
.split{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,380px);gap:12px;align-items:start}
.split.closed{grid-template-columns:minmax(0,1fr)}
.wrap{overflow-x:auto;border:1px solid var(--line);border-radius:8px;background:var(--card);max-height:560px}
table{border-collapse:collapse;width:100%;font-size:12px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{position:sticky;top:0;background:var(--card2);font-weight:600;z-index:2}
td.id{font-family:ui-monospace,monospace;white-space:nowrap;color:var(--ac)}
td.sum{color:var(--mute);min-width:220px}
tbody tr{cursor:pointer}
tbody tr:hover{background:var(--card2)}
tbody tr.selected{outline:1px solid var(--ac);background:var(--card2)}
tr.blind td{color:var(--bad)}
.pill{display:inline-block;padding:2px 6px;border-radius:4px;font:600 10px/1.2 ui-monospace,monospace;border:1px solid var(--line2);background:var(--card2)}
.pill.ok{color:var(--ok);border-color:var(--ok)}
.pill.warn{color:var(--warn);border-color:var(--warn)}
.pill.bad{color:var(--bad);border-color:var(--bad)}
.inspector{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;position:sticky;top:12px;max-height:82vh;overflow-y:auto;min-width:0}
.inspector.hidden{display:none}
.axis{border-top:1px solid var(--line);padding:9px 0}
.axis:first-of-type{border-top:0}
.axis h3{margin:0 0 6px;font:600 11px/1.2 ui-monospace,monospace;letter-spacing:.07em;text-transform:uppercase;color:var(--ac)}
.kv{display:grid;grid-template-columns:108px minmax(0,1fr);gap:4px 8px;font-size:12px}
.kv dt{color:var(--mute)}
.kv dd{margin:0;font-family:ui-monospace,monospace;font-size:11px;overflow-wrap:anywhere}
.tag-list{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}
.tag{padding:2px 6px;border-radius:4px;background:var(--card2);border:1px solid var(--line2);font:11px ui-monospace,monospace;color:var(--fg);cursor:pointer}
.tag:hover{border-color:var(--ac)}
.pivot-cell{cursor:pointer;font-variant-numeric:tabular-nums;text-align:right}
.pivot-cell:hover{background:var(--card2);color:var(--ac)}
@media(max-width:980px){.split{grid-template-columns:minmax(0,1fr)}.inspector{position:static;max-height:none}.cosmos-wrap{height:320px}}
@media(max-width:520px){.kv{grid-template-columns:minmax(0,1fr)}h1{font-size:16px}.cosmos-wrap{height:270px}}
</style></head><body><main>
<div class="head">
  <div class="row">
    <h1>AEI-24000 &#x2014; Estate Registry &amp; Capability Atlas</h1>
    <span class="badge">EVERY IOTA · 7 AXES</span>
  </div>
  <div class="nav">
    <a class="btn" href="/">AEI-2400 Shell</a>
    <a class="btn" href="/cms">Website CMS</a>
    <a class="btn" href="/syncs">Syncs</a>
    <a class="btn" href="/instructions">Instructions</a>
    <a class="btn" href="${BACKSTAGE_LITE_PROVENANCE.cloud_router_authority}" rel="noopener noreferrer" target="_blank">Cloud Router Health</a>
    <button class="btn" id="refreshBtn" type="button">Refresh Snapshot</button>
  </div>
</div>
<p class="sub">Zero-blindness cloud capability authority served from Cloudflare Edge. Event-driven (zero polling): initial /registry.json load plus live AEI WebSocket push channel. Click any star, pivot cell, blindness bar, or row to inspect all 7 axes down to the exact atom.</p>

<div class="tiles">
  <div class="tile"><b id="state">loading</b><span>Feed State</span></div>
  <div class="tile"><b id="records">-</b><span>Total Atoms</span></div>
  <div class="tile"><b id="verified" class="ok">-</b><span>Verified Live</span></div>
  <div class="tile"><b id="declared" class="warn">-</b><span>Declared / Unproven</span></div>
  <div class="tile"><b id="blind" class="bad">-</b><span>BLIND Feed</span></div>
  <div class="tile"><b id="visScore">-</b><span>Visibility Score</span></div>
  <div class="tile"><b id="mirrors">-</b><span>Mirrors / Stitches</span></div>
  <div class="tile"><b id="age">-</b><span>Last Sweep</span></div>
  <div class="tile"><b id="sha">-</b><span>Registry SHA-256</span></div>
  <div class="tile"><b id="mode">event-driven</b><span>Transport</span></div>
</div>

<div class="lenses" id="lensBar">
  <button class="btn active" type="button" data-lens="cosmos">1. 3D Topology Cosmos</button>
  <button class="btn" type="button" data-lens="radar">2. Blindness Inversion Radar</button>
  <button class="btn" type="button" data-lens="pivot">3. Multidimensional Pivot Matrix</button>
  <button class="btn" type="button" data-lens="all">4. All Dimensions</button>
</div>

<section class="panel" id="panelCosmos">
  <div class="panel-head">
    <h2>3D Authority-Depth Capability Topology</h2>
    <div class="row">
      <div class="legend">
        <span><i class="dot" style="background:var(--ok)"></i>Verified</span>
        <span><i class="dot" style="background:var(--warn)"></i>Declared</span>
        <span><i class="dot" style="background:var(--bad)"></i>BLIND</span>
        <span><i class="dot" style="background:var(--ac)"></i>Selected</span>
      </div>
      <button class="btn" type="button" id="toggleEdgesBtn">Filaments: ON</button>
      <button class="btn" type="button" id="zoomInBtn">+</button>
      <button class="btn" type="button" id="zoomOutBtn">-</button>
      <button class="btn" type="button" id="resetCamBtn">Reset 3D</button>
    </div>
  </div>
  <div class="cosmos-wrap">
    <canvas id="cosmosCanvas" aria-label="Interactive 3D topology of estate capabilities"></canvas>
    <div class="cosmos-hud">
      <span id="cosmosHover">Drag to orbit · Scroll or +/- to zoom · Click any node to open 7-axis molecular inspector</span>
      <span id="cosmosStats">0 visible nodes</span>
    </div>
  </div>
</section>

<section class="panel hidden" id="panelRadar">
  <div class="panel-head">
    <h2>Blindness Inversion Radar &#x2014; What Is Still Unmeasured Or Hidden</h2>
    <button class="btn" type="button" id="clearBlindBtn">Clear Blind-Axis Slice</button>
  </div>
  <div class="bars" id="blindBars"></div>
</section>

<section class="panel hidden" id="panelPivot">
  <div class="panel-head">
    <h2>Multidimensional Cube Pivot (Click Any Cell To Slice)</h2>
    <div class="row">
      <label>Rows <select id="pivotRow"><option value="plane" selected>Plane</option><option value="kind">Kind</option><option value="owner">Owner</option><option value="writer">Writer</option><option value="health">Health</option><option value="cost_class">Cost Class</option></select></label>
      <label>Columns <select id="pivotCol"><option value="kind" selected>Kind</option><option value="plane">Plane</option><option value="health">Health</option><option value="latency_class">Latency Class</option><option value="cost_class">Cost Class</option></select></label>
      <button class="btn" type="button" id="clearSliceBtn">Reset Slice</button>
    </div>
  </div>
  <div class="wrap"><table><thead id="pivotHead"></thead><tbody id="pivotBody"></tbody></table></div>
</section>

<section class="panel">
  <div class="panel-head">
    <h2>Every-Iota Atomic Ledger</h2>
    <span id="sliceLabel" class="sub" style="margin:0">Showing all capability atoms</span>
  </div>
  <div class="toolbar">
    <input id="q" type="search" placeholder="Search id, kind, plane, owner, writer, path, contract, blind axis, issue or summary">
    <div class="chips" id="filters">
      <button class="btn active" type="button" data-filter="all">All</button>
      <button class="btn" type="button" data-filter="blind">BLIND</button>
      <button class="btn" type="button" data-filter="verified">Verified</button>
      <button class="btn" type="button" data-filter="declared">Declared</button>
      <button class="btn" type="button" data-filter="mirrors">Mirrors</button>
      <button class="btn" type="button" data-filter="issues">Issues</button>
    </div>
  </div>
  <div class="split closed" id="ledgerSplit">
    <div class="wrap">
      <table>
        <thead><tr><th>Capability ID</th><th>Kind</th><th>Plane</th><th>Health</th><th>Owner</th><th>Blind Axes</th><th>Summary</th></tr></thead>
        <tbody id="rows"></tbody>
      </table>
    </div>
    <aside class="inspector hidden" id="inspector" aria-label="7-axis molecular capability inspector">
      <div class="panel-head">
        <h2 id="inspTitle">Molecular Atom Inspector</h2>
        <button class="btn" type="button" id="closeInspBtn">Close</button>
      </div>
      <div id="inspBody"></div>
    </aside>
  </div>
</section>
</main><script>
const $ = (id) => document.getElementById(id);
const VERIFIED = new Set(["verified", "operational", "live", "healthy", "active"]);
const PLANE_Z = { estate: -150, idp: 0, cloud: 0, cluster: 150, unknown: 240 };
const KIND_ANGLE = { intent: 0, layer: 1.256, tool: 2.513, workflow: 3.769, service: 5.026 };
const REDUCED_MOTION = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

let allAtoms = [];
let filteredAtoms = [];
let atomMap = new Map();
let activeFilter = "all";
let activeSlice = null;
let selectedId = null;
let feedLive = false;
let showEdges = true;
let activeLens = "cosmos";

const cam = { yaw: 0.42, pitch: 0.28, zoom: 1.0, dragging: false, lx: 0, ly: 0 };
let projectedPoints = [];

function arr(v) { return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length > 0) : []; }

function deriveBlind(r, v, health) {
  const s = new Set(arr(v.blind));
  if (r.status === "BLIND") s.add("feed_stale");
  if (!VERIFIED.has(health)) s.add("health");
  if (!v.proof || !v.proof.receipt) s.add("proof");
  if (!v.owner || v.owner === "unassigned") s.add("owner");
  if (!v.path) s.add("source_path");
  if (!v.contract) s.add("contract");
  if (!arr(v.depends_on).length) s.add("dependencies");
  if (!arr(v.metrics).length) s.add("metrics");
  return [...s].sort();
}

function normalizeAtom(id, rec) {
  const v = (rec && rec.value && typeof rec.value === "object") ? rec.value : {};
  const isBlind = rec.status === "BLIND";
  const health = isBlind ? "blind" : String(v.health || "declared").toLowerCase();
  const plane = String(v.plane || "unknown");
  const kind = String(v.kind || "unknown");
  const owner = String(v.owner || "unassigned");
  const writer = String(v.writer || "unknown");
  const contract = v.contract && typeof v.contract === "object" ? v.contract : null;
  const proof = v.proof && typeof v.proof === "object" ? v.proof : null;
  const cost = v.cost && typeof v.cost === "object" ? v.cost : null;
  const blindAxes = deriveBlind(rec, v, health);
  const mirrors = arr(v.mirrors);
  const also = arr(v.also_declared_in);
  return {
    id,
    kind,
    plane,
    owner,
    writer,
    rung: v.rung == null ? null : v.rung,
    health,
    health_source: v.health_source || null,
    health_observed_at: v.health_observed_at || null,
    status: rec.status || "BLIND",
    reason: isBlind ? String(rec.reason || "producer silent") : null,
    path: v.path || null,
    summary: String(v.summary || ""),
    contract,
    cost_class: contract && contract.cost_class ? String(contract.cost_class) : "unmeasured",
    latency_class: contract && contract.latency_class ? String(contract.latency_class) : "unmeasured",
    cost,
    proof,
    depends_on: arr(v.depends_on),
    consumers: arr(v.consumers),
    mirrors,
    also_declared_in: also,
    known_issues: arr(v.known_issues),
    metrics: arr(v.metrics),
    blind_axes: blindAxes,
    is_verified: !isBlind && VERIFIED.has(health),
    has_mirrors: mirrors.length > 0 || also.length > 0,
    ts: rec.last_seen_ts || rec.ts || null,
    interval_s: rec.interval_s || null,
    seq: rec.seq == null ? null : rec.seq,
    source: rec.source || null,
    sha256: rec.evidence && rec.evidence.sha256 ? String(rec.evidence.sha256) : null,
  };
}

function hashInt(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function assign3DCoords(list) {
  const buckets = new Map();
  for (const a of list) {
    const bk = a.plane + ":" + a.kind;
    if (!buckets.has(bk)) buckets.set(bk, []);
    buckets.get(bk).push(a);
  }
  for (const [bk, items] of buckets.entries()) {
    const [plane, kind] = bk.split(":");
    const baseZ = PLANE_Z[plane] == null ? 200 : PLANE_Z[plane];
    const sector = KIND_ANGLE[kind] == null ? ((hashInt(kind) % 360) * Math.PI) / 180 : KIND_ANGLE[kind];
    const n = items.length;
    for (let i = 0; i < n; i += 1) {
      const a = items[i];
      const frac = n <= 1 ? 0 : i / n;
      const golden = i * 2.3999632297;
      const spreadR = 45 + Math.sqrt(frac) * 145;
      const cx = Math.cos(sector) * 140;
      const cy = Math.sin(sector) * 110;
      a._x = cx + Math.cos(golden) * spreadR * 0.65;
      a._y = cy + Math.sin(golden) * spreadR * 0.65;
      a._z = baseZ + (((hashInt(a.id) % 1000) / 1000) - 0.5) * 68;
    }
  }
}

function cell(tr, text, cls) {
  const td = document.createElement("td");
  td.textContent = text == null ? "" : String(text);
  if (cls) td.className = cls;
  tr.appendChild(td);
}

function matchesFilter(a) {
  if (activeFilter === "blind" && a.status !== "BLIND") return false;
  if (activeFilter === "verified" && !a.is_verified) return false;
  if (activeFilter === "declared" && (a.status === "BLIND" || a.is_verified)) return false;
  if (activeFilter === "mirrors" && !a.has_mirrors) return false;
  if (activeFilter === "issues" && !a.known_issues.length) return false;
  if (activeSlice) {
    if (activeSlice.blindAxis && !a.blind_axes.includes(activeSlice.blindAxis)) return false;
    if (activeSlice.rowKey && String(a[activeSlice.rowAxis] || "unknown") !== activeSlice.rowKey) return false;
    if (activeSlice.colKey && String(a[activeSlice.colAxis] || "unknown") !== activeSlice.colKey) return false;
  }
  return true;
}

function updateFiltered() {
  const q = $("q").value.trim().toLowerCase();
  filteredAtoms = allAtoms.filter((a) => {
    if (!matchesFilter(a)) return false;
    if (!q) return true;
    const hay = [
      a.id, a.kind, a.plane, a.owner, a.writer, a.health, a.status,
      a.path || "", a.summary, a.cost_class, a.latency_class,
      a.blind_axes.join(" "), a.known_issues.join(" "), a.mirrors.join(" ")
    ].join(" ").toLowerCase();
    return hay.includes(q);
  });
  const parts = ["Showing " + filteredAtoms.length + " of " + allAtoms.length + " atoms"];
  if (activeSlice) {
    if (activeSlice.blindAxis) parts.push("blind_axis=" + activeSlice.blindAxis);
    if (activeSlice.rowKey) parts.push(activeSlice.rowAxis + "=" + activeSlice.rowKey);
    if (activeSlice.colKey) parts.push(activeSlice.colAxis + "=" + activeSlice.colKey);
  }
  $("sliceLabel").textContent = parts.join(" · ");
}

function drawLedger() {
  const body = $("rows");
  body.replaceChildren();
  const limit = Math.min(filteredAtoms.length, 600);
  for (let i = 0; i < limit; i += 1) {
    const a = filteredAtoms[i];
    const tr = document.createElement("tr");
    if (a.status === "BLIND") tr.className = "blind";
    if (a.id === selectedId) tr.classList.add("selected");
    cell(tr, a.id, "id");
    cell(tr, a.kind);
    cell(tr, a.plane);
    const healthTd = document.createElement("td");
    const pill = document.createElement("span");
    pill.className = "pill " + (a.status === "BLIND" ? "bad" : a.is_verified ? "ok" : "warn");
    pill.textContent = a.status === "BLIND" ? "BLIND" : a.health;
    healthTd.appendChild(pill);
    tr.appendChild(healthTd);
    cell(tr, a.owner);
    cell(tr, a.blind_axes.length ? a.blind_axes.length + ": " + a.blind_axes.slice(0, 3).join(",") : "0 (clear)");
    cell(tr, a.summary, "sum");
    tr.addEventListener("click", () => selectAtom(a.id));
    body.appendChild(tr);
  }
  if (filteredAtoms.length > limit) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 7;
    td.textContent = "Showing first " + limit + " of " + filteredAtoms.length + " matching atoms. Refine search or pivot slice to narrow.";
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

function drawRadar() {
  const box = $("blindBars");
  box.replaceChildren();
  const counts = {};
  for (const a of allAtoms) {
    for (const ax of a.blind_axes) counts[ax] = (counts[ax] || 0) + 1;
  }
  const entries = Object.entries(counts).sort((x, y) => y[1] - x[1]);
  const total = Math.max(1, allAtoms.length);
  for (const [axis, count] of entries) {
    const pct = Math.round((count / total) * 1000) / 10;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bar-card";
    const top = document.createElement("div");
    top.className = "bar-top";
    const name = document.createElement("strong");
    name.textContent = "BLIND AXIS: " + axis;
    const num = document.createElement("span");
    num.textContent = count + " / " + allAtoms.length + " (" + pct + "%)";
    top.appendChild(name);
    top.appendChild(num);
    const track = document.createElement("div");
    track.className = "bar-track";
    const fill = document.createElement("div");
    fill.className = "bar-fill " + (axis === "feed_stale" || pct > 80 ? "bad" : pct > 30 ? "" : "ok");
    fill.style.width = Math.min(100, pct) + "%";
    track.appendChild(fill);
    btn.appendChild(top);
    btn.appendChild(track);
    btn.addEventListener("click", () => {
      activeSlice = { blindAxis: axis };
      refreshViews();
    });
    box.appendChild(btn);
  }
}

function drawPivot() {
  const rowAxis = $("pivotRow").value;
  const colAxis = $("pivotCol").value;
  const rowsSet = new Set();
  const colsSet = new Set();
  const grid = new Map();
  for (const a of allAtoms) {
    const rk = String(a[rowAxis] || "unknown");
    const ck = String(a[colAxis] || "unknown");
    rowsSet.add(rk);
    colsSet.add(ck);
    const gk = rk + "\\0" + ck;
    grid.set(gk, (grid.get(gk) || 0) + 1);
  }
  const rKeys = [...rowsSet].sort();
  const cKeys = [...colsSet].sort();
  const head = $("pivotHead");
  const body = $("pivotBody");
  head.replaceChildren();
  body.replaceChildren();
  const hr = document.createElement("tr");
  const th0 = document.createElement("th");
  th0.textContent = rowAxis + " \\\\ " + colAxis;
  hr.appendChild(th0);
  for (const ck of cKeys) {
    const th = document.createElement("th");
    th.textContent = ck;
    hr.appendChild(th);
  }
  const thTot = document.createElement("th");
  thTot.textContent = "Total";
  hr.appendChild(thTot);
  head.appendChild(hr);

  for (const rk of rKeys) {
    const tr = document.createElement("tr");
    cell(tr, rk, "id");
    let rowSum = 0;
    for (const ck of cKeys) {
      const n = grid.get(rk + "\\0" + ck) || 0;
      rowSum += n;
      const td = document.createElement("td");
      td.className = "pivot-cell";
      td.textContent = String(n);
      td.addEventListener("click", () => {
        activeSlice = { rowAxis, rowKey: rk, colAxis, colKey: ck };
        refreshViews();
      });
      tr.appendChild(td);
    }
    const tdTot = document.createElement("td");
    tdTot.className = "pivot-cell";
    tdTot.textContent = String(rowSum);
    tdTot.addEventListener("click", () => {
      activeSlice = { rowAxis, rowKey: rk };
      refreshViews();
    });
    tr.appendChild(tdTot);
    body.appendChild(tr);
  }
}

function addAxisSection(container, title, pairs, clickableLists) {
  const sec = document.createElement("div");
  sec.className = "axis";
  const h = document.createElement("h3");
  h.textContent = title;
  sec.appendChild(h);
  const dl = document.createElement("dl");
  dl.className = "kv";
  for (const [k, v] of pairs) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v == null || v === "" ? "ABSENT" : String(v);
    dl.appendChild(dt);
    dl.appendChild(dd);
  }
  sec.appendChild(dl);
  if (clickableLists) {
    for (const [label, items, isAtomRef] of clickableLists) {
      if (!items || !items.length) continue;
      const cap = document.createElement("div");
      cap.style.marginTop = "6px";
      cap.style.fontSize = "11px";
      cap.style.color = "var(--mute)";
      cap.textContent = label + " (" + items.length + "):";
      const wrap = document.createElement("div");
      wrap.className = "tag-list";
      for (const item of items) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "tag";
        b.textContent = item;
        if (isAtomRef && atomMap.has(item)) {
          b.addEventListener("click", () => selectAtom(item));
        } else {
          b.addEventListener("click", () => { $("q").value = item; refreshViews(); });
        }
        wrap.appendChild(b);
      }
      sec.appendChild(cap);
      sec.appendChild(wrap);
    }
  }
  container.appendChild(sec);
}

function selectAtom(id) {
  selectedId = id;
  const a = atomMap.get(id);
  const split = $("ledgerSplit");
  const panel = $("inspector");
  if (!a) {
    split.classList.add("closed");
    panel.classList.add("hidden");
    return;
  }
  split.classList.remove("closed");
  panel.classList.remove("hidden");
  $("inspTitle").textContent = a.id;
  const box = $("inspBody");
  box.replaceChildren();

  const ageMin = a.ts ? Math.max(0, Math.round((Date.now() - a.ts) / 60000)) + " min ago" : "UNKNOWN";
  addAxisSection(box, "1. Time", [
    ["Observed", a.ts ? new Date(a.ts).toISOString() : "ABSENT"],
    ["Age", ageMin],
    ["Interval", a.interval_s ? a.interval_s + "s" : "ABSENT"],
    ["Feed Status", a.status],
  ]);
  addAxisSection(box, "2. Identity & Source", [
    ["Atom ID", a.id],
    ["Plane", a.plane],
    ["Kind", a.kind],
    ["Owner", a.owner],
    ["Writer", a.writer],
    ["Rung", a.rung == null ? "ABSENT" : a.rung],
    ["Source Path", a.path || "ABSENT"],
  ]);
  addAxisSection(box, "3. Capability Contract", [
    ["Summary", a.summary || "ABSENT"],
    ["Cost Class", a.cost_class],
    ["Latency Class", a.latency_class],
    ["Inputs", a.contract && a.contract.inputs && a.contract.inputs.length ? a.contract.inputs.join(", ") : "ABSENT"],
    ["Outputs", a.contract && a.contract.outputs && a.contract.outputs.length ? a.contract.outputs.join(", ") : "ABSENT"],
    ["Errors", a.contract && a.contract.errors && a.contract.errors.length ? a.contract.errors.join(", ") : "ABSENT"],
  ]);
  addAxisSection(box, "4. State & Blindness", [
    ["Health", a.health],
    ["Health Source", a.health_source || "ABSENT"],
    ["Health Observed", a.health_observed_at || "ABSENT"],
    ["BLIND Reason", a.reason || "none"],
  ], [
    ["Blind Axes", a.blind_axes, false],
    ["Known Issues", a.known_issues, false],
  ]);
  addAxisSection(box, "5. Causality & Topology", [
    ["Depends On", a.depends_on.length + " atoms"],
    ["Consumers", a.consumers.length + " atoms"],
    ["Mirrors / Copies", (a.mirrors.length + a.also_declared_in.length) + " paths"],
  ], [
    ["Depends On", a.depends_on, true],
    ["Consumers", a.consumers, true],
    ["Mirrors", a.mirrors, false],
    ["Also Declared In", a.also_declared_in, false],
  ]);
  addAxisSection(box, "6. Authority & Proof", [
    ["Proof Receipt", a.proof && a.proof.receipt ? a.proof.receipt : "ABSENT (unproven)"],
    ["Proven At", a.proof && a.proof.proven_at ? a.proof.proven_at : "ABSENT"],
    ["Proof Window", a.proof && a.proof.window_s ? a.proof.window_s + "s" : "ABSENT"],
    ["Evidence SHA", a.sha256 ? a.sha256.slice(0, 20) : "ABSENT"],
    ["Live Seq", a.seq == null ? "ABSENT" : a.seq],
  ]);
  addAxisSection(box, "7. Cost & Metrics", [
    ["Cost Estimate", a.cost && a.cost.estimate != null ? a.cost.estimate + " " + (a.cost.unit || "usd") : "UNMEASURED"],
    ["Metrics", a.metrics.length ? a.metrics.join(", ") : "ABSENT"],
  ]);

  drawLedger();
  drawCosmos();
}

function project3D(x, y, z, w, h) {
  const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
  const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  const x1 = x * cy - z * sy;
  const z1 = x * sy + z * cy;
  const y2 = y * cp - z1 * sp;
  const z2 = y * sp + z1 * cp;
  const fov = 680 * cam.zoom;
  const dist = Math.max(120, 620 + z2);
  const scale = fov / dist;
  return { sx: w / 2 + x1 * scale, sy: h / 2 + y2 * scale, scale, depth: z2 };
}

function drawCosmos() {
  const canvas = $("cosmosCanvas");
  if (!canvas || $("panelCosmos").classList.contains("hidden")) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  // Draw authority plane depth rings (estate -> idp -> cluster).
  const style = getComputedStyle(document.documentElement);
  const colOk = style.getPropertyValue("--ok").trim() || "#3ecf8e";
  const colWarn = style.getPropertyValue("--warn").trim() || "#f5b942";
  const colBad = style.getPropertyValue("--bad").trim() || "#ff5c5c";
  const colAc = style.getPropertyValue("--ac").trim() || "#4c8dff";
  const colLine = style.getPropertyValue("--line2").trim() || "#2e3238";

  ctx.strokeStyle = colLine;
  ctx.lineWidth = 1;
  for (const [plane, pz] of [["estate", -150], ["idp", 0], ["cluster", 150]]) {
    ctx.beginPath();
    for (let s = 0; s <= 48; s += 1) {
      const ang = (s / 48) * Math.PI * 2;
      const p = project3D(Math.cos(ang) * 230, Math.sin(ang) * 180, pz, w, h);
      if (s === 0) ctx.moveTo(p.sx, p.sy); else ctx.lineTo(p.sx, p.sy);
    }
    ctx.stroke();
    const lp = project3D(-235, 0, pz, w, h);
    ctx.fillStyle = style.getPropertyValue("--mute").trim() || "#9aa3b2";
    ctx.font = "10px ui-monospace,monospace";
    ctx.fillText(plane.toUpperCase() + " PLANE", lp.sx, lp.sy);
  }

  projectedPoints = [];
  const posMap = new Map();
  for (const a of filteredAtoms) {
    const p = project3D(a._x, a._y, a._z, w, h);
    const pt = { a, ...p };
    projectedPoints.push(pt);
    posMap.set(a.id, pt);
  }

  // Draw dependency filaments when enabled.
  if (showEdges) {
    ctx.strokeStyle = "rgba(76,141,255,0.22)";
    ctx.lineWidth = 0.8;
    let drawn = 0;
    for (const pt of projectedPoints) {
      for (const dep of pt.a.depends_on) {
        const target = posMap.get(dep);
        if (!target) continue;
        ctx.beginPath();
        ctx.moveTo(pt.sx, pt.sy);
        ctx.lineTo(target.sx, target.sy);
        ctx.stroke();
        if (++drawn > 800) break;
      }
      if (drawn > 800) break;
    }
  }

  projectedPoints.sort((x, y) => y.depth - x.depth);
  for (const pt of projectedPoints) {
    const a = pt.a;
    const isSel = a.id === selectedId;
    const rad = Math.max(1.8, Math.min(8, (isSel ? 5.5 : a.has_mirrors ? 3.2 : 2.5) * pt.scale));
    ctx.fillStyle = isSel ? colAc : a.status === "BLIND" ? colBad : a.is_verified ? colOk : colWarn;
    ctx.beginPath();
    ctx.arc(pt.sx, pt.sy, rad, 0, Math.PI * 2);
    ctx.fill();
    if (isSel) {
      ctx.strokeStyle = colAc;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(pt.sx, pt.sy, rad + 5, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  $("cosmosStats").textContent = filteredAtoms.length + " visible atoms · " + (feedLive ? "live feed" : "BLIND feed") + (REDUCED_MOTION ? " · reduced motion" : "");
}

function pickCosmosNode(clientX, clientY) {
  const canvas = $("cosmosCanvas");
  const rect = canvas.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  let best = null;
  let bestD = 144;
  for (const pt of projectedPoints) {
    const dx = pt.sx - x;
    const dy = pt.sy - y;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD) { bestD = d2; best = pt; }
  }
  return best;
}

function refreshViews() {
  updateFiltered();
  drawLedger();
  drawCosmos();
}

function applySnapshot(s) {
  const subj = (s && s.subjects) || {};
  const main = subj["capability-registry:main"];
  allAtoms = Object.entries(subj)
    .filter(([k]) => k.startsWith("capability:"))
    .map(([k, v]) => normalizeAtom(k.slice(11), v))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  atomMap = new Map(allAtoms.map((a) => [a.id, a]));
  assign3DCoords(allAtoms);

  const verifiedCount = allAtoms.filter((a) => a.is_verified).length;
  const blindCount = allAtoms.filter((a) => a.status === "BLIND").length;
  const declaredCount = allAtoms.length - verifiedCount - blindCount;
  const mirrorCount = allAtoms.filter((a) => a.has_mirrors).length;
  const visPct = allAtoms.length ? (Math.round((verifiedCount / allAtoms.length) * 1000) / 10) + "%" : "-";

  feedLive = Boolean(main && main.status !== "BLIND");
  $("state").textContent = feedLive ? "live" : "BLIND";
  $("state").className = feedLive ? "ok" : "bad";
  $("records").textContent = String(allAtoms.length);
  $("verified").textContent = String(verifiedCount);
  $("declared").textContent = String(declaredCount);
  $("blind").textContent = String(blindCount);
  $("visScore").textContent = visPct;
  $("mirrors").textContent = String(mirrorCount);
  $("sha").textContent = main && main.evidence ? String(main.evidence.sha256).slice(0, 12) : "-";
  $("age").textContent = main && main.ts ? Math.round((Date.now() - (main.last_seen_ts || main.ts)) / 60000) + " min ago" : "-";

  drawRadar();
  drawPivot();
  refreshViews();
  if (selectedId && atomMap.has(selectedId)) selectAtom(selectedId);
}

async function load() {
  try {
    const res = await fetch("/registry.json", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    applySnapshot(await res.json());
  } catch {
    feedLive = false;
    $("state").textContent = "unreachable";
    $("state").className = "bad";
  }
}

function setLens(lens) {
  activeLens = lens;
  for (const b of $("lensBar").querySelectorAll("button[data-lens]")) {
    b.classList.toggle("active", b.dataset.lens === lens);
  }
  $("panelCosmos").classList.toggle("hidden", lens !== "cosmos" && lens !== "all");
  $("panelRadar").classList.toggle("hidden", lens !== "radar" && lens !== "all");
  $("panelPivot").classList.toggle("hidden", lens !== "pivot" && lens !== "all");
  if (lens === "cosmos" || lens === "all") drawCosmos();
}

$("lensBar").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-lens]");
  if (b) setLens(b.dataset.lens);
});
$("q").addEventListener("input", refreshViews);
$("refreshBtn").addEventListener("click", load);
$("closeInspBtn").addEventListener("click", () => selectAtom(null));
$("clearBlindBtn").addEventListener("click", () => { activeSlice = null; refreshViews(); });
$("clearSliceBtn").addEventListener("click", () => { activeSlice = null; refreshViews(); });
$("pivotRow").addEventListener("change", drawPivot);
$("pivotCol").addEventListener("change", drawPivot);
$("toggleEdgesBtn").addEventListener("click", () => {
  showEdges = !showEdges;
  $("toggleEdgesBtn").textContent = "Filaments: " + (showEdges ? "ON" : "OFF");
  drawCosmos();
});
$("zoomInBtn").addEventListener("click", () => { cam.zoom = Math.min(2.6, cam.zoom * 1.18); drawCosmos(); });
$("zoomOutBtn").addEventListener("click", () => { cam.zoom = Math.max(0.45, cam.zoom / 1.18); drawCosmos(); });
$("resetCamBtn").addEventListener("click", () => { cam.yaw = 0.42; cam.pitch = 0.28; cam.zoom = 1.0; drawCosmos(); });

$("filters").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-filter]");
  if (!b) return;
  activeFilter = b.dataset.filter;
  for (const x of $("filters").querySelectorAll("button")) x.classList.toggle("active", x === b);
  refreshViews();
});

const cvs = $("cosmosCanvas");
cvs.addEventListener("pointerdown", (ev) => { cam.dragging = true; cam.lx = ev.clientX; cam.ly = ev.clientY; cvs.setPointerCapture(ev.pointerId); });
cvs.addEventListener("pointermove", (ev) => {
  if (cam.dragging) {
    cam.yaw += (ev.clientX - cam.lx) * 0.008;
    cam.pitch = Math.max(-1.2, Math.min(1.2, cam.pitch + (ev.clientY - cam.ly) * 0.008));
    cam.lx = ev.clientX;
    cam.ly = ev.clientY;
    drawCosmos();
    return;
  }
  const hit = pickCosmosNode(ev.clientX, ev.clientY);
  $("cosmosHover").textContent = hit
    ? hit.a.id + " · " + hit.a.plane + "/" + hit.a.kind + " · " + hit.a.health + " · " + hit.a.blind_axes.length + " blind axes"
    : "Drag to orbit · Scroll or +/- to zoom · Click any node to open 7-axis molecular inspector";
});
cvs.addEventListener("pointerup", (ev) => {
  const moved = Math.abs(ev.clientX - cam.lx) + Math.abs(ev.clientY - cam.ly);
  cam.dragging = false;
  if (moved < 5) {
    const hit = pickCosmosNode(ev.clientX, ev.clientY);
    if (hit) selectAtom(hit.a.id);
  }
});
cvs.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  cam.zoom = Math.max(0.45, Math.min(2.6, cam.zoom * (ev.deltaY < 0 ? 1.08 : 0.92)));
  drawCosmos();
}, { passive: false });
window.addEventListener("resize", drawCosmos);

if (typeof BroadcastChannel === "function") {
  const ch = new BroadcastChannel("meridian-live-state");
  ch.onmessage = (ev) => {
    if (ev.data && ev.data.type === "snapshot" && ev.data.snapshot) {
      $("mode").textContent = "ws-push";
      applySnapshot(ev.data.snapshot);
    }
  };
}

const initQ = new URLSearchParams(window.location.search).get("q");
if (initQ) $("q").value = initQ;
load();
</script></body></html>`;
