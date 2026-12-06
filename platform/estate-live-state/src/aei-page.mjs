import { FOUNDER_TOKENS, homeIntelligence, projectLearningPortfolio, projectReleasePointers } from "./founder-ui.mjs";
// AEI-2400 Cloudflare Edge Voice-First Spatial Control Plane served at GET / and GET /pulse
// on https://live.meridianlabs.cloud/ (Workstream 02: Face, grounded in #8415 5D Domain Model).
// - Full-bleed 100vw x 100vh 3D volumetric orbital cosmos with spring-damped orbit, hover causal
//   illumination, click fly-to, real WebSocket pulse comets, and 0-overlap AABB label solver.
// - Hero center-bottom voice-first neural orb (Web Audio FFT + SpeechRecognition + en-GB briefings).
// - Tokens match packages/estate-ui-kit/tokens.json verbatim; pure 7-bit ASCII; zero setInterval
//   polling; zero localhost/loopback; zero inline onclick or rgba(); fail-closed HttpOnly cookie auth.

// AEI-2300: seven independent evidence axes. Observability is not certification.
export function projectFounder2300(snap,verified,connected,now){
 const labels=["Time","Identity","Capability","State","Causality","Authority","Cost"];
 const unknown=()=>labels.map(name=>({name,status:"UNKNOWN",detail:"No authenticated current evidence"}));
 if(!verified||!connected||!snap?.subjects||!Number.isFinite(now))return {connected:false,certified:false,axes:unknown()};
 const entries=Object.entries(snap.subjects),fresh=r=>{
  const ts=r?.last_seen_ts??r?.ts;
  const ttl=Number.isFinite(r?.interval_s)&&r.interval_s>0?Math.min(7200000,r.interval_s*2000):300000;
  return r?.status==="DIRECT"&&Number.isFinite(ts)&&ts<=now&&now-ts<=ttl;
 };
 const sessions=projectFounderSessions(snap,verified,connected,now).counts;
 const axis=(name,known,detail)=>({name,status:known?"OBSERVED":"UNKNOWN",detail});
 const caps=entries.filter(([k])=>k.startsWith("capability:"));
 const timed=entries.filter(([,r])=>fresh(r)).length;
 const econ=snap.subjects["control:economics"],e=econ?.value;
 const costKnown=fresh(econ)&&Number.isInteger(e?.budget_remaining_minor)&&typeof e.currency==="string"&&/^[A-Z]{3}$/.test(e.currency);
 const lineage=entries.filter(([k,r])=>(k.startsWith("control:")||k.startsWith("learning:")||k.startsWith("heartbeat:"))&&fresh(r)&&typeof r.value?.session_ref?.session_id==="string").length;
 return {connected:true,certified:false,axes:[
 axis("Time",timed>0,timed+" / "+entries.length+" subjects with fresh direct observations"),
 axis("Identity",sessions.registered>0,sessions.quad_verified+" QUAD records / "+sessions.credential_bound+" credential-bound records"),
 axis("Capability",caps.length>0,caps.length+" registered capability subjects; operation requires proof"),
 axis("State",Number.isSafeInteger(snap.seq),"Snapshot #"+(snap.seq??"UNKNOWN")+" / "+entries.length+" observed subjects; hash checked"),
 axis("Causality",lineage>0,lineage+" current session references; historical verification separate"),
 axis("Authority",sessions.credential_bound>0,sessions.credential_bound+" credential-bound records; no inference of universal enforcement"),
 axis("Cost",costKnown,costKnown?e.currency+" "+e.budget_remaining_minor+" minor units remaining; provider reconciliation separate":"Provider spend, token consumption or currency unverified")
 ]};
}
export function projectFounderSessions(snap,verified,connected,now){
 const trusted=Boolean(verified&&connected&&snap?.subjects&&Number.isFinite(now));
 const counts={registered:0,running:0,interrupted:0,terminal:0,unknown:0,credential_bound:0,quad_verified:0},rows=[];
 if(!trusted)return {trusted,counts:null,rows,certified:false};
 for(const [key,r] of Object.entries(snap.subjects)){
  if(!key.startsWith("agent-session:"))continue;
  const id=key.slice(14),v=r?.value??{},canonical=r?.source==="agent-session-do"&&v.schema==="meridian.agent-session.lifecycle.v1"&&v.session_id===id&&Number.isSafeInteger(v.event_seq)&&v.event_seq>0;
  const ts=r?.ts,fresh=canonical&&r.status==="DIRECT"&&Number.isFinite(ts)&&ts<=now&&now-ts<=300000;
  const terminal=canonical&&["COMPLETED","FAILED"].includes(v.status);
  const state=terminal?v.status+" (recorded)":fresh&&["RUNNING","INTERRUPTED"].includes(v.status)?v.status:"UNKNOWN / STALE";
  counts.registered++;
  if(terminal)counts.terminal++;else if(state==="RUNNING")counts.running++;else if(state==="INTERRUPTED")counts.interrupted++;else counts.unknown++;
  const credential=canonical&&["grant","oidc"].includes(v.credential_binding?.kind);
  const quad=canonical&&v.identity_verified===true&&typeof v.quad_id==="string"&&!!v.quad_id;
  if(credential)counts.credential_bound++;if(quad)counts.quad_verified++;
  rows.push({id,agent:canonical?String(v.agent??"UNKNOWN"):"UNKNOWN",model:canonical?String(v.model??"UNKNOWN"):"UNKNOWN",state,authority:canonical?String(v.authority??"UNKNOWN"):"UNKNOWN",identity:quad?"QUAD VERIFIED RECORD":credential?"CREDENTIAL BOUND":"UNVERIFIED",seq:canonical?v.event_seq:null,ts:canonical&&Number.isFinite(ts)?ts:null,certified:false});
 }
 rows.sort((a,b)=>(b.ts??0)-(a.ts??0)||a.id.localeCompare(b.id));
 return {trusted,counts,rows,certified:false};
}
export function projectResearchDreams(snap, verified, wsAlive, now) {
  const groups = { dreams: [], simulations: [], coaching: [], consultation: [], research: [], memory: [], cadence: [] };
  if (!verified || !wsAlive || !snap || !snap.subjects || typeof snap.subjects !== "object" || !Number.isFinite(now)) return { connected:false, groups };
  const clip = v => typeof v === "string" ? v.slice(0,240) : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
  for (const [key,r] of Object.entries(snap.subjects)) {
    if (!r || typeof r !== "object") continue;
    const kind = key.split(":")[0].toLowerCase(), v = r.value && typeof r.value === "object" ? r.value : {};
    const group = /^(dream[.-](coach|founder_visible_ack|intervention)|coaching)([.-]|$)/.test(kind) ? "coaching"
      : /^(dream|dro)([.-]|$)/.test(kind) ? "dreams"
      : /^(simulation|echo|eidolon|triad)([.-]|$)/.test(kind) ? "simulations"
      : /^(consult|consultation|consult-plane|telegram-vip)([.-]|$)/.test(kind) ? "consultation"
      : /^(research|experiment|study|hypothesis)([.-]|$)/.test(kind) ? "research"
      : /^(memory|memobs)([.-]|$)/.test(kind) ? "memory"
      : /^(chronos)([.-]|$)/.test(kind) && /dream|research|science/i.test(key) ? "cadence" : null;
    if (!group) continue;
    const ts = Number(r.last_seen_ts || r.ts), interval = Number(r.interval_s);
    const ttl = Math.min(7200000,Number.isFinite(interval)&&interval>0?interval*2000:900000);
    const evidence = clip(r.evidence);
    const mode = [r.status,v.mode,v.environment,v.epistemic_status,v.status,v.data_origin].map(clip).join(" ");
    const status = /simulat|fixture|synthetic|replay|shadow|test/i.test(mode) ? "SIMULATED / NON-PRODUCTION" : !Number.isFinite(ts)||ts<=0||now-ts<0||now-ts>ttl||r.status==="BLIND"||r.status==="STALE" ? "BLIND / STALE" : evidence ? "OBSERVED RECORD" : "UNVERIFIED RECORD";
    const detail = ["agent","squad","dream_id","frame_id","parent_id","depth","state","run_id","obligation_id","intent_id","claim","dataset","sample_size","mission_envelopes","skill_promotions","reflections","facts_current","effect_receipt"].map(k=>[k,clip(v[k])]).filter(([,value])=>value!=="");
    groups[group].push({key:clip(key),status,ts:Number.isFinite(ts)?ts:0,evidence,source:clip(r.source),detail});
  }
  for (const rows of Object.values(groups)) rows.sort((x,y)=>y.ts-x.ts||x.key.localeCompare(y.key));
  return {connected:true,groups};
}

// Label layout for the spatial lenses (founder 2026-12-04 23:41, four phone screenshots: labels piled
// on each other, on ring captions and on the Home cards). Greedy by priority: each label tries below,
// above, right and left of its node, slides horizontally inside the frame, and is DROPPED (its node
// stays tappable) rather than placed over a label, a node, a caption or the header and voice dock.
// Overlap is impossible by construction; test/aei-layout.test.mjs proves it over random scenes at
// phone, tablet and desktop sizes, and the page reports window.__AEI_LAYOUT__ for a browser check.
export function placeLabels(cands, frame) {
  const pad = 4, placed = [], dropped = [];
  const obstacles = (frame.reserved || []).map((o) => ({ x: o.x, y: o.y, w: o.w, h: o.h }));
  const hits = (b) => obstacles.some((o) => b.x < o.x + o.w + pad && b.x + b.w + pad > o.x && b.y < o.y + o.h + pad && b.y + b.h + pad > o.y);
  const inside = (b) => b.x >= frame.minX && b.x + b.w <= frame.maxX && b.y >= frame.minY && b.y + b.h <= frame.maxY;
  const order = cands.map((c, i) => ({ c, i })).sort((a, b) => (b.c.prio - a.c.prio) || (a.i - b.i));
  for (const { c } of order) {
    const g = c.gap === undefined ? 6 : c.gap, r = c.r || 0;
    const spots = c.fixed ? [{ x: c.ax, y: c.ay }] : [
      { x: c.ax - c.w / 2, y: c.ay + r + g },
      { x: c.ax - c.w / 2, y: c.ay - r - g - c.h },
      { x: c.ax + r + g, y: c.ay - c.h / 2 },
      { x: c.ax - r - g - c.w, y: c.ay - c.h / 2 },
    ];
    let got = null;
    for (const sp of spots) {
      const b = { x: Math.round(sp.x), y: Math.round(sp.y), w: Math.ceil(c.w), h: Math.ceil(c.h) };
      b.x = Math.max(frame.minX, Math.min(frame.maxX - b.w, b.x));
      if (inside(b) && !hits(b)) { got = b; break; }
    }
    if (got) { obstacles.push(got); placed.push({ ...got, c }); } else dropped.push(c);
  }
  return { placed, dropped };
}

export function countOverlaps(boxes) {
  let n = 0;
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j];
    if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y) n++;
  }
  return n;
}

export const AEI_PAGE = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230b0c0e'/%3E%3Ccircle cx='16' cy='16' r='8' fill='%233ecf8e'/%3E%3C/svg%3E">
<title>AEI-2400 &#x2014; MERIDIAN ESTATE PULSE</title>
<style>
${FOUNDER_TOKENS}
:root, [data-theme="dark"] {
  --canvas:#0b0c0e; --s1:#121316; --s2:#17191d; --s3:#1c1f24;
  --bd:#232629; --bd2:#2e3238; --bd3:#5f6774;
  --tx:#f2f4f7; --tx2:#a8afba; --txm:#8891a0;
  --ac:#4c8dff; --ac-p:#3b79e6; --ac-soft:#101a2e; --on-ac:#0b0c0e;
  --red-ink:#ff5c5c; --red-bg:#2a1214;
  --need-ink:#ffb020; --need-bg:#2a1e08;
  --run-ink:#4c8dff; --run-bg:#101a2e;
  --good-ink:#3ecf8e; --good-bg:#0e241b;
  --stale-ink:#a78bfa; --stale-bg:#1c1730;
  --blind-ink:#8a93a0; --blind-bg:#1a1c20;
}
[data-theme="light"] {
  --gold:#9a7418; --gold-dim:#b8964a;
  --canvas:#ffffff; --s1:#f9fafb; --s2:#ffffff; --s3:#f2f4f7;
  --bd:#edeff2; --bd2:#e4e7ec; --bd3:#8791a3;
  --tx:#0b0c0e; --tx2:#4a515c; --txm:#5f6b7a;
  --ac:#175cd3; --ac-p:#0f4bb5; --ac-soft:#eff8ff; --on-ac:#ffffff;
  --red-ink:#b42318; --red-bg:#fef3f2;
  --need-ink:#b54708; --need-bg:#fffaeb;
  --run-ink:#175cd3; --run-bg:#eff8ff;
  --good-ink:#067647; --good-bg:#ecfdf3;
  --stale-ink:#6941c6; --stale-bg:#f4f3ff;
  --blind-ink:#475467; --blind-bg:#f9fafb;
}
:root {
  --sans:-apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text",Inter,"Segoe UI",Roboto,sans-serif;
  --mono:ui-monospace,SFMono-Regular,"SF Mono","JetBrains Mono",Menlo,monospace;
  --xs:0.8125rem; --sm:0.9375rem; --md:1.0625rem; --lg:1.25rem; --xl:1.75rem; --2xl:2.75rem;
  --sp1:0.25rem; --sp2:0.5rem; --sp3:0.75rem; --sp4:1rem; --sp6:1.5rem; --sp8:2rem;
  --r-sm:3px; --r-md:10px; --r-lg:18px; --r-pill:999px;
  --ease:cubic-bezier(0.22,1,0.36,1);
  --tap-min:44px;
  --gold:#e3bf62; --gold-dim:#a88a45;
}
*{box-sizing:border-box}
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:var(--canvas);color:var(--tx);font-family:var(--sans);font-size:var(--sm);line-height:1.5;-webkit-font-smoothing:antialiased}
a{color:var(--ac);text-decoration:none} a:hover{text-decoration:underline}
.mono{font-family:var(--mono);font-variant-numeric:tabular-nums}
.tx-good{color:var(--good-ink)} .tx-need{color:var(--need-ink)} .tx-red{color:var(--red-ink)} .tx-stale{color:var(--stale-ink)} .tx-blind{color:var(--blind-ink)} .tx-muted{color:var(--txm)} .tx-ac{color:var(--ac)}
.hidden{display:none !important}
button:focus-visible,a:focus-visible,summary:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--ac);outline-offset:2px}
.dock-btn:hover{text-decoration:none}
.research-records{padding-inline-start:20px;overflow-wrap:anywhere}.research-records li{margin-block:8px}.research-records p{margin-block:4px}
/* ---- Founder Home (idp#7481 E5): four questions, plain words, freshness before reassurance ---- */
.home{position:fixed;top:136px;left:20px;right:20px;bottom:104px;z-index:30;pointer-events:auto;overflow-y:auto;border-radius:var(--r-lg);padding:22px 24px;display:flex;flex-direction:column;gap:18px}
.home-top{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap}
.home-hello{font-size:var(--xl);font-weight:700;letter-spacing:-0.02em;line-height:1.15}
.home-fresh{font-size:var(--sm);color:var(--tx2);margin-top:4px}
.home-ask{min-height:var(--tap-min);padding:0 20px;border-radius:var(--r-pill);border:0;background:var(--ac);color:var(--on-ac);font:600 var(--md) var(--sans);cursor:pointer}
.home-ask[disabled]{opacity:0.6;cursor:progress}
.home-ask-note{font-size:var(--xs);color:var(--tx2);margin-top:6px;text-align:right;min-height:1.2em}
.home-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.home-card{background:var(--s2);border:1px solid color-mix(in srgb,var(--tx) 9%,var(--bd));border-radius:var(--r-md);padding:16px 18px;min-width:0}
.home-card h2{margin:0 0 10px;font-size:var(--md);font-weight:700;display:flex;align-items:center;gap:8px}
.home-count{font:600 var(--xs) var(--mono);padding:2px 8px;border-radius:var(--r-pill);background:var(--s3);color:var(--tx2)}
.home-card ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.home-card li{display:flex;flex-direction:column;gap:2px;padding:10px 12px;border-radius:var(--r-sm);background:color-mix(in srgb,var(--tx) 3%,transparent);border-left:3px solid var(--bd3)}
.home-card li.good{border-left-color:var(--good-ink)} .home-card li.need{border-left-color:var(--need-ink)} .home-card li.red{border-left-color:var(--red-ink)} .home-card li.run{border-left-color:var(--run-ink)} .home-card li.quiet{border-left-color:var(--stale-ink)}
.home-line{font-size:var(--sm);font-weight:600;color:var(--tx)}
.home-meta{font-size:var(--xs);color:var(--tx2)}
.home-empty{font-size:var(--sm);color:var(--tx2);padding:6px 2px}
.home-foot{font-size:var(--xs);color:var(--txm)}
@media (max-width:760px){.home{top:162px;left:10px;right:10px;bottom:86px;padding:16px}.home-grid{grid-template-columns:1fr}.home-hello{font-size:var(--lg)}.home-ask-note{text-align:left}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition:none !important;animation:none !important}}
#appWorkspace{width:100vw;height:100vh;pointer-events:none}

#universe{position:fixed;inset:0;width:100vw;height:100vh;display:block;cursor:grab;background:
  radial-gradient(ellipse 75% 60% at 50% 42%, color-mix(in srgb,var(--ac) 11%,var(--canvas)) 0%, color-mix(in srgb,var(--stale-ink) 4%,var(--canvas)) 45%, var(--canvas) 100%)}
#universe:active{cursor:grabbing}
.vignette{position:fixed;inset:0;pointer-events:none;background:
  radial-gradient(ellipse 90% 85% at 50% 50%, transparent 55%, color-mix(in srgb,var(--canvas) 70%,transparent) 100%);z-index:2}

.glass{
  background:color-mix(in srgb,var(--s1) 70%,transparent);
  backdrop-filter:blur(22px) saturate(150%);
  -webkit-backdrop-filter:blur(22px) saturate(150%);
  border:1px solid color-mix(in srgb,var(--tx) 9%,var(--bd));
  box-shadow:0 12px 40px color-mix(in srgb,var(--canvas) 55%,transparent), inset 0 1px 0 color-mix(in srgb,var(--tx) 8%,transparent);
}

.hud-top{
  position:fixed;top:16px;left:20px;right:20px;z-index:50;
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  pointer-events:none;
}
.hud-top > *{pointer-events:auto}
.brand-cluster{display:flex;align-items:center;gap:10px;justify-self:start;min-width:0}
.brand-mark{position:relative;display:inline-grid;place-items:center;width:30px;height:30px;flex-shrink:0;color:var(--gold)}
.sym-sprite{position:absolute;width:0;height:0;overflow:hidden}
.sym{width:1.15em;height:1.15em;flex-shrink:0;color:var(--gold-dim)}
.lens-btn{display:inline-flex;align-items:center;gap:6px}
.lens-btn.active .sym,.lens-btn:hover .sym{color:var(--gold)}
.halo-k .sym,.ticker-head .sym{color:var(--gold);margin-right:6px}
.halo-k > span:first-child,.ticker-head > span:first-child{display:inline-flex;align-items:center}
.seal-bg{position:fixed;inset:0;display:grid;place-items:center;pointer-events:none;z-index:1;color:var(--gold);opacity:0.11}
.seal-svg{width:min(78vmin,760px);height:min(78vmin,760px);animation:seal-turn 240s linear infinite}
@keyframes seal-turn{to{transform:rotate(360deg)}}
.auth-seal{display:block;width:104px;height:104px;margin:0 auto var(--sp2);color:var(--gold)}
.trinity{justify-content:center;display:flex;align-items:center;gap:14px;color:var(--gold)}
.trinity .sym{width:22px;height:22px;color:var(--gold)}
.trinity-sep{width:1px;height:18px;background:var(--bd2)}
.brand-glyph{position:absolute;inset:0;width:100%;height:100%}
.brand-orb{position:relative;width:7px;height:7px;border-radius:var(--r-pill);background:var(--good-ink);box-shadow:0 0 0 3px var(--canvas),0 0 14px var(--good-ink);flex-shrink:0;transition:background 240ms var(--ease),box-shadow 240ms var(--ease)}
.brand-orb.paused{background:var(--red-ink);box-shadow:0 0 14px var(--red-ink)}
.brand-orb.warn{background:var(--need-ink);box-shadow:0 0 14px var(--need-ink)}
.brand-name{margin:0;font-size:var(--lg);font-weight:700;letter-spacing:-0.01em;white-space:nowrap}
.brand-era{font-family:var(--mono);font-size:var(--xs);color:var(--ac);padding:2px 8px;border-radius:var(--r-pill);background:color-mix(in srgb,var(--ac) 14%,transparent);border:1px solid color-mix(in srgb,var(--ac) 30%,transparent);white-space:nowrap}
.status-whisper{font-family:var(--mono);font-size:var(--xs);color:var(--tx2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

.lens-bar{display:flex;align-items:center;gap:3px;padding:4px;border-radius:var(--r-pill);justify-self:center;overflow-x:auto;max-width:100%;min-width:0;scrollbar-width:none;scroll-snap-type:x proximity;overscroll-behavior-x:contain}
.lens-bar::-webkit-scrollbar,.hud-right::-webkit-scrollbar{display:none}
.lens-btn{scroll-snap-align:center;flex-shrink:0}
.lens-btn{
  border:none;background:transparent;color:var(--tx2);font-family:var(--sans);font-size:var(--xs);font-weight:500;
  padding:0 11px;min-height:var(--tap-min);border-radius:var(--r-pill);cursor:pointer;white-space:nowrap;
  transition:color 160ms var(--ease),background 160ms var(--ease);
}
.lens-btn:hover{color:var(--tx);background:color-mix(in srgb,var(--tx) 6%,transparent)}
.lens-btn.active{
  color:var(--tx);font-weight:600;
  background:color-mix(in srgb,var(--ac) 22%,var(--s2));
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ac) 48%,transparent);
}
.lens-dot{display:inline-block;width:6px;height:6px;border-radius:var(--r-pill);margin-left:5px;vertical-align:middle}
.lens-dot.good{background:var(--good-ink)} .lens-dot.need{background:var(--need-ink)} .lens-dot.red{background:var(--red-ink)}

.hud-right{display:flex;align-items:center;gap:8px;justify-self:end}
.chip{
  display:inline-flex;align-items:center;gap:6px;padding:0 12px;min-height:var(--tap-min);border-radius:var(--r-pill);
  font-family:var(--mono);font-size:var(--xs);color:var(--tx2);cursor:pointer;white-space:nowrap;
  transition:border-color 160ms var(--ease),color 160ms var(--ease);
}
.chip:hover{color:var(--tx);border-color:color-mix(in srgb,var(--ac) 45%,var(--bd2))}
.chip-dot{width:6px;height:6px;border-radius:var(--r-pill);background:currentColor}
.chip.good{color:var(--good-ink)} .chip.need{color:var(--need-ink)} .chip.red{color:var(--red-ink)}

.kpi-halo{position:fixed;top:76px;left:20px;z-index:16;display:flex;flex-direction:column;gap:8px;pointer-events:none;width:240px}
.halo-card{pointer-events:auto;border-radius:var(--r-md);padding:10px 14px;cursor:pointer;transition:transform 180ms var(--ease),border-color 180ms var(--ease)}
.halo-card:hover{transform:translateX(3px);border-color:color-mix(in srgb,var(--ac) 50%,var(--bd2))}
.halo-k{font-size:var(--xs);color:var(--txm);display:flex;justify-content:space-between;align-items:center}
.halo-v{font-family:var(--mono);font-size:var(--lg);font-weight:700;letter-spacing:-0.02em;margin-top:2px;color:var(--tx)}
.halo-v.good{color:var(--good-ink)} .halo-v.need{color:var(--need-ink)} .halo-v.red{color:var(--red-ink)} .halo-v.stale{color:var(--stale-ink)}
.halo-sub{font-size:var(--xs);color:var(--txm);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

.voice-stage{
  position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:50;
  display:flex;flex-direction:column;align-items:center;gap:10px;width:min(680px,92vw);pointer-events:none;
}
.voice-halo-text{
  pointer-events:auto;max-width:100%;padding:8px 16px;border-radius:var(--r-pill);
  font-size:var(--xs);color:var(--tx);text-align:center;opacity:0;transform:translateY(6px);
  transition:opacity 200ms var(--ease),transform 200ms var(--ease);
}
.voice-halo-text.show{opacity:1;transform:translateY(0)}
.voice-dock{pointer-events:auto;width:100%;display:flex;align-items:center;gap:10px;padding:6px 12px 6px 8px;border-radius:var(--r-pill)}
.voice-dock.listening{border-color:color-mix(in srgb,var(--ac) 75%,transparent);box-shadow:0 0 28px color-mix(in srgb,var(--ac) 28%,transparent)}
.voice-dock.speaking{border-color:color-mix(in srgb,var(--good-ink) 75%,transparent);box-shadow:0 0 28px color-mix(in srgb,var(--good-ink) 24%,transparent)}
.orb-btn{width:46px;height:46px;min-height:var(--tap-min);padding:0;border:none;border-radius:var(--r-pill);background:transparent;cursor:pointer;flex-shrink:0;display:grid;place-items:center}
#voiceOrb{width:46px;height:46px;display:block;border-radius:var(--r-pill)}
.voice-input{flex:1;min-width:0;border:none;background:transparent;color:var(--tx);font-family:var(--sans);font-size:var(--sm);outline:none;padding:0 4px;min-height:var(--tap-min)}
.voice-input::placeholder{color:var(--txm)}
.dock-btn{
  border:1px solid color-mix(in srgb,var(--tx) 12%,var(--bd));
  background:color-mix(in srgb,var(--s2) 72%,transparent);
  color:var(--tx2);font-family:var(--sans);font-size:var(--xs);font-weight:600;
  display:inline-flex;align-items:center;justify-content:center;gap:6px;text-decoration:none;
  padding:0 13px;min-height:var(--tap-min);border-radius:var(--r-pill);cursor:pointer;white-space:nowrap;
  transition:color 160ms var(--ease),border-color 160ms var(--ease);
}
.dock-btn:hover{color:var(--tx);border-color:color-mix(in srgb,var(--ac) 55%,var(--bd2))}
.dock-btn.primary{color:var(--good-ink);border-color:color-mix(in srgb,var(--good-ink) 40%,transparent);background:color-mix(in srgb,var(--good-ink) 12%,transparent)}
.dock-btn.danger{color:var(--red-ink);border-color:color-mix(in srgb,var(--red-ink) 40%,transparent);background:var(--red-bg)}

.ticker-wrap{position:fixed;bottom:20px;left:20px;z-index:20;width:250px;border-radius:var(--r-md);padding:10px 12px;cursor:pointer}
.ticker-head{display:flex;justify-content:space-between;align-items:center;font-family:var(--mono);font-size:var(--xs);color:var(--txm);margin-bottom:5px}
.ticker-rows{display:flex;flex-direction:column;gap:3px;font-family:var(--mono);font-size:var(--xs);color:var(--tx2)}
.ticker-row{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

.cam-dock{position:fixed;bottom:20px;right:20px;z-index:20;display:flex;align-items:center;gap:4px;padding:4px;border-radius:var(--r-pill)}
.cam-btn{border:none;background:transparent;color:var(--tx2);font-family:var(--mono);font-size:var(--xs);padding:0 11px;min-height:var(--tap-min);border-radius:var(--r-pill);cursor:pointer;white-space:nowrap}
.cam-btn:hover{color:var(--tx);background:color-mix(in srgb,var(--tx) 8%,transparent)}
.cam-btn.danger{color:var(--red-ink)}

.auth-overlay{position:fixed;inset:0;z-index:60;display:grid;place-items:center;background:color-mix(in srgb,var(--canvas) 78%,transparent);backdrop-filter:blur(12px);padding:20px}
.auth-card{width:min(520px,100%);border-radius:var(--r-lg);padding:var(--sp6);display:flex;flex-direction:column;gap:var(--sp4)}
.field{background:var(--canvas);color:var(--tx);border:1px solid var(--bd2);border-radius:var(--r-md);padding:0 var(--sp3);font-family:var(--mono);font-size:var(--xs);min-height:var(--tap-min);width:100%}
.field:focus{outline:2px solid var(--ac);outline-offset:1px}
.in-sm{width:140px} .in-md{width:220px} .in-lg{width:270px} .in-auto{width:auto} .in-grow{flex:1;min-width:180px}

.sheet-bg{position:fixed;inset:0;z-index:40;background:color-mix(in srgb,var(--canvas) 48%,transparent);backdrop-filter:blur(6px);opacity:0;pointer-events:none;transition:opacity 200ms var(--ease)}
.sheet-bg.open{opacity:1;pointer-events:auto}
.sheet{
  position:fixed;top:76px;right:20px;bottom:94px;width:min(820px,calc(100vw - 40px));z-index:45;
  border-radius:var(--r-lg);display:flex;flex-direction:column;overflow:hidden;
  transform:translateX(32px) scale(0.985);opacity:0;pointer-events:none;
  transition:transform 240ms var(--ease),opacity 200ms var(--ease);
}
.sheet.open{transform:translateX(0) scale(1);opacity:1;pointer-events:auto}
.sheet-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;border-bottom:1px solid color-mix(in srgb,var(--tx) 8%,var(--bd))}
.sheet-title{margin:0;font-size:var(--lg);font-weight:700;letter-spacing:-0.015em}
.sheet-sub{font-size:var(--xs);color:var(--txm);margin-top:2px}
.sheet-body{padding:18px 20px;overflow-y:auto;flex:1;display:flex;flex-direction:column;gap:16px}
.sheet-pane{display:none;flex-direction:column;gap:16px}
.sheet-pane.active{display:flex}

.controls-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.s-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.s-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.s-card{background:color-mix(in srgb,var(--s2) 74%,transparent);border:1px solid color-mix(in srgb,var(--tx) 8%,var(--bd));border-radius:var(--r-md);padding:12px 14px;min-width:0}
.s-k{font-size:var(--xs);color:var(--txm)}
.s-v{font-family:var(--mono);font-size:var(--lg);font-weight:700;margin-top:3px;color:var(--tx)}
.s-v.good{color:var(--good-ink)} .s-v.need{color:var(--need-ink)} .s-v.red{color:var(--red-ink)} .s-v.stale{color:var(--stale-ink)}
.s-sub{font-size:var(--xs);color:var(--txm);margin-top:3px}
.banner{padding:10px 14px;border-radius:var(--r-md);border:1px solid var(--bd2);background:var(--s2);font-size:var(--xs);color:var(--tx2)}
.banner.need{background:var(--need-bg);color:var(--need-ink);border-color:color-mix(in srgb,var(--need-ink) 35%,transparent)}
.banner.good{background:var(--good-bg);color:var(--good-ink);border-color:color-mix(in srgb,var(--good-ink) 35%,transparent)}
.banner.blind{background:var(--blind-bg);color:var(--blind-ink)}

.pill{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:var(--r-pill);font-family:var(--mono);font-size:var(--xs);font-weight:500;white-space:nowrap}
.pill.good{background:var(--good-bg);color:var(--good-ink)}
.pill.need{background:var(--need-bg);color:var(--need-ink)}
.pill.red{background:var(--red-bg);color:var(--red-ink)}
.pill.stale{background:var(--stale-bg);color:var(--stale-ink)}
.pill.run{background:var(--run-bg);color:var(--run-ink)}
.pill.blind{background:var(--blind-bg);color:var(--blind-ink)}

.tbl-wrap{overflow:auto;max-height:42vh}
table{width:100%;border-collapse:collapse;font-size:var(--xs);font-variant-numeric:tabular-nums}
th{position:sticky;top:0;background:var(--s2);text-align:left;color:var(--txm);font-weight:600;padding:8px 10px;border-bottom:1px solid var(--bd2);white-space:nowrap}
td{padding:9px 10px;border-bottom:1px solid color-mix(in srgb,var(--bd) 70%,transparent);color:var(--tx2);vertical-align:top}
tr.clickable{cursor:pointer} tr.clickable:hover td{background:color-mix(in srgb,var(--ac) 8%,transparent);color:var(--tx)}
.trunc{max-width:34ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
pre.raw{margin:0;padding:12px;border-radius:var(--r-md);background:color-mix(in srgb,var(--canvas) 84%,transparent);border:1px solid var(--bd);font-family:var(--mono);font-size:var(--xs);color:var(--tx2);overflow:auto;white-space:pre-wrap;word-break:break-word}

@media (min-width:1081px){
  .voice-stage{width:min(680px,calc(100vw - 600px))}
}
@media (min-width:1081px) and (max-width:1440px){
  .hud-top{flex-wrap:wrap;row-gap:10px}
  .lens-bar{order:3;margin:0 auto}
  .kpi-halo{top:136px}
  .cam-dock{bottom:auto;top:136px}
}
@media (max-width:1080px){
  .hud-right{flex:1 1 100%;order:2;overflow-x:auto;scrollbar-width:none;justify-content:flex-start}
  .hud-right > *{flex-shrink:0}
  .status-whisper{display:none}
  .kpi-halo,.ticker-wrap,.cam-dock{display:none}
  .hud-top{flex-wrap:wrap;gap:8px;top:10px;left:10px;right:10px}
  .lens-bar{width:100%;order:3}
  .s-grid,.s-grid-2{grid-template-columns:1fr}
  .in-sm,.in-md,.in-lg{width:100%}
}
/* ---- 2026-12-04 founder: "Ui looks terrible": phone first, one quiet status line, Kokoro state ---- */
.chip{font-family:var(--sans);font-weight:600;letter-spacing:0}
.hud-menu{position:relative}
.hud-menu > summary{list-style:none;font-size:var(--md);padding:0 14px}
.hud-menu > summary::-webkit-details-marker{display:none}
.hud-menu-pop{position:absolute;right:0;top:calc(100% + 8px);min-width:180px;border-radius:var(--r-md);padding:6px;display:flex;flex-direction:column;z-index:70}
.menu-item{display:flex;align-items:center;min-height:var(--tap-min);padding:0 14px;border:0;border-radius:var(--r-sm);background:transparent;color:var(--tx);font:500 var(--sm) var(--sans);text-align:left;cursor:pointer}
.menu-item:hover{background:color-mix(in srgb,var(--tx) 7%,transparent);text-decoration:none}
.voice-mid{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center}
.voice-mid .voice-input{min-height:28px}
.voice-state{align-self:flex-start;border:0;background:transparent;padding:0 4px;font:600 0.6875rem var(--sans);letter-spacing:0.02em;color:var(--txm);cursor:pointer;min-height:18px}
.voice-state::before{content:"";display:inline-block;width:6px;height:6px;border-radius:var(--r-pill);margin-right:6px;vertical-align:middle;background:var(--txm)}
.voice-state.ready{color:var(--good-ink)} .voice-state.ready::before{background:var(--good-ink)}
.voice-state.waking{color:var(--need-ink)} .voice-state.waking::before{background:var(--need-ink);animation:vs-pulse 1.2s var(--ease) infinite}
.voice-state.off{color:var(--red-ink)} .voice-state.off::before{background:var(--red-ink)}
@keyframes vs-pulse{50%{opacity:0.3}}
.home-card li{border-radius:var(--r-md)}
@media (max-width:760px){
  .brand-era,.status-whisper{display:none}
  .hud-top{top:max(10px,env(safe-area-inset-top));row-gap:8px}
  .brand-name{font-size:var(--md)}
  .hud-right{flex:0 0 auto;order:1;overflow:visible;gap:6px;margin-left:auto}
  .hud-top{flex-wrap:wrap}
  .brand-cluster{flex:1 1 auto;min-width:0;gap:8px}
  .hud-right .chip{min-height:36px;padding:0 10px;font-size:0.75rem}
  .hud-right .chip,.hud-right .chip *{font-family:var(--sans) !important;text-transform:none}
  #wsChip{padding:0 12px} #wsChipTxt{display:none}
  .lens-bar{order:3;border-radius:var(--r-md);-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 16px,#000 calc(100% - 28px),transparent 100%);mask-image:linear-gradient(90deg,transparent 0,#000 16px,#000 calc(100% - 28px),transparent 100%)}
  .lens-btn{min-height:38px;font-size:0.8125rem;padding:0 12px}
  .home{top:122px;left:0;right:0;bottom:92px;padding:6px 16px 20px;border:0;border-radius:0;background:transparent;box-shadow:none;-webkit-backdrop-filter:none;backdrop-filter:none}
  .home-top{flex-direction:column;align-items:stretch;gap:12px}
  .home-ask{width:100%;min-height:52px;border-radius:var(--r-md)}
  .home-card{padding:14px 14px}
  .voice-stage{bottom:max(12px,env(safe-area-inset-bottom));width:calc(100vw - 20px)}
  .voice-dock{border-radius:var(--r-lg);padding:6px 8px}
  #refreshBtn{display:none}
}
/* Shared kit-backed founder command home; no canvas or glass behind operational evidence. */
#homeView{top:var(--home-top,136px);bottom:var(--home-bottom,104px);background:var(--ui-canvas);border:0;border-radius:0;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none;gap:var(--ui-space-5);padding:var(--ui-space-5) max(var(--ui-space-4),calc((100% - 1400px)/2));overscroll-behavior:contain;overflow-x:clip}
#homeView *{min-width:0}
#homeView pre.raw{max-width:100%;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere}
#homeView .home-top{align-items:center;border-bottom:1px solid var(--ui-border);padding-bottom:var(--ui-space-4)}
#homeView .home-hello{font:700 var(--ui-type-xl)/1.18 var(--ui-font-display);letter-spacing:-.02em}
#homeView .home-card{border-radius:var(--ui-radius-md);padding:var(--ui-space-4);border:1px solid var(--ui-border)}
#homeView .home-grid{gap:var(--ui-space-4);align-items:start}
#homeView .home-card li{overflow-wrap:anywhere}
.command-kicker{font:700 var(--ui-type-xs) var(--ui-font-mono);letter-spacing:.11em;text-transform:uppercase;color:var(--gold);margin-bottom:var(--ui-space-2)}
.command-2300{display:grid;gap:var(--ui-space-4);padding:var(--ui-space-6);border:1px solid color-mix(in srgb,var(--gold) 28%,var(--ui-border));border-radius:var(--ui-radius-lg,var(--r-lg));background:radial-gradient(ellipse 80% 90% at 92% 8%,color-mix(in srgb,var(--ac) 12%,transparent),transparent 65%),var(--ui-surface-1);min-width:0}
.command-2300 h1{font:700 clamp(1.6rem,3.6vw,2.5rem)/1.1 var(--ui-font-display);letter-spacing:-.035em;margin:0;overflow-wrap:anywhere}
.command-2300 .command-status{overflow-wrap:anywhere}
.command-2300 p{margin:0;color:var(--ui-text-2);font-size:var(--ui-type-sm)}
.home-pulse-strip{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:var(--ui-space-2)}
.home-kpi{background:var(--ui-surface-2);border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);padding:var(--ui-space-3);min-width:0}
.home-kpi strong{display:block;font:700 var(--ui-type-lg)/1.2 var(--ui-font-mono);color:var(--ui-text);overflow-wrap:anywhere}
.home-kpi span{display:block;font:600 var(--ui-type-xs)/1.3 var(--ui-font-mono);color:var(--ui-text-muted);text-transform:uppercase;letter-spacing:.06em;margin-top:2px}
.home-surfaces{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:var(--ui-space-2)}
.surface-pill{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);min-height:var(--ui-size-tap-min);padding:var(--ui-space-2) var(--ui-space-3);border-radius:var(--ui-radius-md);border:1px solid var(--ui-border);background:var(--ui-surface-2);color:var(--ui-text);font:600 var(--ui-type-xs)/1.3 var(--ui-font-sans,var(--sans));cursor:pointer;text-decoration:none}
.surface-pill:hover{border-color:var(--gold);text-decoration:none}
.home-conv{display:grid;gap:var(--ui-space-3);padding:var(--ui-space-4);border-radius:var(--ui-radius-md);border:1px solid var(--ui-border);background:var(--ui-surface-2)}
.home-conv-head{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);flex-wrap:wrap}
.home-conv-log{display:flex;flex-direction:column;gap:var(--ui-space-2);max-height:220px;overflow-y:auto;padding-right:2px}
.conv-msg{padding:var(--ui-space-2) var(--ui-space-3);border-radius:var(--ui-radius-md);font-size:var(--ui-type-sm);line-height:1.45;overflow-wrap:anywhere}
.conv-msg.user{align-self:flex-end;background:color-mix(in srgb,var(--ac) 20%,var(--ui-surface-1));border:1px solid color-mix(in srgb,var(--ac) 45%,var(--ui-border));max-width:88%}
.conv-msg.otto{align-self:flex-start;background:var(--ui-surface-1);border:1px solid var(--ui-border);max-width:94%}
.conv-meta{display:block;margin-top:4px;font:500 var(--ui-type-xs)/1.3 var(--ui-font-mono);color:var(--ui-text-muted)}
.home-conv-chips{display:flex;flex-wrap:wrap;gap:var(--ui-space-2)}
.conv-chip{min-height:34px;padding:0 var(--ui-space-3);border-radius:var(--r-pill);border:1px solid var(--ui-border);background:var(--ui-surface-1);color:var(--ui-text);font:500 var(--ui-type-xs)/1 var(--sans);cursor:pointer}
.conv-chip:hover{border-color:var(--ac);color:var(--ac)}
.home-fold-summary{cursor:pointer;font:600 var(--ui-type-sm)/1.4 var(--sans);color:var(--ui-text);padding:var(--ui-space-2) 0;list-style:none}
.home-fold-summary::-webkit-details-marker{display:none}
.command-axes{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--ui-space-2)}
.command-axis{display:grid;gap:6px;text-align:left;min-width:0;min-height:84px;padding:var(--ui-space-3);border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface-2);color:var(--ui-text);cursor:pointer}
.command-axis strong{font-size:var(--ui-type-sm)}.command-axis small{font-size:var(--ui-type-xs);color:var(--ui-text-2);overflow-wrap:anywhere}
.command-axis b{font:600 var(--ui-type-xs) var(--ui-font-mono);color:var(--ui-text-muted)}
.command-axis:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.command-actions{display:flex;flex-wrap:wrap;gap:var(--ui-space-2)}
.command-actions button,.command-actions a{flex:1 1 136px;min-width:0;text-align:center}
@media(max-width:1024px){.home-pulse-strip{grid-template-columns:repeat(3,minmax(0,1fr))}.home-surfaces{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:760px){.command-2300{padding:var(--ui-space-4)}.command-axes{grid-template-columns:repeat(2,minmax(0,1fr))}.command-axis{min-height:92px}.home-pulse-strip{grid-template-columns:repeat(2,minmax(0,1fr))}.home-surfaces{grid-template-columns:minmax(0,1fr)}}
.command-hero{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:var(--ui-space-4)}
.command-focus{padding:var(--ui-space-5);background:var(--ui-surface-1);border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);min-width:0}
.command-focus h2{font-size:var(--ui-type-lg);margin:0 0 var(--ui-space-2)}
.command-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--ui-space-3);margin-top:var(--ui-space-4)}
.command-metric{background:var(--ui-surface-2);border:1px solid var(--ui-border);padding:var(--ui-space-3);border-radius:var(--ui-radius-md);min-width:0}
.command-metric strong{display:block;font:700 var(--ui-type-xl)/1.2 var(--ui-font-display);font-variant-numeric:tabular-nums}
.command-metric span{display:block;color:var(--ui-text-2);font-size:var(--ui-type-xs);overflow-wrap:anywhere}
.command-link{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);min-height:var(--ui-size-tap-min);border-bottom:1px solid var(--ui-border);font-weight:500;color:var(--ui-text)}
.command-link:last-child{border-bottom:0}
.command-status{font-size:var(--ui-type-xs);color:var(--ui-text-2);overflow-wrap:anywhere}
#homeView .home-ask{min-height:var(--ui-size-tap-min);border-radius:var(--ui-radius-md)}
@media(max-width:1024px){.command-hero{grid-template-columns:minmax(0,1fr)}}
@media(max-width:760px){#homeView{padding:var(--ui-space-3);gap:var(--ui-space-4)}#homeView .home-top{align-items:stretch;padding-bottom:var(--ui-space-4)}.command-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.command-focus{padding:var(--ui-space-4)}#homeView .home-grid{grid-template-columns:minmax(0,1fr)}}
</style>
</head>
<body>
<svg class="sym-sprite" aria-hidden="true" focusable="false"><defs><symbol id="sym-meridian" viewBox="0 0 24 24"><polygon points="12.0,1.0 12.7,10.2 16.4,7.6 13.8,11.3 23.0,12.0 13.8,12.7 16.4,16.4 12.7,13.8 12.0,23.0 11.3,13.8 7.6,16.4 10.2,12.7 1.0,12.0 10.2,11.3 7.6,7.6 11.3,10.2" fill="currentColor"/></symbol><symbol id="sym-beast" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"><path d="M12 2l2.2 2.8 3.5-1.2v3.4l3.2 1.6-2 2.9 2 2.9-3.2 1.6v3.4l-3.5-1.2L12 22l-2.2-2.8-3.5 1.2v-3.4l-3.2-1.6 2-2.9-2-2.9 3.2-1.6V3.6l3.5 1.2z"/><circle cx="12" cy="12.4" r="4.6"/><path d="M10.4 15.2q1.6 1.3 3.2 0"/></g><circle cx="10.4" cy="11.4" r="0.8" fill="currentColor"/><circle cx="13.6" cy="11.4" r="0.8" fill="currentColor"/></symbol><symbol id="sym-otto" viewBox="0 0 24 24"><path d="M12 12c-2-3-7.5-3-7.5 0s5.5 3 7.5 0 7.5-3 7.5 0-5.5 3-7.5 0z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></symbol><symbol id="sym-chronos" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="4" y="5.5" width="16" height="14" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/><path d="M8 13.5h.01M12 13.5h.01M16 13.5h.01M8 16.5h.01M12 16.5h.01"/></g></symbol><symbol id="sym-genesis" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="3.2"/><circle cx="12" cy="12" r="6.6"/><path d="M12 2.6v2.8M12 18.6v2.8M2.6 12h2.8M18.6 12h2.8M5.4 5.4l2 2M16.6 16.6l2 2M5.4 18.6l2-2M16.6 7.4l2-2"/></g></symbol><symbol id="sym-legion" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M12 3.5l8.5 4.5-8.5 4.5-8.5-4.5z"/><path d="M3.5 12l8.5 4.5 8.5-4.5"/><path d="M3.5 16l8.5 4.5 8.5-4.5"/></g></symbol><symbol id="sym-hermes" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9.5 2.5 6.5c1.5 3.5 4 5.5 8 6"/><path d="M12 9.5l9.5-3c-1.5 3.5-4 5.5-8 6"/><path d="M5 10.5c1.6 2.2 3.8 3.2 6 3.4M19 10.5c-1.6 2.2-3.8 3.2-6 3.4"/><path d="M12 9.5v9"/></g></symbol><symbol id="sym-karma" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.8 4.2v3.6h-3.6"/><circle cx="12" cy="12" r="2.2"/></g></symbol><symbol id="sym-io" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.6"><ellipse cx="12" cy="6" rx="7" ry="2.6"/><path d="M5 6v12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6M5 12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6"/></g></symbol><symbol id="sym-optimus" viewBox="0 0 24 24"><g fill="currentColor"><rect x="4" y="14" width="3" height="6" rx="1"/><rect x="8.7" y="10.5" width="3" height="9.5" rx="1"/><rect x="13.4" y="7" width="3" height="13" rx="1"/><rect x="18" y="3.5" width="3" height="16.5" rx="1"/></g></symbol><symbol id="sym-tempo" viewBox="0 0 24 24"><path d="M2.5 12.5h4.5l2-5 3.5 11 3-8 1.5 2h4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></symbol><symbol id="sym-conscience" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.8l7.5 3v5.6c0 4.6-3.2 8.2-7.5 9.8-4.3-1.6-7.5-5.2-7.5-9.8V5.8z"/><path d="M8.6 12.2l2.4 2.4 4.4-4.6"/></g></symbol><symbol id="sym-seal" viewBox="0 0 200 200"><g fill="none" stroke="currentColor" stroke-width="0.9"><circle cx="100" cy="100" r="98"/><circle cx="100" cy="100" r="90"/><path d="M190.0 100.0L196.0 100.0M189.7 107.8L192.6 108.1M188.6 115.6L191.6 116.1M186.9 123.3L189.8 124.1M184.6 130.8L187.4 131.8M181.6 138.0L184.3 139.3M177.9 145.0L183.1 148.0M173.7 151.6L176.2 153.3M168.9 157.9L171.2 159.8M163.6 163.6L165.8 165.8M157.9 168.9L159.8 171.2M151.6 173.7L153.3 176.2M145.0 177.9L148.0 183.1M138.0 181.6L139.3 184.3M130.8 184.6L131.8 187.4M123.3 186.9L124.1 189.8M115.6 188.6L116.1 191.6M107.8 189.7L108.1 192.6M100.0 190.0L100.0 196.0M92.2 189.7L91.9 192.6M84.4 188.6L83.9 191.6M76.7 186.9L75.9 189.8M69.2 184.6L68.2 187.4M62.0 181.6L60.7 184.3M55.0 177.9L52.0 183.1M48.4 173.7L46.7 176.2M42.1 168.9L40.2 171.2M36.4 163.6L34.2 165.8M31.1 157.9L28.8 159.8M26.3 151.6L23.8 153.3M22.1 145.0L16.9 148.0M18.4 138.0L15.7 139.3M15.4 130.8L12.6 131.8M13.1 123.3L10.2 124.1M11.4 115.6L8.4 116.1M10.3 107.8L7.4 108.1M10.0 100.0L4.0 100.0M10.3 92.2L7.4 91.9M11.4 84.4L8.4 83.9M13.1 76.7L10.2 75.9M15.4 69.2L12.6 68.2M18.4 62.0L15.7 60.7M22.1 55.0L16.9 52.0M26.3 48.4L23.8 46.7M31.1 42.1L28.8 40.2M36.4 36.4L34.2 34.2M42.1 31.1L40.2 28.8M48.4 26.3L46.7 23.8M55.0 22.1L52.0 16.9M62.0 18.4L60.7 15.7M69.2 15.4L68.2 12.6M76.7 13.1L75.9 10.2M84.4 11.4L83.9 8.4M92.2 10.3L91.9 7.4M100.0 10.0L100.0 4.0M107.8 10.3L108.1 7.4M115.6 11.4L116.1 8.4M123.3 13.1L124.1 10.2M130.8 15.4L131.8 12.6M138.0 18.4L139.3 15.7M145.0 22.1L148.0 16.9M151.6 26.3L153.3 23.8M157.9 31.1L159.8 28.8M163.6 36.4L165.8 34.2M168.9 42.1L171.2 40.2M173.7 48.4L176.2 46.7M177.9 55.0L183.1 52.0M181.6 62.0L184.3 60.7M184.6 69.2L187.4 68.2M186.9 76.7L189.8 75.9M188.6 84.4L191.6 83.9M189.7 92.2L192.6 91.9"/><polygon points="163.6,163.6 36.4,163.6 36.4,36.4 163.6,36.4"/><polygon points="100.0,36.4 155.1,131.8 44.9,131.8"/><polygon points="100.0,163.6 44.9,68.2 155.1,68.2" opacity="0.45"/><circle cx="100" cy="100" r="63.6"/><circle cx="100" cy="100" r="31.8"/></g><circle cx="100.0" cy="22.0" r="2.2" fill="currentColor"/><circle cx="161.0" cy="51.4" r="2.2" fill="currentColor"/><circle cx="176.0" cy="117.4" r="2.2" fill="currentColor"/><circle cx="133.8" cy="170.3" r="2.2" fill="currentColor"/><circle cx="66.2" cy="170.3" r="2.2" fill="currentColor"/><circle cx="24.0" cy="117.4" r="2.2" fill="currentColor"/><circle cx="39.0" cy="51.4" r="2.2" fill="currentColor"/><polygon points="100.0,72.0 101.7,95.8 110.6,89.4 104.2,98.3 128.0,100.0 104.2,101.7 110.6,110.6 101.7,104.2 100.0,128.0 98.3,104.2 89.4,110.6 95.8,101.7 72.0,100.0 95.8,98.3 89.4,89.4 98.3,95.8" fill="currentColor"/></symbol></defs></svg>
<div class="seal-bg" aria-hidden="true"><svg class="seal-svg" focusable="false"><use href="#sym-seal"/></svg></div>
<canvas id="universe" aria-label="Meridian AEI-2400 Cloud Spatial Universe"></canvas>
<div class="vignette"></div>

<section class="auth-overlay hidden" id="authGate" aria-label="Founder authentication">
  <div class="auth-card glass">
    <div class="brand-cluster"><span class="brand-mark"><svg class="brand-glyph" aria-hidden="true" focusable="false"><use href="#sym-meridian"/></svg><span class="brand-orb"></span></span><span class="brand-name">Meridian</span><span class="brand-era">FOUNDER</span></div>
    <svg class="auth-seal" aria-hidden="true" focusable="false"><use href="#sym-seal"/></svg>
    <div class="trinity" aria-label="Meridian, Beast, Otto"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-meridian"/></svg><span class="trinity-sep"></span><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-beast"/></svg><span class="trinity-sep"></span><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-otto"/></svg></div>
    <h2 class="sheet-title" id="authHeadline">Welcome back</h2>
    <div class="sheet-sub" id="authSub">Verify with Face ID to enter Meridian. One passkey unlocks all meridianlabs.cloud surfaces for 30 days.</div>
    <div class="controls-row" id="passkeyRow">
      <button class="dock-btn primary in-grow" id="faceIdBtn" type="button">Continue with Face ID</button>
      <a class="dock-btn" id="passkeyLoginLink" href="/login">Device setup</a>
    </div>
    <details id="authRecovery">
      <summary class="sheet-sub">Recovery key</summary>
      <form id="authForm" class="controls-row">
        <input class="field in-grow" id="tokenInput" type="password" autocomplete="off" required aria-label="Recovery key" placeholder="Emergency recovery key&#x2026;">
        <button class="dock-btn" type="submit">Sign In</button>
      </form>
    </details>
    <div class="sheet-sub tx-red" id="authErr"></div>
  </div>
</section>

<div id="appWorkspace" class="hidden">
  <header class="hud-top">
    <div class="brand-cluster">
      <span class="brand-mark"><svg class="brand-glyph" aria-hidden="true" focusable="false"><use href="#sym-meridian"/></svg><span class="brand-orb paused" id="liveDot"></span></span>
      <h1 class="brand-name">Meridian</h1>
      <span class="brand-era">AEI&#x00B7;2400</span>
      <span class="status-whisper" id="parityPill">Parity: unverified</span>
    </div>

    <nav class="lens-bar glass" aria-label="Cloud spatial lenses">
      <button class="lens-btn active" data-lens="home"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-meridian"/></svg>Home</button>
      <button class="lens-btn" data-lens="universe"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-meridian"/></svg>Universe</button>
      <button class="lens-btn" data-lens="flow5d"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-tempo"/></svg>5D Flow</button>
      <button class="lens-btn" data-lens="capabilities"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-conscience"/></svg>Capabilities</button>
      <button class="lens-btn" data-lens="work5d"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-legion"/></svg>5D Work</button>
      <button class="lens-btn" data-lens="sessions"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-otto"/></svg>Sessions</button>
      <button class="lens-btn" data-lens="delivery"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-hermes"/></svg>Delivery</button>
      <button class="lens-btn" data-lens="commerce"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-optimus"/></svg>Commerce</button>
      <button class="lens-btn" data-lens="research"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-io"/></svg>Research &amp; Dreams</button>
      <button class="lens-btn" data-lens="systems"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-genesis"/></svg>Systems</button>
      <button class="lens-btn" data-lens="heartbeats"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-tempo"/></svg>Heartbeats</button>
      <button class="lens-btn" data-lens="subjects"><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-io"/></svg>Subjects</button>
    </nav>

    <div class="hud-right">
      <button class="chip glass" id="wsChip"><span class="chip-dot"></span><span id="wsChipTxt">WS</span></button>
      <button class="chip glass" id="blindChip"><span class="chip-dot"></span><span id="blindChipTxt">0 BLIND</span></button>
      <details class="hud-menu">
        <summary class="chip glass" aria-label="More">&#x22EF;</summary>
        <div class="hud-menu-pop glass">
          <a class="menu-item" href="/registry">AEI-24000 Registry Atlas</a>
          <a class="menu-item" href="/cms">Zero-Deploy Website CMS</a>
          <a class="menu-item" href="/instructions">Instructions Custody</a>
          <a class="menu-item" href="/syncs">Syncs</a>
          <a class="menu-item" href="/issue-audit">Issue investigation</a>
          <button class="menu-item" id="themeBtn" type="button">Theme</button>
          <button class="menu-item" id="logoutBtn" type="button">Sign out</button>
        </div>
      </details>
    </div>
  </header>


  <section class="home glass hidden" id="homeView" aria-label="Founder home" aria-live="polite">
    <div class="home-top">
      <div><div class="command-kicker">Meridian Intelligence / AEI-2500 Founder Command</div><div class="home-hello" id="homeHello">Checking what needs you</div><div class="home-fresh" id="homeFresh">Reading the live feeds&#x2026;</div></div>
      <div><button class="home-ask" id="homeAsk" type="button">Verify fleet delivery</button><div class="home-ask-note" id="homeAskNote">A worker reads the current CI workflow; an independent agent verifies it.</div></div>
    </div>
    <section class="command-2300" aria-label="AEI-2500 command intelligence">
      <div class="command-kicker">AEI-2500 / Live Sovereign Command Deck</div>
      <div class="command-status mono">Serving revision: <span id="homeDeployedRevision" title="Exact deployed source identity">__AEI_RELEASE_IDENTITY__</span></div>
      <h1>One estate. One command.</h1>
      <p id="home2300Status">Connecting to live estate stream&#x2026;</p>
      <div class="home-pulse-strip" aria-label="Live estate pulse telemetry">
        <div class="home-kpi"><strong id="homeKpiSeq">&#x2014;</strong><span>Live Sequence</span></div>
        <div class="home-kpi"><strong id="homeKpiSubjects">&#x2014;</strong><span>Subjects Seen</span></div>
        <div class="home-kpi"><strong id="homeKpiBlind">&#x2014;</strong><span>BLIND Count</span></div>
        <div class="home-kpi"><strong id="homeKpiCaps">&#x2014;</strong><span>Caps Operational</span></div>
        <div class="home-kpi"><strong id="homeKpiSessions">&#x2014;</strong><span>Live Sessions</span></div>
        <div class="home-kpi"><strong id="homeKpiVoiceLat">&#x2014;</strong><span>Voice Latency</span></div>
      </div>
      <div class="command-actions">
        <button class="home-ask" id="home2300Voice" type="button">Speak to Otto</button>
        <button class="home-ask" id="home2300Brief" type="button">Brief me</button>
        <button class="home-ask" id="homeOpenUniverse" type="button">Launch 3D Universe</button>
        <a class="command-link" href="/trace">Trace obligations</a>
        <button class="home-ask" id="home2300Recovery" type="button">Survival &amp; recovery</button>
      </div>
      <div class="home-surfaces" aria-label="Direct estate surfaces">
        <a class="surface-pill" href="/registry"><span>AEI-24000 Registry Atlas</span><span aria-hidden="true">&#x2197;</span></a>
        <a class="surface-pill" href="/cms"><span>Zero-Deploy Website CMS</span><span aria-hidden="true">&#x2197;</span></a>
        <a class="surface-pill" href="/instructions"><span>Instruction Custody</span><span aria-hidden="true">&#x2197;</span></a>
        <a class="surface-pill" href="/issue-audit"><span>Failure Class Audit</span><span aria-hidden="true">&#x2197;</span></a>
        <a class="surface-pill" href="/syncs"><span>Lossless Syncs</span><span aria-hidden="true">&#x2197;</span></a>
      </div>
      <div class="home-conv" aria-label="Live Otto conversational stream">
        <div class="home-conv-head">
          <div class="command-kicker" style="margin:0">Otto / Instant Conversational Stream</div>
          <span class="command-status mono" id="homeConvMetric">Hot audio ready</span>
        </div>
        <div class="home-conv-log" id="homeConvLog">
          <div class="conv-msg otto">Otto is listening on the live estate stream. Tap a command below, press Speak to Otto, or type in the dock.<span class="conv-meta">Zero-teardown barge-in &middot; pipelined Kokoro</span></div>
        </div>
        <div class="home-conv-chips" id="homeConvChips">
          <button class="conv-chip" type="button" data-cmd="brief me">Brief me</button>
          <button class="conv-chip" type="button" data-cmd="what is broken">What is broken?</button>
          <button class="conv-chip" type="button" data-cmd="live sessions">Live sessions</button>
          <button class="conv-chip" type="button" data-cmd="capabilities status">Capabilities &amp; blindness</button>
          <button class="conv-chip" type="button" data-cmd="commerce">Commerce &amp; Concierge</button>
          <button class="conv-chip" type="button" data-cmd="universe">Open 3D Universe</button>
        </div>
      </div>
      <div class="command-axes" id="home2300Axes" aria-label="Seven independent evidence axes"></div>
    </section>
    <div class="home-grid">
      <article class="home-card"><h2>Needs you <span class="home-count" id="homeNeedsN">&#x2014;</span></h2><ul id="homeNeeds"></ul></article>
      <article class="home-card"><h2>Observed failures <span class="home-count" id="homeBrokenN">&#x2014;</span></h2><ul id="homeBroken"></ul></article>
      <article class="home-card"><h2>Recent fleet activity <span class="home-count" id="homeFleetN">&#x2014;</span></h2><ul id="homeFleet"></ul></article>
      <article class="home-card"><h2>Verified fleet answers (24h) <span class="home-count" id="homeLandedN">&#x2014;</span></h2><ul id="homeLanded"></ul></article>
    </div>
    <div class="command-hero"><article class="command-focus"><div class="command-kicker">Structural assurance</div><h2>Estate issue intelligence</h2><div class="command-status" id="homeIssueStatus">BLIND / awaiting verified live intelligence</div><div class="command-metrics"><div class="command-metric"><strong id="homeClassTotal">&#x2014;</strong><span>Registered classes</span></div><div class="command-metric"><strong id="homeClassOpen">&#x2014;</strong><span>Open or unspecified</span></div><div class="command-metric"><strong id="homeIssueTotal">&#x2014;</strong><span>Observed open issues</span></div><div class="command-metric"><strong id="homeIssueDup">&#x2014;</strong><span>Duplicate candidates</span></div></div><a class="command-link" href="/issue-audit">Investigate failure classes and issues <span aria-hidden="true">&#x2197;</span></a></article><article class="command-focus"><div class="command-kicker">Session accountability</div><h2>Agent execution and assurance</h2><div class="command-status" id="homeSessionStatus">UNKNOWN / awaiting verified snapshot</div><div class="command-metrics"><div class="command-metric"><strong id="homeSessionRunning">&#x2014;</strong><span>Recently observed running</span></div><div class="command-metric"><strong id="homeSessionBound">&#x2014;</strong><span>Credential-bound records</span></div><div class="command-metric"><strong id="homeSessionQuad">&#x2014;</strong><span>QUAD-verified records</span></div><div class="command-metric"><strong id="homeSessionUnknown">&#x2014;</strong><span>Unknown / stale</span></div></div><button class="home-ask" id="homeSessionsOpen" type="button">Open session accountability</button><button class="home-ask" id="homeResearch" type="button">Research &amp; Dreams</button></article></div>
    <details class="command-focus"><summary class="home-fold-summary">Deep Diagnostics: Release Pointers, 13-Discipline ML Portfolio &amp; Survival Bounds (click to inspect)</summary>
      <div style="display:grid;gap:var(--ui-space-4);margin-top:var(--ui-space-3)">
        <div><div class="command-kicker">Release custody / Founder worker</div><h2>Six revision pointers</h2><ul id="homeReleasePointers"><li>UNKNOWN / awaiting sequenced evidence</li></ul></div>
        <div><div class="command-kicker">Estate-wide machine learning</div><h2>Learning portfolio (all 13 disciplines)</h2><div class="command-status" id="homeMlStatus">Awaiting authenticated live evidence</div><details><summary>Discipline and component coverage</summary><ul id="homeMlRows"></ul></details><button class="home-ask" id="homeMlEvaluate" type="button">Evaluate historical CI evidence</button><pre class="raw" id="homeMlResult" aria-live="polite">No evaluation requested.</pre></div>
        <div><div class="command-kicker">Production survivability</div><h2>Continuity and recovery margin</h2><div class="command-status" id="homeSurvivalStatus">UNKNOWN / no control evidence read</div><button class="home-ask" id="homeSurvivalRead" type="button">Read current control evidence</button><details><summary>Fault domains, placement and survival bounds</summary><pre class="raw" id="homeSurvivalResult">No evaluation requested.</pre></details></div>
      </div>
    </details>
    <div class="home-foot">Counts describe the observed sources, not complete estate certification. Open the 3D Universe or engineering views for atomic evidence.</div>
  </section>

  <section class="kpi-halo" aria-label="Live Cloud Telemetry">
    <div class="halo-card glass" id="haloParity">
      <div class="halo-k"><span><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-conscience"/></svg>Cloud DO Parity</span><span class="mono" id="haloFps">60 fps</span></div>
      <div class="halo-v good" id="haloSeq">#0</div>
      <div class="halo-sub mono" id="haloHash">sha256: &#x2014;</div>
    </div>
    <div class="halo-card glass" id="halo5d">
      <div class="halo-k"><span><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-beast"/></svg>5D Committed / Know</span><span class="mono">#8415</span></div>
      <div class="halo-v need" id="halo5dV">0 / 0</div>
      <div class="halo-sub" id="halo5dS">Capture &#x2260; Commitment &#x2260; Effect</div>
    </div>
    <div class="halo-card glass" id="haloCaps">
      <div class="halo-k"><span><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-optimus"/></svg>Capability Yield (05&#x2013;06)</span><span class="mono">01&#x2192;06</span></div>
      <div class="halo-v stale" id="haloCapsV">0 / 0</div>
      <div class="halo-sub" id="haloCapsS">Declared &#x2260; Operational</div>
    </div>
  </section>

  <div class="ticker-wrap glass" id="tickerWrap">
    <div class="ticker-head"><span><svg class="sym" aria-hidden="true" focusable="false"><use href="#sym-tempo"/></svg>CLOUD LIVE SPINE</span><span id="utcClock">UTC</span></div>
    <div class="ticker-rows" id="tickerRows">
      <div class="ticker-row">Zone: zone-b-cloudflare-edge</div>
      <div class="ticker-row" id="tickerCross">Cross-surface: checking&#x2026;</div>
    </div>
  </div>

  <div class="voice-stage">
    <div class="voice-halo-text glass mono" id="voiceHalo"></div>
    <div class="voice-dock glass" id="voiceDock">
      <button class="orb-btn" id="voiceBtn" aria-label="Voice Command Core" aria-pressed="false">
        <canvas id="voiceOrb" width="92" height="92"></canvas>
      </button>
      <div class="voice-mid">
        <input class="voice-input" id="cmdInput" autocomplete="off" enterkeyhint="go" aria-label="Speak or type command" placeholder="Ask, or say &#x201C;brief me&#x201D;">
        <button class="voice-state unknown" id="voiceState" type="button" aria-label="Change voice">Kokoro</button>
      </div>
      <button class="dock-btn primary" id="briefBtn" type="button">Brief</button>
      <button class="dock-btn" id="refreshBtn" type="button">Sync</button>
    </div>
  </div>

  <div class="cam-dock glass" aria-label="Camera controls">
    <button class="cam-btn" id="camIso">Orbit</button>
    <button class="cam-btn" id="camTop">Zenith</button>
    <button class="cam-btn danger" id="camBlind">BLIND</button>
    <button class="cam-btn" id="camReset">Reset</button>
  </div>
</div>

<div class="sheet-bg" id="sheetBg"></div>
<aside class="sheet glass" id="sheet" aria-label="Executive Cloud Lens Sheet">
  <div class="sheet-head">
    <div>
      <h2 class="sheet-title" id="sheetTitle">Inspector</h2>
      <div class="sheet-sub mono" id="sheetSub">&#x2014;</div>
    </div>
    <button class="dock-btn" id="sheetClose" type="button">Close (Esc)</button>
  </div>
  <div class="sheet-body">
    <section class="sheet-pane" id="view-research" aria-label="Research and Dreams">
      <div class="banner blind" id="researchBanner" role="status">BLIND: awaiting authenticated snapshot.</div>
      <div class="s-card"><div class="s-k">Founder interventions</div><p class="s-sub">Coaching and consultant execution require certified scoped authority and agent-consumption receipts. No simulated acknowledgements.</p></div>
      <div class="s-grid-2" id="researchGrid"></div>
      <div class="s-card"><div class="s-k">Canonical research obligations</div><p class="s-sub">Source links only; not current completion statuses.</p><ul class="research-records"><li><a href="https://github.com/chidionyema/idp/issues/8777">Dream / VIP</a></li><li><a href="https://github.com/chidionyema/idp/issues/8844">Behavioural twins</a></li><li><a href="https://github.com/chidionyema/idp/issues/7908">Structural transfer</a></li><li><a href="https://github.com/chidionyema/idp/issues/8818">Collective learning</a></li><li><a href="https://github.com/chidionyema/idp/issues/7495">Consultant</a></li><li><a href="https://github.com/chidionyema/idp/issues/7471">Consultation</a></li><li><a href="https://github.com/chidionyema/estate-graph/issues/11">Memory Observatory</a></li><li><a href="https://github.com/chidionyema/idp/issues/8414">Adaptive cognition</a></li><li><a href="https://github.com/chidionyema/idp/issues/7799">Cadence</a></li><li><a href="https://github.com/chidionyema/idp/issues/8415">Intent conservation</a></li></ul></div>
    </section>
    <section class="sheet-pane" id="view-work5d">
      <div class="banner" id="attCrossBanner">Cross-surface attention (&#x00B1;15m window): checking&#x2026;</div>
      <div class="s-grid-2">
        <div class="s-card">
          <div class="s-k">Capture Stream (Uncommitted) <span class="pill blind" id="capFeedPill">BLIND</span></div>
          <div class="s-sub" id="capFeedMsg">Capture &#x2260; Commitment</div>
          <div class="tbl-wrap"><table><thead><tr><th>Capture</th><th>Age</th><th>Summary</th></tr></thead><tbody id="captureBody"></tbody></table></div>
        </div>
        <div class="s-card">
          <div class="s-k">Committed Obligations &amp; Lanes <span class="pill run" id="commOblPill">0</span></div>
          <div class="tbl-wrap"><table><thead><tr><th>Key</th><th>State</th><th>Objective</th></tr></thead><tbody id="committedBody"></tbody></table></div>
        </div>
        <div class="s-card">
          <div class="s-k">Knowledge &amp; Rulings (Zero Exec Authority) <span class="pill stale" id="knowPill">0</span></div>
          <div class="tbl-wrap"><table><thead><tr><th>Artifact</th><th>Auth</th><th>Summary</th></tr></thead><tbody id="knowledgeBody"></tbody></table></div>
        </div>
        <div class="s-card">
          <div class="s-k">Verified Operational Effects <span class="pill good" id="verEffPill">0</span></div>
          <div class="tbl-wrap"><table><thead><tr><th>Key</th><th>Evidence</th><th>Effect</th></tr></thead><tbody id="verifiedBody"></tbody></table></div>
        </div>
      </div>
    </section>

    <section class="sheet-pane" id="view-sessions">
      <div class="controls-row">
        <span class="pill blind mono" id="sessStatusBadge">session: NONE</span>
        <input class="field in-lg" id="ingestTokenInput" type="password" autocomplete="off" aria-label="LIVE_STATE_INGEST_TOKEN" placeholder="LIVE_STATE_INGEST_TOKEN (start / steer)">
      </div>
      <div class="controls-row">
        <input class="field in-sm" id="sessAgent" aria-label="Agent name" value="antigravity" placeholder="Agent">
        <input class="field in-sm" id="sessModel" aria-label="Model name" value="default" placeholder="Model">
        <input class="field in-sm" id="sessAuthority" aria-label="Authority scope" value="founder-edge" placeholder="Authority">
        <input class="field in-grow" id="sessMission" aria-label="Session mission" placeholder="Mission objective&#x2026;">
        <button class="dock-btn primary" id="startSessionBtn" type="button">Start Live Session</button>
      </div>
      <div class="controls-row">
        <input class="field in-lg" id="sessIdInput" aria-label="Session ID to attach" placeholder="Session ID (click a row or paste)&#x2026;">
        <button class="dock-btn" id="attachSessionBtn" type="button">Attach WS</button>
        <input class="field in-grow" id="steerInput" aria-label="Steer message" placeholder="Steer agent mid-flight&#x2026;">
        <button class="dock-btn" id="steerBtn" type="button">Steer</button>
        <button class="dock-btn danger" id="interruptBtn" type="button">Interrupt</button>
        <button class="dock-btn" id="resumeBtn" type="button">Resume</button>
      </div>
      <div class="sheet-sub mono" id="sessNotice"></div>
      <div class="banner blind" id="sessAssurance">UNCERTIFIED / awaiting authenticated session evidence</div>
      <div class="tbl-wrap">
        <table><thead><tr><th>Session ID</th><th>Agent / Model</th><th>Observed state</th><th>Identity / sequence</th><th>Authority</th></tr></thead><tbody id="sessListBody"></tbody></table>
      </div>
      <div class="s-card">
        <div class="s-k">Selected session execution accounting</div><div class="s-sub" id="sessAccountStatus">Select a session to read sealed receipts. No accounting evidence yet.</div><div class="s-grid" id="sessAccountMetrics"></div><button class="dock-btn" id="sessAccountRead" type="button">Read selected account</button><details><summary>Accounting receipt evidence</summary><pre class="raw" id="sessAccountRaw">UNKNOWN</pre></details>
      </div><div class="s-card"><div class="s-k">Session-to-learning and infrastructure lineage</div><div class="s-sub" id="sessLineageStatus">No authenticated lineage readback yet.</div><button class="dock-btn" id="sessLineageRead" type="button">Verify evidence lineage</button><div class="tbl-wrap"><table><thead><tr><th>Evidence subject</th><th>Session</th><th>Attribution</th></tr></thead><tbody id="sessLineageBody"></tbody></table></div><details><summary>Control receipt</summary><pre class="raw" id="sessLineageRaw">UNKNOWN</pre></details>
      </div><div class="s-card"><div class="s-k">Attached AgentSessionDO Live Stream (WebSocket)</div>
        <div class="tbl-wrap"><table><thead><tr><th>UTC</th><th>Seq</th><th>Kind</th><th>Actor</th><th>Payload</th></tr></thead><tbody id="sessEventBody"></tbody></table></div>
      </div>
      <div class="s-card">
        <div class="s-k">Legion Muster &amp; Formations <span class="pill blind" id="legionFleetPill">BLIND</span></div>
        <div class="s-grid" id="legionKv"></div>
        <div class="tbl-wrap"><table><thead><tr><th>Key</th><th>Status</th><th>Detail</th></tr></thead><tbody id="legionBody"></tbody></table></div>
      </div>
    </section>

    <section class="sheet-pane" id="view-delivery">
      <div class="banner blind" id="dlvCertBanner">Delivery Artery Certification: UNCERTIFIED (awaiting live 7/7 compulsory acceptance receipt)</div>
      <div class="controls-row">
        <span class="pill blind mono" id="dlvVerdictPill">UNCERTIFIED</span>
        <span class="pill stale mono" id="dlvYieldPill">0 / 0 Verified Yield</span>
        <span class="pill run mono" id="dlvTransportPill">0 Transport-ACK Only</span>
        <button class="dock-btn" id="dlvRefreshBtn" type="button">Refresh Delivery Artery</button>
      </div>
      <div class="s-card">
        <div class="s-k">6-Stage Delivery Pipeline (Transport ACK &#x2260; Delivery &#x2260; Operational Yield)</div>
        <div class="s-grid" id="dlvStageGrid"></div>
      </div>
      <div class="s-card">
        <div class="s-k">Compulsory 7-Test Acceptance Matrix (SYNAPSE #7481 / #8133)</div>
        <div class="tbl-wrap"><table><thead><tr><th>Test</th><th>Verdict</th><th>Receipt SHA-256</th><th>Detail</th></tr></thead><tbody id="dlvCertBody"></tbody></table></div>
      </div>
      <div class="s-card">
        <div class="s-k">Live Obligations (Click row for 6-Stage SHA-256 Chain)</div>
        <div class="tbl-wrap"><table><thead><tr><th>Obligation</th><th>Stage (0&#x2192;5)</th><th>Producer &#x2192; Consumer &#x2192; Verifier</th><th>Epoch / Failover / Dedup</th><th>Yield</th></tr></thead><tbody id="dlvOblBody"></tbody></table></div>
      </div>
      <div class="s-card">
        <div class="s-k">Admitted &amp; Revoked Providers (Universal Admission Contract)</div>
        <div class="tbl-wrap"><table><thead><tr><th>Provider</th><th>Status</th><th>Transport</th><th>Authority</th><th>Capabilities</th></tr></thead><tbody id="dlvProvBody"></tbody></table></div>
      </div>
    </section>

    <section class="sheet-pane" id="view-commerce">
      <div class="banner blind" id="commerceBanner">Checking concierge:{eval,money,agent}&#x2026;</div>
      <div class="s-grid" id="commerceCards"></div>
    </section>

    <section class="sheet-pane" id="view-systems">
      <div class="banner" id="systemsBanner">Sovereign 9-Subsystem Cloud Fold (Chronos, Beast, Otto, DOF, FLOW, Penny, Legion/Battalion, Intercloud, Optimus) &#x2014; unbridged producers stay honestly BLIND.</div>
      <div class="s-grid" id="systemsGrid"></div>
    </section>

    <section class="sheet-pane" id="view-heartbeats">
      <div class="banner" id="hbBanner">Universal Estate Heartbeats &#x00b7; Tempo Liveness &amp; Authority (U0/U1/U2) &#x00b7; Kimi SET-01 Receipt Illumination &#x00b7; AEI-2300 7-Axis Atomic Depth</div>
      <div class="controls-row">
        <span class="pill good mono" id="hbIllumPill">0 ILLUMINATED</span>
        <span class="pill need mono" id="hbProvPill">0 PROVISIONAL</span>
        <span class="pill stale mono" id="hbStalePill">0 STALE</span>
        <span class="pill red mono" id="hbAnomPill">0 ANOMALY</span>
        <span class="pill blind mono" id="hbBlindPill">0 BLIND</span>
        <span class="pill good mono" id="hbChainPill">chain: checking</span>
        <span class="pill need mono" id="hbLearningPill">ML evidence: unknown</span><span class="pill need mono" id="hbInfraLearningPill">Infrastructure ML: unknown</span>
        <button class="dock-btn" id="hbRefreshBtn" type="button">Refresh Beats</button>
      </div>
      <div class="tbl-wrap">
        <table>
          <thead><tr><th>Pulse</th><th>Entity</th><th>Tempo Liveness</th><th>Lightbulb (SET-01)</th><th>Auth</th><th>Age / TTL</th><th>Atoms</th><th>Learned cadence</th><th>Source</th></tr></thead>
          <tbody id="hbBody"></tbody>
        </table>
      </div>
      <div class="s-card" id="hbAtomCard">
        <div class="s-k">Atomic Inspector (7 AEI-2300 Axes + Tempo SHA-256 Hash Chain) <span class="pill blind mono" id="hbAtomPill">select an entity</span></div>
        <pre class="raw" id="hbAtomPre">Click any estate entity above to inspect its full molecular heartbeat chain, Tempo hash parity, Kimi SET-01 receipt, causality, authority fold, and cost.</pre>
      </div>
    </section>

    <section class="sheet-pane" id="view-subjects">
      <div class="controls-row">
        <input class="field in-md" id="subjSearch" aria-label="Filter subjects" placeholder="Filter key, source, status&#x2026;">
        <select class="field in-auto" id="subjStatus" aria-label="Filter subject status">
          <option value="">All statuses</option>
          <option value="DIRECT">DIRECT</option>
          <option value="ALLOCATED">ALLOCATED</option>
          <option value="ESTIMATED">ESTIMATED</option>
          <option value="BLIND">BLIND</option>
        </select>
        <button class="dock-btn" id="subjReset" type="button">Reset</button>
      </div>
      <div class="tbl-wrap"><table><thead><tr><th>Key</th><th>Status</th><th>Value / Reason</th><th>Source</th><th>Age</th><th>Seq</th></tr></thead><tbody id="subjBody"></tbody></table></div>
    </section>

    <section class="sheet-pane" id="view-inspector">
      <pre class="raw" id="inspectorPre"></pre>
    </section>
  </div>
</aside>

<script>
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const THEME = {};
function refreshTheme() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ['--canvas','--s1','--s2','--bd','--bd2','--tx','--tx2','--txm','--ac','--good-ink','--need-ink','--red-ink','--stale-ink','--blind-ink']) {
    THEME[k] = cs.getPropertyValue(k).trim();
  }
}
try { const t = localStorage.getItem('aei_edge_theme'); if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t); } catch (_) {}
refreshTheme();

const S = {
  mode: 'universe',
  snap: null,
  f5d: null,
  verified: false,
  computedHash: '',
  wsAlive: false,
  pulses: [],
  hitBoxes: [],
  hoveredId: null,
  selectedId: null,
  voiceState: 'idle',
  lastMsgTs: 0,
  stars: Array.from({ length: 120 }, (_, i) => ({
    x: (Math.sin(i * 127.1) * 0.5) * 2000,
    y: (Math.cos(i * 311.7) * 0.5) * 1100,
    z: (Math.sin(i * 74.7) * 0.5) * 1600,
    r: 0.7 + (i % 3) * 0.4,
    p: i * 0.61,
  })),
};

const cam = {
  yaw: -0.3, pitch: 0.32, zoom: 1.0, tx: 0, ty: 0,
  tYaw: -0.3, tPitch: 0.32, tZoom: 1.0, tTx: 0, tTy: 0,
  dragging: false, moved: false, lx: 0, ly: 0,
  autoOrbit: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
};

function fmtUtc(ms) { return (!ms || !Number.isFinite(Number(ms))) ? '\\u2014' : new Date(Number(ms)).toISOString().replace('T', ' ').slice(11, 19) + 'Z'; }
function fmtAge(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return 'blind';
  const d = Math.max(0, Math.floor((Date.now() - Number(ms)) / 1000));
  return d < 60 ? (d + 's') : (d < 3600 ? (Math.floor(d / 60) + 'm') : (Math.floor(d / 3600) + 'h'));
}
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
async function computeHash(snap) {
  const body = canonical({ schema: snap.schema, seq: snap.seq, subjects: snap.subjects });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function capName(id) { const tail = String(id || '').split('/').pop() || String(id || ''); return tail.split(/[-_.]+/).filter(Boolean).join(' ') || tail; }
function kindOf(k) { const i = k.indexOf(':'); return i >= 0 ? k.slice(0, i) : 'other'; }
function subjOf(k) { const i = k.indexOf(':'); return i >= 0 ? k.slice(i + 1) : k; }
function stCol(st) {
  if (st === 'DIRECT' || st === 'OPERATIONAL' || st === 'YIELDING' || st === 'PASS') return THEME['--good-ink'];
  if (st === 'BLIND' || st === 'FAIL') return THEME['--red-ink'];
  if (st === 'STALE' || st === 'KNOWLEDGE') return THEME['--stale-ink'];
  return THEME['--need-ink'];
}
function stCls(st) {
  if (st === 'DIRECT' || st === 'OPERATIONAL' || st === 'YIELDING' || st === 'PASS') return 'good';
  if (st === 'BLIND' || st === 'FAIL') return 'red';
  if (st === 'STALE' || st === 'KNOWLEDGE') return 'stale';
  if (st === 'VERIFIED' || st === 'CONNECTED') return 'run';
  return 'need';
}

/* ---- PURE 5D PROJECTION OVER EstateLiveStateDO SNAPSHOT (mirrors src/founder-5d.mjs) ---- */
const CAP_STAGES = [
  { num: 1, code: '01', label: 'Discovered' },
  { num: 2, code: '02', label: 'Constructed' },
  { num: 3, code: '03', label: 'Verified' },
  { num: 4, code: '04', label: 'Connected' },
  { num: 5, code: '05', label: 'Operational' },
  { num: 6, code: '06', label: 'Yielding' },
];
const CAPTURE_KINDS = new Set(['instruction', 'founder-capture', 'capture']);
const COMMITTED_KINDS = new Set(['obligation', 'plan', 'subgoal', 'legion-lane', 'agent-session']);
const KNOWLEDGE_KINDS = new Set(['knowledge', 'ruling', 'decision', 'hypothesis', 'study', 'research', 'experiment', 'critique']);
const COMMITTED_STATES = new Set(['committed', 'planned', 'executing', 'started', 'blocked', 'running', 'interrupted', 'active']);
const VERIFIED_STATES = new Set(['verified', 'verified_effect', 'done', 'completed', 'passed']);
const SUPERSEDED_STATES = new Set(['superseded', 'amended', 'cancelled', 'aborted', 'closed']);

function classifyCap(key, rec, all) {
  const val = (rec && typeof rec.value === 'object' && rec.value) || {};
  const health = String(val.health ?? '').toLowerCase().trim();
  const hasEv = typeof rec?.evidence === 'string' && rec.evidence.trim().length > 0 && !rec.evidence.startsWith('registry:');
  const proven = hasEv || Boolean(val.evidence || val.proof_sha || val.verified_sha);
  const id = subjOf(key);
  const hasTel = Object.entries(all).some(([k, v]) => k !== key && !k.startsWith('capability') && v && v.status !== 'BLIND' && (k.includes(id) || (typeof v.source === 'string' && v.source.includes(id))));
  const declOnly = !proven && !hasTel && (health === '' || health === 'declared' || health === 'unverified' || health === 'unknown');
  let st = CAP_STAGES[0];
  if (rec?.status === 'BLIND') st = CAP_STAGES[0];
  else if ((val.yielding === true || health === 'yielding') && (proven || hasTel)) st = CAP_STAGES[5];
  else if ((health === 'operational' || health === 'live' || health === 'healthy' || health === 'active' || hasTel) && (proven || hasTel)) st = CAP_STAGES[4];
  else if (health === 'connected' || (Boolean(val.runtime || val.route) && !declOnly)) st = CAP_STAGES[3];
  else if (health === 'verified' || health === 'tested' || health === 'passing' || val.verified === true || proven) st = CAP_STAGES[2];
  else if (val.kind || val.plane || val.owner) st = CAP_STAGES[1];
  return { key, id, stage_num: st.num, stage_code: st.code, stage_label: st.label, declared_only: declOnly, do_status: rec?.status || 'BLIND', summary: val.summary || rec?.reason || '' };
}

function project5D(snap, now) {
  const subjects = (snap && snap.subjects) || {};
  const entries = Object.entries(subjects).sort(([a], [b]) => (a < b ? -1 : 1));
  const captureOnly = [], committed = [], verifiedEffects = [], knowledge = [], capItems = [], legionRows = [];
  const activeSurfaces = new Set();
  const concierge = { eval: null, money: null, agent: null };
  let legionFleet = null, captureSeen = false, declOnlyN = 0;

  for (const [key, rec] of entries) {
    if (!rec || typeof rec !== 'object') continue;
    const k = kindOf(key), val = (rec.value && typeof rec.value === 'object' && !Array.isArray(rec.value)) ? rec.value : {};
    const title = String(val.title ?? val.mission ?? val.summary ?? subjOf(key)).slice(0, 120);
    const item = { key, kind: k, subject: subjOf(key), status: rec.status || 'BLIND', ts: rec.ts || null, evidence: rec.evidence || null, title, value: rec.value ?? null, state: val.commitment_state ?? val.state ?? val.status ?? null };
    if (k === 'capability') { const c = classifyCap(key, rec, subjects); capItems.push(c); if (c.declared_only) declOnlyN++; continue; }
    if (k === 'capability-registry') continue;
    if (k === 'concierge') { const s = subjOf(key); if (s === 'eval' || s === 'money' || s === 'agent') concierge[s] = rec; }
    if (key === 'legion-muster:fleet') legionFleet = rec;
    else if (k.startsWith('legion-')) legionRows.push(item);

    if (rec.status !== 'BLIND' && typeof rec.ts === 'number' && Math.abs(now - rec.ts) <= 900000) {
      activeSurfaces.add(k === 'agent-session' ? ('session:' + String(val.agent || 'do').toLowerCase()) : (k.startsWith('legion') ? 'legion' : k));
    }

    const ea = String(val.execution_authority ?? '').toLowerCase().trim();
    if (ea === 'none' || ea === 'advisory' || (KNOWLEDGE_KINDS.has(k) && ea !== 'authorized')) {
      knowledge.push({ ...item, auth: ea || 'none' });
      if (ea === 'none' || KNOWLEDGE_KINDS.has(k)) continue;
    }
    const cs = String(item.state ?? '').toLowerCase().trim();
    if (CAPTURE_KINDS.has(k)) {
      captureSeen = true;
      if (SUPERSEDED_STATES.has(cs) || val.superseded_by) continue;
      if (VERIFIED_STATES.has(cs) && rec.status === 'DIRECT' && item.evidence) verifiedEffects.push(item);
      else if (COMMITTED_STATES.has(cs)) committed.push(item);
      else captureOnly.push(item);
      continue;
    }
    if (COMMITTED_KINDS.has(k) && !SUPERSEDED_STATES.has(cs) && rec.status !== 'BLIND') committed.push(item);
    if (rec.status === 'DIRECT' && typeof rec.evidence === 'string' && rec.evidence.trim() && !rec.evidence.startsWith('registry:')) verifiedEffects.push(item);
  }
  const opY = capItems.filter(c => c.stage_num >= 5).length;
  return {
    captureSeen, captureOnly, committed, verifiedEffects, knowledge,
    activeSurfaces: [...activeSurfaces].sort(),
    capItems, declOnlyN, opY,
    concierge,
    commerceLive: ['eval', 'money', 'agent'].filter(s => concierge[s] && concierge[s].status !== 'BLIND').length,
    legionFleet, legionRows,
  };
}

/* ---- 3D SCENE BUILDER ---- */
function buildScene() {
  const f = S.f5d, snap = S.snap;
  if (!f || !snap) return { nodes: [], edges: [], rings: ['0 \\u00b7 Sessions', '1 \\u00b7 Authority', '2 \\u00b7 Capabilities', '3 \\u00b7 Telemetry', '4 \\u00b7 Cloud Edge'] };

  if (S.mode === 'flow5d') {
    const nodes = [
      { id: 'f_cap', label: 'Capture (' + (f.captureSeen ? f.captureOnly.length : 'BLIND') + ')', layer: 0, x: -260, y: 95, z: 80, r: 19, status: f.captureSeen ? 'ESTIMATED' : 'BLIND' },
      { id: 'f_comm', label: 'Committed (' + f.committed.length + ')', layer: 1, x: 0, y: 10, z: 0, r: 16, status: f.committed.length ? 'DIRECT' : 'ESTIMATED' },
      { id: 'f_ver', label: 'Verified Effects (' + f.verifiedEffects.length + ')', layer: 2, x: 260, y: -90, z: -80, r: 18, status: f.verifiedEffects.length ? 'DIRECT' : 'ESTIMATED' },
      { id: 'f_know', label: 'Knowledge Zero-Exec (' + f.knowledge.length + ')', layer: 2, x: -160, y: -115, z: -70, r: 15, status: 'KNOWLEDGE' },
    ];
    return {
      nodes,
      edges: [{ from: 'f_cap', to: 'f_comm' }, { from: 'f_cap', to: 'f_know' }, { from: 'f_comm', to: 'f_ver' }],
      rings: ['Capture (Uncommitted)', 'Commitment Gate', 'Verified Effects & Knowledge'],
    };
  }

  if (S.mode === 'capabilities') {
    const byS = [0, 1, 2, 3, 4, 5].map(() => []);
    for (const c of f.capItems.slice(0, 24)) byS[Math.max(0, Math.min(5, c.stage_num - 1))].push(c);
    const nodes = [], edges = [];
    byS.forEach((arr, si) => {
      const rad = 300 - si * 44, y = (2.5 - si) * 42;
      arr.forEach((c, i) => {
        const a = (i / Math.max(1, arr.length)) * Math.PI * 2 + si * 0.6;
        nodes.push({ id: c.key, label: capName(c.id), layer: si, x: Math.cos(a) * rad, y, z: Math.sin(a) * rad * 0.72, r: 9 + si * 1.2, status: c.do_status === 'BLIND' ? 'BLIND' : (si >= 4 ? 'DIRECT' : (si >= 2 ? 'ESTIMATED' : 'KNOWLEDGE')) });
      });
    });
    nodes.push({ id: 'cap_apex', label: 'Operational ' + f.opY + '/' + f.capItems.length, layer: 5, x: 0, y: -115, z: 0, r: 15, status: f.opY ? 'DIRECT' : 'ESTIMATED' });
    for (const n of nodes) if (n.id !== 'cap_apex' && n.layer >= 3) edges.push({ from: n.id, to: 'cap_apex' });
    return { nodes, edges, rings: ['01 Discovered', '02 Constructed', '03 Verified', '04 Connected', '05 Operational', '06 Yielding'] };
  }

  const subjects = snap.subjects || {};
  const byKind = new Map();
  for (const [k, v] of Object.entries(subjects)) {
    const kind = kindOf(k);
    if (!byKind.has(kind)) byKind.set(kind, []);
    byKind.get(kind).push([k, v]);
  }
  const layerFor = (k) => (k === 'agent-session' || k === 'instruction' || k === 'knowledge' || k === 'ruling') ? 0
    : (k.startsWith('legion') || k.includes('solomon') || k.includes('authority')) ? 1
    : (k.includes('capability') || k.includes('gate')) ? 2
    : (k === 'concierge' || k.includes('optimus') || k.includes('nats') || k.includes('host')) ? 3 : 4;
  const byL = [0, 1, 2, 3, 4].map(() => []);
  for (const [kind, list] of byKind.entries()) {
    const blindN = list.filter(([, v]) => v.status === 'BLIND').length;
    const directN = list.filter(([, v]) => v.status === 'DIRECT').length;
    const declOnly = kind === 'capability' && f.declOnlyN === list.length && list.length > 0;
    const status = blindN === list.length ? 'BLIND' : ((blindN > 0 || declOnly) ? 'ESTIMATED' : 'DIRECT');
    byL[layerFor(kind)].push({ id: 'k_' + kind, kind, label: kind + ' ' + directN + '/' + list.length + ' seen', layer: layerFor(kind), status, atoms: list.length, keys: list.map(([x]) => x) });
  }
  byL[4].push({ id: 'edge_do', kind: 'estate-live-state', label: 'live.meridianlabs.cloud DO', layer: 4, status: S.verified ? 'DIRECT' : 'BLIND', atoms: Object.keys(subjects).length, keys: [] });
  const nodes = [], edges = [];
  byL.forEach((arr, l) => {
    const rad = 280 - Math.abs(l - 2) * 28, y = (2 - l) * 64;
    arr.forEach((n, i) => {
      const a = arr.length === 1 ? 0 : (i / arr.length) * Math.PI * 2 + l * 0.5 - 0.7;
      nodes.push({ ...n, x: arr.length === 1 ? 0 : Math.cos(a) * rad, y, z: arr.length === 1 ? 0 : Math.sin(a) * rad * 0.72, r: 9 + Math.min(8, Math.log2(1 + n.atoms) * 1.4) });
    });
  });
  for (const n of nodes) if (n.id !== 'edge_do') edges.push({ from: n.id, to: 'edge_do' });
  return { nodes, edges, rings: ['0 \\u00b7 Sessions & 5D', '1 \\u00b7 Authority & Legion', '2 \\u00b7 Capabilities (01-06)', '3 \\u00b7 Commerce & Telemetry', '4 \\u00b7 Cloud Edge DO'] };
}

const VIEW = { cx: null, cy: null };
function viewFrame(w, h) {
  const bar = document.querySelector('.lens-bar'), dock = document.querySelector('.voice-stage');
  const top = bar ? Math.ceil(bar.getBoundingClientRect().bottom) + 10 : 78;
  const bottom = dock ? Math.floor(dock.getBoundingClientRect().top) - 10 : h - 104;
  const minX = w < 1080 ? 10 : 268, maxX = w - 10;
  VIEW.cy = Math.round((top + bottom) / 2);
  VIEW.cx = w < 1080 ? Math.round(w / 2) : null;
  return { minX, maxX, minY: top, maxY: bottom };
}
function project3D(x, y, z, w, h) {
  const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  const x1 = (x - cam.tx) * cy - z * sy, z1 = (x - cam.tx) * sy + z * cy;
  const y2 = (y - cam.ty) * cp - z1 * sp, z2 = (y - cam.ty) * sp + z1 * cp;
  const scale = (840 * cam.zoom * Math.min(1.1, Math.max(0.65, w / 1200))) / Math.max(240, 900 + z2);
  return { sx: (VIEW.cx === null ? w * 0.52 : VIEW.cx) + x1 * scale, sy: (VIEW.cy === null ? h * 0.47 : VIEW.cy) + y2 * scale, scale, depth: z2 };
}

let fpsN = 0, fpsTs = performance.now();
function renderUniverse(now) {
  const cv = $('universe');
  const dpr = Math.min(2, window.devicePixelRatio || 1), w = window.innerWidth, h = window.innerHeight;
  if (cv.width !== Math.floor(w * dpr) || cv.height !== Math.floor(h * dpr)) { cv.width = Math.floor(w * dpr); cv.height = Math.floor(h * dpr); }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  if (cam.autoOrbit && !cam.dragging && !S.hoveredId && S.wsAlive) cam.tYaw += 0.0005;
  cam.yaw += (cam.tYaw - cam.yaw) * 0.09; cam.pitch += (cam.tPitch - cam.pitch) * 0.09;
  cam.zoom += (cam.tZoom - cam.zoom) * 0.09; cam.tx += (cam.tTx - cam.tx) * 0.09; cam.ty += (cam.tTy - cam.ty) * 0.09;

  ctx.fillStyle = THEME['--txm'];
  for (const st of S.stars) {
    const p = project3D(st.x, st.y, st.z, w, h);
    if (p.sx < -10 || p.sx > w + 10 || p.sy < -10 || p.sy > h + 10) continue;
    ctx.globalAlpha = Math.max(0.05, Math.min(0.24, (0.14 + 0.07 * Math.sin(now * 0.001 + st.p)) * p.scale));
    ctx.beginPath(); ctx.arc(p.sx, p.sy, st.r * Math.min(1.4, p.scale), 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = 1;

  // Home is cards only: the universe never draws through them (founder screenshot 4, 2026-12-04).
  if (S.lens === 'home') {
    S.hitBoxes = [];
    window.__AEI_LAYOUT__ = { lens: 'home', placed: 0, dropped: 0, overlaps: 0, offFrame: 0 };
    renderVoiceOrb(now);
    requestAnimationFrame(renderUniverse);
    return;
  }
  const frame = viewFrame(w, h);
  const scene = buildScene();
  const byId = new Map(scene.nodes.map(n => [n.id, n]));
  const rCount = scene.rings.length;
  const captions = [];
  for (let l = 0; l < rCount; l++) {
    const rad = S.mode === 'capabilities' ? (300 - l * 44) : (280 - Math.abs(l - 2) * 28);
    const y = S.mode === 'capabilities' ? ((2.5 - l) * 42) : (S.mode === 'flow5d' ? ((1 - l) * 95) : ((2 - l) * 64));
    ctx.beginPath();
    for (let s = 0; s <= 56; s++) {
      const a = (s / 56) * Math.PI * 2;
      const p = project3D(Math.cos(a) * rad, y, Math.sin(a) * rad * 0.72, w, h);
      if (s === 0) ctx.moveTo(p.sx, p.sy); else ctx.lineTo(p.sx, p.sy);
    }
    ctx.strokeStyle = l === rCount - 1 ? THEME['--ac'] : THEME['--bd2'];
    ctx.globalAlpha = l === rCount - 1 ? 0.3 : 0.2;
    ctx.stroke();
    const lp = project3D(-rad - 24, y, 0, w, h);
    ctx.font = '600 10.5px ui-monospace, Menlo, monospace';
    const cw = ctx.measureText(scene.rings[l]).width + 4;
    captions.push({ key: 'ring' + l, text: scene.rings[l], fixed: true, ax: Math.max(frame.minX, lp.sx - cw), ay: lp.sy - 8, w: cw, h: 14, prio: -1 });
  }
  ctx.globalAlpha = 1;

  for (const e of scene.edges) {
    const a = byId.get(e.from), b = byId.get(e.to); if (!a || !b) continue;
    const pa = project3D(a.x, a.y, a.z, w, h), pb = project3D(b.x, b.y, b.z, w, h);
    const pm = project3D((a.x + b.x) * 0.5, (a.y + b.y) * 0.5 - 22, (a.z + b.z) * 0.5, w, h);
    ctx.beginPath(); ctx.moveTo(pa.sx, pa.sy); ctx.quadraticCurveTo(pm.sx, pm.sy, pb.sx, pb.sy);
    ctx.strokeStyle = stCol(a.status); ctx.globalAlpha = 0.22; ctx.stroke();
  }
  ctx.globalAlpha = 1;

  for (let i = S.pulses.length - 1; i >= 0; i--) {
    const pl = S.pulses[i]; pl.t += pl.speed;
    if (pl.t >= 1) { S.pulses.splice(i, 1); continue; }
    const a = byId.get(pl.from), b = byId.get(pl.to); if (!a || !b) continue;
    const pa = project3D(a.x, a.y, a.z, w, h), pb = project3D(b.x, b.y, b.z, w, h);
    const pm = project3D((a.x + b.x) * 0.5, (a.y + b.y) * 0.5 - 22, (a.z + b.z) * 0.5, w, h);
    const u = 1 - pl.t;
    const px = u * u * pa.sx + 2 * u * pl.t * pm.sx + pl.t * pl.t * pb.sx;
    const py = u * u * pa.sy + 2 * u * pl.t * pm.sy + pl.t * pl.t * pb.sy;
    const g = ctx.createRadialGradient(px, py, 0, px, py, 9);
    g.addColorStop(0, pl.col); g.addColorStop(1, 'transparent');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(px, py, 9, 0, Math.PI * 2); ctx.fill();
  }

  const proj = scene.nodes.map(n => ({ n, p: project3D(n.x, n.y, n.z, w, h) })).sort((a, b) => b.p.depth - a.p.depth);
  const labelBoxes = [], hitBoxes = [], discs = [];
  ctx.font = '500 11.5px -apple-system, BlinkMacSystemFont, sans-serif';
  for (const { n, p } of proj) {
    const col = stCol(n.status);
    const r = Math.max(6, n.r * Math.min(1.2, Math.max(0.6, p.scale)));
    const g = ctx.createRadialGradient(p.sx, p.sy, r * 0.2, p.sx, p.sy, r * 2.4);
    g.addColorStop(0, col); g.addColorStop(1, 'transparent');
    ctx.globalAlpha = 0.28; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(p.sx, p.sy, r * 2.4, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 0.95; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(p.sx, p.sy, r, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 0.6; ctx.fillStyle = THEME['--tx']; ctx.beginPath(); ctx.arc(p.sx - r * 0.3, p.sy - r * 0.3, Math.max(1.8, r * 0.26), 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 1;
    const tw = ctx.measureText(n.label).width;
    const prio = n.id === 'cap_apex' || n.id === 'edge_do' ? 100 : (n.status === 'BLIND' ? 30 : n.status === 'ESTIMATED' ? 20 : 10) + Math.min(9, Math.log2(1 + (n.atoms || 0)));
    labelBoxes.push({ key: n.id, ax: p.sx, ay: p.sy, r, w: tw + 14, h: 20, prio, n, col });
    discs.push({ x: p.sx - r, y: p.sy - r, w: 2 * r, h: 2 * r });
    hitBoxes.push({ cx: p.sx, cy: p.sy, r: r + 10, n });
  }
  // Labels first (they carry meaning), ring captions only where space is left.
  const lay = placeLabels(labelBoxes, { ...frame, reserved: discs });
  const capLay = placeLabels(captions, { ...frame, reserved: discs.concat(lay.placed) });
  ctx.font = '600 10.5px ui-monospace, Menlo, monospace'; ctx.fillStyle = THEME['--txm']; ctx.globalAlpha = 0.55;
  for (const b of capLay.placed) ctx.fillText(b.c.text, b.x + 2, b.y + 11);
  ctx.globalAlpha = 1; ctx.font = '500 11.5px -apple-system, BlinkMacSystemFont, sans-serif';
  const drawn = lay.placed.concat(capLay.placed);
  window.__AEI_LABEL_OVERLAPS__ = countOverlaps(drawn);
  window.__AEI_LAYOUT__ = { lens: S.mode, placed: lay.placed.length, dropped: lay.dropped.length, captions: capLay.placed.length, overlaps: window.__AEI_LABEL_OVERLAPS__,
    offFrame: drawn.filter((b) => b.x < frame.minX || b.x + b.w > frame.maxX || b.y < frame.minY || b.y + b.h > frame.maxY).length, frame };
  for (const pb of lay.placed) {
    const b = { x: pb.x, y: pb.y, w: pb.w, h: pb.h, sx: pb.c.ax, sy: pb.c.ay, n: pb.c.n, col: pb.c.col };
    ctx.globalAlpha = 0.32; ctx.strokeStyle = b.col; ctx.beginPath(); ctx.moveTo(b.sx, b.sy); ctx.lineTo(Math.max(b.x, Math.min(b.x + b.w, b.sx)), b.sy < b.y ? b.y : b.y + b.h); ctx.stroke();
    ctx.globalAlpha = 0.94; ctx.fillStyle = THEME['--s1']; ctx.beginPath(); ctx.roundRect(b.x, b.y, b.w, b.h, 6); ctx.fill();
    ctx.strokeStyle = THEME['--bd2']; ctx.stroke();
    ctx.globalAlpha = 1; ctx.fillStyle = THEME['--tx']; ctx.textAlign = 'center'; ctx.fillText(b.n.label, b.x + b.w / 2, b.y + 13.5); ctx.textAlign = 'left';
    hitBoxes.push({ rx: b.x, ry: b.y, rw: b.w, rh: b.h, n: b.n });
  }
  S.hitBoxes = hitBoxes;
  renderVoiceOrb(now);

  fpsN++;
  if (now - fpsTs >= 1000) {
    if ($('haloFps')) $('haloFps').textContent = fpsN + ' fps';
    if ($('utcClock')) $('utcClock').textContent = fmtUtc(Date.now());
    fpsN = 0; fpsTs = now;
  }
  requestAnimationFrame(renderUniverse);
}

function renderVoiceOrb(now) {
  const cv = $('voiceOrb'); if (!cv) return;
  const ctx = cv.getContext('2d'), w = cv.width, h = cv.height, cx = w / 2, cy = h / 2;
  ctx.clearRect(0, 0, w, h);
  const energy = S.voiceState === 'listening' ? (0.55 + 0.25 * Math.sin(now * 0.012)) : (S.voiceState === 'speaking' ? (0.45 + 0.28 * Math.abs(Math.sin(now * 0.009))) : (0.18 + 0.08 * Math.sin(now * 0.0025)));
  const c1 = S.voiceState === 'speaking' ? THEME['--good-ink'] : THEME['--ac'];
  const c2 = S.voiceState === 'listening' ? THEME['--stale-ink'] : THEME['--good-ink'];
  for (let ring = 0; ring < 3; ring++) {
    ctx.beginPath();
    const baseR = 15 + ring * 7 + energy * 4;
    for (let i = 0; i <= 44; i++) {
      const a = (i / 44) * Math.PI * 2;
      const r = baseR + Math.sin(a * (3 + ring) + now * (0.003 + ring * 0.0014)) * (2 + energy * 4.5);
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = ring % 2 === 0 ? c1 : c2; ctx.globalAlpha = 0.82 - ring * 0.2; ctx.lineWidth = 1.8 - ring * 0.35; ctx.stroke();
  }
  ctx.globalAlpha = 0.95; ctx.fillStyle = THEME['--tx']; ctx.beginPath(); ctx.arc(cx, cy, 4.5 + energy * 2.5, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1;
}

/* ---- SHEETS & LENSES ---- */
function openPane(paneId, title, sub) {
  document.querySelectorAll('.sheet-pane').forEach(p => p.classList.toggle('active', p.id === paneId));
  $('sheetTitle').textContent = title;
  $('sheetSub').textContent = sub;
  $('sheetBg').classList.add('open');
  $('sheet').classList.add('open');
}
function closeSheet() { $('sheetBg').classList.remove('open'); $('sheet').classList.remove('open'); }
$('sheetBg').addEventListener('click', closeSheet);
$('sheetClose').addEventListener('click', closeSheet);

function setLens(lens) {
  document.querySelectorAll('.lens-btn').forEach(b => b.classList.toggle('active', b.dataset.lens === lens));
  S.lens = lens;
  $('homeView').classList.toggle('hidden', lens !== 'home');
  if (lens === 'home') { closeSheet(); renderHome(); return; }
  if (lens === 'universe' || lens === 'flow5d' || lens === 'capabilities') {
    S.mode = lens; closeSheet(); cam.tTx = 0; cam.tTy = 0; cam.tZoom = 1.0; return;
  }
  const seqSub = S.snap ? ('seq #' + S.snap.seq + ' \\u00b7 sha256:' + S.computedHash.slice(0, 14)) : 'awaiting snapshot';
  if (lens === 'research') { openPane('view-research', 'Research & Dreams', seqSub); renderResearch(); return; }
  if (lens === 'work5d') openPane('view-work5d', '5D Work & Cross-Surface Attention (#8415)', seqSub);
  else if (lens === 'sessions') openPane('view-sessions', 'Live Cloud Agent Sessions (AgentSessionDO) & Legion', seqSub);
  else if (lens === 'delivery') { openPane('view-delivery', 'Universal Fleet Delivery Artery (6-Stage Lifecycle & 7-Test Certification)', seqSub); loadDeliverySummary(); }
  else if (lens === 'commerce') openPane('view-commerce', 'Commerce & Concierge (concierge:eval / money / agent)', seqSub);
  else if (lens === 'systems') openPane('view-systems', 'Sovereign Subsystems (9) & Optimus Metrics', seqSub);
  else if (lens === 'heartbeats') { openPane('view-heartbeats', 'Estate Heartbeats (Tempo + Kimi SET-01 Atomic Depth)', seqSub); loadHeartbeats(); }
  else if (lens === 'subjects') openPane('view-subjects', 'Molecular Event Store (EstateLiveStateDO)', seqSub);
}
document.querySelectorAll('.lens-btn').forEach(b => b.addEventListener('click', () => setLens(b.dataset.lens)));

${projectFounderSessions.toString()}
${projectFounder2300.toString()}
${projectResearchDreams.toString()}
${homeIntelligence.toString()}
${projectLearningPortfolio.toString()}
${projectReleasePointers.toString()}
${placeLabels.toString()}
${countOverlaps.toString()}
const RESEARCH_GROUPS = [['dreams','Dream topology'],['simulations','ECHO / EIDOLON / TRIAD'],['coaching','Founder coaching receipts'],['consultation','Consultant / VIP'],['research','Research experiments'],['memory','Memory & inherited learning'],['cadence','Chronos delivered cadence']];
function renderResearch() {
  if (S.lens !== 'research') return;
  const result = projectResearchDreams(S.snap, Boolean(S.verified && S.snap && S.computedHash === S.snap.hash), S.wsAlive, Date.now());
  const banner = $('researchBanner');
  banner.className = 'banner ' + (result.connected ? 'need' : 'blind');
  banner.textContent = result.connected ? 'Authenticated snapshot records. Observation is not independent effect certification.' : 'BLIND: no verified connected snapshot.';
  const grid = $('researchGrid');
  grid.replaceChildren();
  for (const [group,label] of RESEARCH_GROUPS) {
    const card = document.createElement('article'); card.className='s-card';
    const title = document.createElement('h3'); title.className='s-k'; title.textContent=label; card.append(title);
    const rows=result.groups[group];
    const note=document.createElement('p'); note.className='s-sub'; note.textContent=rows.length ? rows.length+' record(s); showing up to 20. Not a capacity count.' : 'BLIND: no matching producer records observed.'; card.append(note);
    if(rows.length) {
      const ul=document.createElement('ul'); ul.className='research-records';
      for(const row of rows.slice(0,20)) {
        const li=document.createElement('li');
        const title=document.createElement('strong'); title.textContent=row.key+' | '+row.status; li.append(title);
        const meta=document.createElement('p'); meta.className='s-sub'; meta.textContent=[row.source,row.ts?fmtAge(row.ts):'time unknown',row.evidence||'no evidence reference'].filter(Boolean).join(' | '); li.append(meta);
        const detail=document.createElement('p'); detail.className='s-sub'; detail.textContent=row.detail.map(([k,v])=>k+': '+v).join(' | '); li.append(detail); ul.append(li);
      }
      card.append(ul);
    }
    grid.append(card);
  }
}
$('homeResearch').addEventListener('click', () => setLens('research'));
$('homeSessionsOpen').addEventListener('click',()=>setLens('sessions'));
$('home2300Voice').addEventListener('click',()=>startVoice());
$('home2300Brief').addEventListener('click',()=>speak(briefText()));
$('home2300Recovery').addEventListener('click',()=>{$('homeSurvivalRead').scrollIntoView({block:'center'});$('homeSurvivalRead').click();});
function renderFounder2300(now){
 const p=projectFounder2300(S.snap,S.verified,S.wsAlive,now);
 $('home2300Status').textContent=(p.connected?'Authenticated snapshot and live transport':'UNKNOWN / evidence disconnected')+' / AEI-2300 certification not established';
 const root=$('home2300Axes');root.replaceChildren();
 const lenses={Time:'heartbeats',Identity:'sessions',Capability:'capabilities',State:'subjects',Causality:'sessions',Authority:'delivery',Cost:'commerce'};
 for(const a of p.axes){
  const btn=document.createElement('button');btn.type='button';btn.className='command-axis';btn.dataset.axis=a.name;
  const title=document.createElement('strong'),state=document.createElement('b'),detail=document.createElement('small');
  title.textContent=a.name;state.textContent=a.status;detail.textContent=a.detail;
  btn.append(title,state,detail);btn.addEventListener('click',()=>setLens(lenses[a.name]));root.append(btn);
 }
}
$('homeSurvivalRead').addEventListener('click',async()=>{
 const btn=$('homeSurvivalRead'),out=$('homeSurvivalResult'),status=$('homeSurvivalStatus');
 btn.disabled=true;status.textContent='Reading control evidence';out.textContent='';
 try{
  const r=await fetch('/control/state',{credentials:'same-origin',cache:'no-store'});
  if(!r.ok)throw Error('HTTP '+r.status);
  const data=await r.json(),d=data.decision||{};
  status.textContent=(d.overall_status||'UNKNOWN')+' / '+(d.continuity?.state||'UNKNOWN')+' / '+(d.survival?.state||'UNKNOWN')+' / twin: '+(d.continuity?.twin?.state||'UNKNOWN')+' / not production certified';
  out.textContent=JSON.stringify({as_of:data.as_of,receipt_sha256:data.receipt_sha256,continuity:d.continuity,survival:d.survival,session_evidence:d.session_evidence},null,2);
 }catch(e){status.textContent='UNKNOWN: '+String(e.message||e);out.textContent='No current evidence';}
 finally{btn.disabled=false;}
});
$('homeMlEvaluate').addEventListener('click', async () => {
 const btn=$('homeMlEvaluate'),out=$('homeMlResult');btn.disabled=true;
 out.textContent='Reading bounded historical workflow evidence...';
 try {
  const r=await fetch('/api/learning/history',{credentials:'same-origin',cache:'no-store'});
  const data=await r.json();
  if(!r.ok)throw Error(data.error||('HTTP '+r.status));
  out.textContent=JSON.stringify(data,null,2);
 }catch(e){out.textContent='BLIND: '+String(e.message||e);}
 finally{btn.disabled=false;}
});

/* ---- FOUNDER HOME (idp#7481 E5) ----
   Needs you: decisions only the founder can make. Landed today: outcomes a second identity verified.
   Broken: the first missing receipt, its age and who owns it. Fleet now: who is working and when they
   were last heard. "Nothing needs you" is only said when every feed is fresh. */
S.home = { ex: [], exLoaded: false, exErr: '', exSig: '' };
const HOME_DAY_MS = 24 * 3600 * 1000;
function agoText(ms) {
  if (ms == null || !isFinite(ms)) return 'never';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's ago';
  const m = Math.round(s / 60); if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60); if (h < 48) return h + ' h ago';
  return Math.round(h / 24) + ' days ago';
}
function durText(ms) { if (ms == null) return ''; return ms < 1000 ? ms + ' ms' : (ms < 120000 ? Math.round(ms / 1000) + ' s' : Math.round(ms / 60000) + ' min'); }
function whoText(id) {
  const v = String(id || '');
  if (v === 'founder:passkey') return 'you';
  const m = v.match(/workflows\\/([^/]+)\\.ya?ml$/);
  return m ? m[1].replace(/^fleet-exchange-/, '') + ' agent' : v;
}
const FIRST_MISSING = {
  PERSISTED: ['Not sent to an agent yet', 'edge'], WAITING: ['No agent reachable yet; the edge retries every minute', 'edge'],
  DELIVERED: ['Sent, no agent has picked it up', 'worker agent'], CLAIMED: ['Agent picked it up, no answer yet', 'worker agent'],
  RESULT_RECORDED: ['Answered, the check has not come back', 'observer agent'], VERIFY_FAILED: ['The check found a different answer', 'worker agent'],
  EXPIRED: ['No agent answered after 5 attempts', 'edge'],
};
function homeFeeds(snap, now) {
  const by = {};
  const subj = (snap && snap.subjects) || {};
  for (const k of Object.keys(subj)) {
    const r = subj[k]; const src = r.source || 'unknown';
    const t = r.last_seen_ts || r.ts || 0; const iv = (r.interval_s || 900) * 1000;
    const f = by[src] || (by[src] = { source: src, last: 0, interval: iv, blind: 0, total: 0 });
    f.total++; if (r.status === 'BLIND') f.blind++;
    if (t > f.last) { f.last = t; f.interval = iv; }
  }
  return Object.values(by).map((f) => ({ ...f, age: now - f.last, quiet: now - f.last > 2 * f.interval })).sort((a, b) => b.age - a.age);
}
function homeItem(cls, line, meta) { return '<li class="' + cls + '"><span class="home-line">' + esc(line) + '</span>' + (meta ? '<span class="home-meta">' + esc(meta) + '</span>' : '') + '</li>'; }
function homeList(id, nId, rows, empty) { $(id).innerHTML = rows.length ? rows.join('') : '<li class="home-empty" style="border:0;background:none">' + esc(empty) + '</li>'; $(nId).textContent = String(rows.length); }
function renderHome(force) {
  if (S.lens !== 'home') return;
  const now = Date.now();
  const sig = [
    S.snap ? S.snap.seq : 'none',
    S.verified ? 1 : 0,
    S.wsAlive ? 1 : 0,
    S.home.exSig || '',
    S.home.exLoaded ? 1 : 0,
    S.home.exErr || '',
    Math.floor(now / 15000),
  ].join('|');
  if (!force && sig === S.home.lastRenderSig) return;
  S.home.lastRenderSig = sig;
  renderFounder2300(now);
  const totalSubj = S.snap && S.snap.subjects ? Object.keys(S.snap.subjects).length : null;
  const blindN = S.snap && Array.isArray(S.snap.blind) ? S.snap.blind.length : null;
  if ($('homeKpiSeq')) $('homeKpiSeq').textContent = S.snap && S.snap.seq != null ? '#' + S.snap.seq : '\\u2014';
  if ($('homeKpiSubjects')) $('homeKpiSubjects').textContent = totalSubj == null ? '\\u2014' : String(totalSubj);
  if ($('homeKpiBlind')) $('homeKpiBlind').textContent = blindN == null ? '\\u2014' : String(blindN);
  if ($('homeKpiCaps')) $('homeKpiCaps').textContent = S.f5d ? (S.f5d.opY + '/' + S.f5d.capItems.length) : '\\u2014';
  $('homeReleasePointers').innerHTML=projectReleasePointers(S.snap,S.verified,S.wsAlive,now).map(p=>homeItem(p.sourceSha?'good':'quiet',p.pointer+' / '+p.status,p.sourceSha?(p.sourceSha+' / artifact '+(p.artifactSha??'UNKNOWN')+' / run '+p.runId):'Authority or current evidence not established')).join('');
  const c=projectFounderSessions(S.snap,S.verified,S.wsAlive,now).counts;
  if ($('homeKpiSessions')) $('homeKpiSessions').textContent = c ? String(c.running) : '\\u2014';
  $('homeSessionStatus').textContent=c?c.registered+' observed records / '+c.terminal+' recorded terminal / not estate certified':'UNKNOWN / disconnected or unverified';
  for(const [id,v] of [['homeSessionRunning',c?.running],['homeSessionBound',c?.credential_bound],['homeSessionQuad',c?.quad_verified],['homeSessionUnknown',c?.unknown]])$(id).textContent=v==null?'UNKNOWN':String(v);
  const intel=homeIntelligence(S.snap, S.verified, S.wsAlive, now);
  const ml=projectLearningPortfolio(S.snap,S.verified,S.wsAlive,now);
  $('homeMlStatus').textContent=ml.disciplineCount+' disciplines / '+ml.targetCount+' target integrations / '+ml.observedTargets+' observed / certification not established';
  $('homeMlRows').innerHTML=ml.disciplines.map(d=>homeItem('quiet',d.label+' - '+d.implementation,d.targets.map(t=>t.surface+': '+t.status+(t.status==='OBSERVED_NOT_CERTIFIED'?' / dataset '+(t.datasetRev??'UNKNOWN')+' / held-out '+(t.heldOutScore??'UNKNOWN')+' / abstention '+(t.abstentionRate??'UNKNOWN')+' / drift '+(t.shadowDrift??'UNKNOWN')+' / spend USD '+(t.spendUsd??'UNKNOWN')+' / reported policy '+(t.reportedPolicySha??'UNKNOWN'):'')).join(' | ')+' | '+d.methods+' | '+d.source)).join('');
  for(const [id,value] of [['homeClassTotal',intel?.classes],['homeClassOpen',intel?.unresolved],['homeIssueTotal',intel?.issues],['homeIssueDup',intel?.duplicates]]) $(id).textContent=value==null?'\\u2014':String(value);
  $('homeIssueStatus').textContent=intel?'Observed / '+intel.coverage+' / '+agoText(now-intel.ts):'BLIND / awaiting verified live intelligence';
  const feeds = homeFeeds(S.snap, now);
  const quiet = feeds.filter((f) => f.quiet);
  const ex = S.home.ex || [];
  const freshAll = S.snap && S.verified && S.wsAlive && quiet.length === 0 && S.home.exLoaded && !S.home.exErr;
  const newest = feeds.reduce((m, f) => Math.max(m, f.last), 0);
  $('homeFresh').textContent = !S.snap ? 'Not connected to the live state yet.'
    : (feeds.length + ' feeds \\u00b7 newest ' + agoText(newest ? now - newest : null) + (quiet.length ? ' \\u00b7 ' + quiet.length + ' quiet' : ' \\u00b7 all fresh') + (S.wsAlive ? ' \\u00b7 live' : ' \\u00b7 reconnecting'));
  const needs = [];
  ex.filter((x) => x.state === 'VERIFY_FAILED').forEach((x) => needs.push(homeItem('need', 'An answer did not check out: ' + x.question, 'Asked ' + agoText(x.age_ms) + ' \\u00b7 answered by ' + whoText(x.answered_by) + ', checked by ' + whoText(x.checked_by))));
  homeList('homeNeeds', 'homeNeedsN', needs, freshAll ? 'Nothing needs you.' : 'Can\\u2019t confirm yet: ' + (quiet.length ? quiet.length + ' feed(s) quiet, oldest last heard ' + agoText(quiet[0].age) : 'the fleet feed has not loaded') + '.');
  $('homeHello').textContent = needs.length ? (needs.length === 1 ? 'One thing needs you' : needs.length + ' things need you') : (freshAll ? 'Nothing needs you' : 'Checking what needs you');
  // One row per question: a repeated verified answer shows once with its count (founder screenshot, 2026-12-04).
  const seenQ = new Map();
  for (const x of ex) if (x.state === 'VERIFIED' && x.age_ms != null && x.age_ms < HOME_DAY_MS) {
    const q = x.headline + ': ' + x.question, prev = seenQ.get(q);
    if (!prev) seenQ.set(q, { x, n: 1 }); else { prev.n++; if (x.age_ms < prev.x.age_ms) prev.x = x; }
  }
  const landed = [...seenQ.entries()].map(([q, { x, n }]) =>
    homeItem('good', q + (n > 1 ? ' (x' + n + ')' : ''), 'Answered by ' + whoText(x.answered_by) + ', checked by ' + whoText(x.checked_by) + ' \\u00b7 ' + durText(x.elapsed_ms && x.elapsed_ms.verified) + (x.redeliveries ? ' \\u00b7 recovered after ' + durText(x.outage_ms) + ' outage' : '') + ' \\u00b7 ' + agoText(x.age_ms)));
  homeList('homeLanded', 'homeLandedN', landed, S.home.exLoaded ? 'No verified answers in the last 24 hours.' : 'Loading\\u2026');
  const broken = [];
  ex.filter((x) => x.state !== 'VERIFIED' && (x.state === 'EXPIRED' || x.state === 'VERIFY_FAILED' || (x.age_ms || 0) > 5 * 60 * 1000)).forEach((x) => {
    const fm = FIRST_MISSING[x.state] || [x.headline, 'edge'];
    broken.push(homeItem('red', fm[0], x.question + ' \\u00b7 since ' + agoText(x.age_ms) + ' \\u00b7 owner: ' + fm[1]));
  });
  if (S.home.exErr) broken.push(homeItem('red', 'The fleet exchange feed is not answering', S.home.exErr + ' \\u00b7 owner: edge'));
  quiet.slice(0, 6).forEach((f) => broken.push(homeItem('quiet', 'Feed gone quiet: ' + f.source, 'Last heard ' + agoText(f.age) + ' \\u00b7 ' + f.total + ' readings' + (f.blind ? ', ' + f.blind + ' blind' : ''))));
  homeList('homeBroken', 'homeBrokenN', broken, freshAll ? 'Nothing broken.' : 'Nothing broken that the live feeds can see.');
  const fleet = [];
  const subj = (S.snap && S.snap.subjects) || {};
  Object.keys(subj).filter((k) => k.indexOf('agent-session:') === 0).map((k) => [k, subj[k]]).sort((a, b) => (b[1].last_seen_ts || b[1].ts || 0) - (a[1].last_seen_ts || a[1].ts || 0)).slice(0, 8).forEach(([k, r]) => {
    const v = r.value || {};
    fleet.push(homeItem(v.status === 'RUNNING' ? 'run' : 'quiet', (v.agent || k.slice(14)) + (v.model ? ' (' + v.model + ')' : '') + ': ' + (v.mission || 'no mission recorded'), (v.status || r.status) + ' \\u00b7 last heard ' + agoText(now - (r.last_seen_ts || r.ts || now))));
  });
  ex.filter((x) => ['DELIVERED', 'CLAIMED', 'RESULT_RECORDED', 'WAITING'].includes(x.state)).forEach((x) =>
    fleet.push(homeItem('run', x.headline + ': ' + x.question, 'Asked by ' + whoText(x.asked_by) + ' \\u00b7 ' + agoText(x.age_ms))));
  homeList('homeFleet', 'homeFleetN', fleet, 'No current agent activity observed in these feeds.');
}
async function loadExchanges() {
  try {
    const r = await fetch('/exchange', { cache: 'no-store', credentials: 'same-origin' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    S.home.ex = Array.isArray(j.items) ? j.items : []; S.home.exErr = '';
  } catch (e) { S.home.exErr = 'GET /exchange failed (' + (e && e.message ? e.message : e) + ')'; }
  S.home.exLoaded = true; renderHome();
}
function homeOnSnapshot(snap) {
  const subj = (snap && snap.subjects) || {};
  const sig = Object.keys(subj).filter((k) => k.indexOf('fleet-exchange:') === 0).map((k) => k + '@' + subj[k].seq).sort().join('|');
  if (sig !== S.home.exSig) { S.home.exSig = sig; loadExchanges(); } else renderHome();
}
$('homeAsk').addEventListener('click', async () => {
  const b = $('homeAsk'), note = $('homeAskNote');
  b.disabled = true; b.textContent = 'Asking\\u2026'; note.textContent = 'Recording your question before anything is sent.';
  try {
    const r = await fetch('/exchange/ask', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: { kind: 'workflow-at-main', path: '.github/workflows/ci.yml' } }) });
    const j = await r.json().catch(() => ({}));
    if (r.status !== 201) throw new Error(j.error || ('HTTP ' + r.status));
    note.textContent = j.state === 'DELIVERED' ? 'Question recorded and sent. You can put the phone down.' : 'Question recorded. No agent reachable yet; the edge retries every minute.';
    await loadExchanges();
  } catch (e) { note.textContent = 'Not asked: ' + (e && e.message ? e.message : e) + '. Nothing was recorded.'; }
  b.disabled = false; b.textContent = 'Verify fleet delivery';
});
(function homeTick() { if (S.lens === 'home') renderHome(false); if (S.lens === 'research') renderResearch(); setTimeout(homeTick, 15000); })();
if ($('homeOpenUniverse')) $('homeOpenUniverse').addEventListener('click', () => setLens('universe'));
if ($('homeConvChips')) $('homeConvChips').addEventListener('click', (ev) => { const b = ev.target.closest('button[data-cmd]'); if (b) execCmd(b.dataset.cmd); });

/* ---- RENDER ALL PANES FROM LIVE SNAPSHOT ---- */
function renderAll() {
  if (S.lens === 'research') renderResearch();
  const snap = S.snap, f = S.f5d; if (!snap || !f) return;
  const entries = Object.entries(snap.subjects || {});
  const blindKeys = snap.blind || [];

  $('liveDot').className = 'brand-orb' + (!S.wsAlive ? ' paused' : (blindKeys.length ? ' warn' : ''));
  $('parityPill').textContent = S.verified ? ('Parity OK \\u00b7 #' + snap.seq) : 'HASH MISMATCH';
  $('haloSeq').textContent = '#' + snap.seq;
  $('haloSeq').className = 'halo-v ' + (S.verified ? 'good' : 'red');
  $('haloHash').textContent = 'sha256: ' + S.computedHash.slice(0, 14);
  $('halo5dV').textContent = f.committed.length + ' / ' + f.knowledge.length;
  $('halo5dS').textContent = f.verifiedEffects.length + ' verified effects \\u00b7 ' + (f.captureSeen ? (f.captureOnly.length + ' capture-only') : 'capture BLIND');
  $('haloCapsV').textContent = f.opY + ' / ' + f.capItems.length;
  $('haloCapsS').textContent = f.declOnlyN + ' declared-only';
  $('blindChip').className = 'chip glass ' + (blindKeys.length ? 'red' : 'good');
  $('blindChipTxt').textContent = blindKeys.length + ' BLIND';
  $('wsChip').className = 'chip glass ' + (S.wsAlive ? 'good' : 'need');
  $('wsChipTxt').textContent = S.wsAlive ? 'WS Live' : 'WS Reconnect';
  $('tickerCross').textContent = 'Surfaces (15m): ' + (f.activeSurfaces.join(' + ') || 'idle');

  // 5D Work pane
  $('attCrossBanner').textContent = f.activeSurfaces.length >= 2
    ? ('Cross-surface active (' + f.activeSurfaces.length + ' surfaces within 15m): ' + f.activeSurfaces.join(', '))
    : ('Active surfaces (15m): ' + (f.activeSurfaces.join(', ') || 'none / idle'));
  $('capFeedPill').className = 'pill ' + (f.captureSeen ? 'good' : 'blind');
  $('capFeedPill').textContent = f.captureSeen ? (f.captureOnly.length + ' raw') : 'BLIND';
  $('capFeedMsg').textContent = f.captureSeen ? 'Uncommitted captures never auto-dispatch.' : 'BLIND: no cloud instruction:* producer emitting to EstateLiveStateDO (never coerced to 0).';
  $('captureBody').innerHTML = f.captureOnly.slice(0, 40).map(x => '<tr class="clickable" data-subj-key="' + esc(x.key) + '"><td class="mono">' + esc(x.subject) + '</td><td class="mono">' + fmtAge(x.ts) + '</td><td class="trunc">' + esc(x.title) + '</td></tr>').join('') || '<tr><td colspan="3">None</td></tr>';
  $('commOblPill').textContent = String(f.committed.length);
  $('committedBody').innerHTML = f.committed.slice(0, 40).map(x => '<tr class="clickable" data-subj-key="' + esc(x.key) + '"><td class="mono">' + esc(x.key) + '</td><td><span class="pill run">' + esc(x.state || x.status) + '</span></td><td class="trunc">' + esc(x.title) + '</td></tr>').join('') || '<tr><td colspan="3">None</td></tr>';
  $('knowPill').textContent = String(f.knowledge.length);
  $('knowledgeBody').innerHTML = f.knowledge.slice(0, 40).map(x => '<tr class="clickable" data-subj-key="' + esc(x.key) + '"><td class="mono">' + esc(x.key) + '</td><td><span class="pill stale">' + esc(x.auth) + '</span></td><td class="trunc">' + esc(x.title) + '</td></tr>').join('') || '<tr><td colspan="3">None</td></tr>';
  $('verEffPill').textContent = String(f.verifiedEffects.length);
  $('verifiedBody').innerHTML = f.verifiedEffects.slice(0, 40).map(x => '<tr class="clickable" data-subj-key="' + esc(x.key) + '"><td class="mono">' + esc(x.key) + '</td><td class="mono trunc">' + esc(x.evidence) + '</td><td class="trunc">' + esc(x.title) + '</td></tr>').join('') || '<tr><td colspan="3">None</td></tr>';

  // Commerce pane
  $('commerceBanner').className = 'banner ' + (f.commerceLive === 3 ? 'good' : (f.commerceLive > 0 ? 'need' : 'blind'));
  $('commerceBanner').textContent = 'Concierge telemetry: ' + f.commerceLive + '/3 live DIRECT subjects on live.meridianlabs.cloud.';
  $('commerceCards').innerHTML = ['eval', 'money', 'agent'].map(slot => {
    const rec = f.concierge[slot];
    if (!rec || rec.status === 'BLIND') return '<div class="s-card"><div class="s-k">concierge:' + slot + ' <span class="pill red">BLIND</span></div><div class="s-sub">' + esc((rec && rec.reason) || 'not reported in DO') + '</div></div>';
    const v = rec.value || {};
    const safeUrl = slot === 'agent' && typeof v.surface_url === 'string' && /^https?:\\/\\//.test(v.surface_url) ? v.surface_url : '';
    return '<div class="s-card"><div class="s-k">concierge:' + slot + ' <span class="pill good">DIRECT</span></div><pre class="raw">' + esc(JSON.stringify(v, null, 2)) + '</pre>' + (safeUrl ? ('<a class="dock-btn" href="' + esc(safeUrl) + '" target="_blank" rel="noopener noreferrer">Open Surface &#x2197;</a>') : '') + '</div>';
  }).join('');

  // Sovereign 9-Subsystem Cloud Fold
  const sysSpecs = [
    ['Chronos', 'chronos'], ['Beast', 'beast'], ['Otto', 'otto'],
    ['DOF', 'dof'], ['FLOW', 'instruction'], ['Penny', 'penny'],
    ['Legion & Battalion', 'legion'], ['Intercloud', 'host'], ['Optimus Metrics', 'optimus'],
  ];
  $('systemsGrid').innerHTML = sysSpecs.map(([name, pref]) => {
    const hits = entries.filter(([k]) => k.toLowerCase().includes(pref));
    const liveN = hits.filter(([, v]) => v.status !== 'BLIND').length;
    const cls = hits.length === 0 ? 'blind' : (liveN === hits.length ? 'good' : (liveN > 0 ? 'need' : 'red'));
    const lbl = hits.length === 0 ? 'BLIND' : (liveN + '/' + hits.length + ' LIVE');
    return '<div class="s-card"><div class="s-k">' + esc(name) + ' <span class="pill ' + cls + '">' + esc(lbl) + '</span></div><div class="s-sub">' + (hits.length ? esc(hits.slice(0, 3).map(([k]) => k).join(', ')) : 'No cloud producer emitting ' + pref + ':* yet') + '</div></div>';
  }).join('');

  // Legion inside Sessions pane
  const lf = f.legionFleet;
  $('legionFleetPill').className = 'pill ' + (lf && lf.status !== 'BLIND' ? 'good' : 'blind');
  $('legionFleetPill').textContent = lf ? lf.status : 'BLIND';
  $('legionKv').innerHTML = (lf && lf.value)
    ? Object.entries(lf.value).slice(0, 4).map(([k, v]) => '<div class="s-card"><div class="s-k">' + esc(k) + '</div><div class="s-v">' + esc(typeof v === 'object' ? JSON.stringify(v) : v) + '</div></div>').join('')
    : '<div class="s-card"><div class="s-k">Fleet</div><div class="s-sub">BLIND: legion-muster:fleet not reported</div></div>';
  $('legionBody').innerHTML = f.legionRows.slice(0, 25).map(r => '<tr class="clickable" data-subj-key="' + esc(r.key) + '"><td class="mono">' + esc(r.key) + '</td><td><span class="pill ' + stCls(r.status) + '">' + esc(r.status) + '</span></td><td class="mono trunc">' + esc(JSON.stringify(r.value)) + '</td></tr>').join('') || '<tr><td colspan="3">No legion-* subjects in snapshot.</td></tr>';

  renderSessions();
  renderSubjects();
  if ($('view-delivery') && $('view-delivery').classList.contains('active')) loadDeliverySummary();
}

let dlvCache = null;
async function loadDeliverySummary() {
  try {
    const res = await fetch('/api/delivery/summary', { credentials: 'same-origin' });
    if (!res.ok) {
      $('dlvCertBanner').className = 'banner blind';
      $('dlvCertBanner').textContent = 'Delivery Artery: HTTP ' + res.status + ' (sign in or attach read token)';
      return;
    }
    dlvCache = await res.json();
    renderDeliverySummary(dlvCache);
  } catch (err) {
    $('dlvCertBanner').className = 'banner blind';
    $('dlvCertBanner').textContent = 'Delivery Artery fetch error: ' + String(err);
  }
}
function renderDeliverySummary(d) {
  if (!d) return;
  const cert = Boolean(d.certified);
  const latest = d.latest_certification;
  $('dlvVerdictPill').className = 'pill mono ' + (cert ? 'good' : 'red');
  $('dlvVerdictPill').textContent = cert ? ('CERTIFIED ' + latest.passed_count + '/' + latest.total_count) : 'UNCERTIFIED';
  $('dlvYieldPill').textContent = (d.operational_yield_verified_count || 0) + ' / ' + (d.obligations_total || 0) + ' Verified Yield';
  $('dlvTransportPill').textContent = (d.transport_ack_only_count || 0) + ' Transport-ACK Only';
  $('dlvCertBanner').className = 'banner ' + (cert ? 'good' : 'blind');
  $('dlvCertBanner').textContent = cert
    ? ('CERTIFIED (' + latest.passed_count + '/' + latest.total_count + ') run=' + latest.run_id + ' founder_interventions=' + latest.founder_interventions + ' sha256:' + String(latest.receipt_sha256 || '').slice(0, 16))
    : ('UNCERTIFIED \\u2014 ' + (latest ? ('latest run ' + latest.run_id + ' ' + latest.passed_count + '/' + latest.total_count + (d.cert_fresh ? '' : ' STALE')) : 'no live 7-test certification run recorded yet'));

  const stages = d.stages || ['produced', 'transmitted', 'durably_received', 'consumed', 'applied', 'independently_verified'];
  const sc = d.stage_counts || {};
  $('dlvStageGrid').innerHTML = stages.map((s, i) =>
    '<div class="s-card"><div class="s-k">' + i + '. ' + esc(s.replace(/_/g, ' ')) + '</div>' +
    '<div class="halo-v ' + (s === 'independently_verified' ? 'good' : (s === 'durably_received' ? 'need' : 'stale')) + '">' + (sc[s] || 0) + '</div>' +
    '<div class="s-sub">' + (s === 'durably_received' ? 'Transport ACK only' : (s === 'independently_verified' ? 'Verified Operational Yield' : 'Stage ' + (i + 1) + ' of 6')) + '</div></div>'
  ).join('');

  const tests = (latest && latest.tests) ? Object.entries(latest.tests) : [];
  $('dlvCertBody').innerHTML = tests.length
    ? tests.map(([k, v]) =>
        '<tr><td class="mono">' + esc(k) + '</td>' +
        '<td><span class="pill ' + (v.passed ? 'good' : 'red') + '">' + (v.passed ? 'PASS' : 'FAIL') + '</span></td>' +
        '<td class="mono">' + esc(v.receipt_sha256 ? v.receipt_sha256.slice(0, 16) : '-') + '</td>' +
        '<td>' + esc(v.detail || '') + '</td></tr>'
      ).join('')
    : '<tr><td colspan="4" class="mono">No compulsory 7-test certification receipt recorded yet.</td></tr>';

  const obls = Array.isArray(d.recent_obligations) ? d.recent_obligations : [];
  $('dlvOblBody').innerHTML = obls.length
    ? obls.map((o, idx) =>
        '<tr data-dlv-idx="' + idx + '" style="cursor:pointer">' +
        '<td class="mono">' + esc(o.obligation_id) + '<br><span style="opacity:.7">' + esc(o.capability) + '</span></td>' +
        '<td><span class="pill ' + (o.operational_yield_verified ? 'good' : (o.work_applied ? 'run' : 'need')) + '">' + esc(o.stage) + ' (' + ((o.stage_index || 0) + 1) + '/6)</span></td>' +
        '<td class="mono">' + esc(o.producer_id) + ' &#x2192; ' + esc(o.consumer_id || '-') + ' &#x2192; ' + esc(o.verifier_id || '-') + '</td>' +
        '<td class="mono">e' + esc(o.lease_epoch) + ' / f' + esc(o.failover_count) + ' / d' + esc(o.duplicate_suppressions) + '</td>' +
        '<td><span class="pill ' + (o.operational_yield_verified ? 'good' : 'blind') + '">' + (o.operational_yield_verified ? 'YIELD OK' : (o.transport_acked ? 'ACK ONLY' : 'PENDING')) + '</span></td></tr>'
      ).join('')
    : '<tr><td colspan="5" class="mono">No delivery obligations recorded yet.</td></tr>';
  $('dlvOblBody').querySelectorAll('tr[data-dlv-idx]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const o = obls[Number(tr.dataset.dlvIdx)];
      if (!o) return;
      $('inspectorPre').textContent = JSON.stringify(o, null, 2);
      openPane('view-inspector', 'Obligation ' + o.obligation_id + ' (' + o.stage + ')', 'chain_valid=' + o.chain_valid + ' \\u00b7 head=' + String(o.chain_head_hash || '').slice(0, 16));
    });
  });

  const provs = (d.providers && Array.isArray(d.providers.providers)) ? d.providers.providers : [];
  $('dlvProvBody').innerHTML = provs.length
    ? provs.map((p) =>
        '<tr><td class="mono">' + esc(p.provider_id) + '</td>' +
        '<td><span class="pill ' + (p.status === 'ACTIVE' ? 'good' : 'red') + '">' + esc(p.status) + '</span></td>' +
        '<td class="mono">' + esc(p.transport_class) + '</td>' +
        '<td class="mono">' + esc(p.authority_level) + '</td>' +
        '<td class="mono">' + esc((p.capabilities || []).join(', ')) + '</td></tr>'
      ).join('')
    : '<tr><td colspan="5" class="mono">No admitted providers yet.</td></tr>';
}
if ($('dlvRefreshBtn')) $('dlvRefreshBtn').addEventListener('click', loadDeliverySummary);

function renderSubjects() {
  if (!S.snap) return;
  const q = ($('subjSearch').value || '').toLowerCase().trim(), st = $('subjStatus').value;
  const rows = Object.entries(S.snap.subjects || {}).filter(([k, v]) => (!st || v.status === st) && (!q || (k + ' ' + v.status + ' ' + (v.source || '') + ' ' + JSON.stringify(v.value) + ' ' + (v.reason || '')).toLowerCase().includes(q))).sort(([a], [b]) => a < b ? -1 : 1);
  $('subjBody').innerHTML = rows.slice(0, 250).map(([k, v]) => '<tr class="clickable" data-subj-key="' + esc(k) + '"><td class="mono">' + esc(k) + '</td><td><span class="pill ' + stCls(v.status) + '">' + esc(v.status) + '</span></td><td class="mono trunc">' + esc(v.status === 'BLIND' ? ('BLIND: ' + (v.reason || '')) : JSON.stringify(v.value)) + '</td><td class="mono">' + esc(v.source || 'BLIND') + '</td><td class="mono">' + fmtAge(v.ts) + '</td><td class="mono">#' + esc(v.seq) + '</td></tr>').join('') || '<tr><td colspan="6">No subjects match.</td></tr>';
}
$('subjSearch').addEventListener('input', renderSubjects);
$('subjStatus').addEventListener('change', renderSubjects);
$('subjReset').addEventListener('click', () => { $('subjSearch').value = ''; $('subjStatus').value = ''; renderSubjects(); });

/* ---- LIVE AGENT SESSIONS (AgentSessionDO over WebSocket) ---- */
const WS_PROTO = 'estate-bearer';
let sessWs = null, activeSid = '', sessEvents = [];
function renderSessionEvents(status) {
  $('sessStatusBadge').textContent = 'session: ' + (activeSid || 'NONE') + ' (' + (status || '\\u2014') + ')';
  $('sessStatusBadge').className = 'pill mono ' + (status === 'RUNNING' ? 'good' : (status === 'INTERRUPTED' ? 'red' : 'run'));
  const tbody = $('sessEventBody'); tbody.replaceChildren();
  for (const e of sessEvents.slice(-40).reverse()) {
    const tr = document.createElement('tr');
    [fmtUtc(e.ts), '#' + String(e.seq ?? ''), String(e.kind ?? ''), String(e.actor ?? ''), JSON.stringify(e.payload ?? {})].forEach((val, idx) => {
      const td = document.createElement('td'); td.className = idx === 4 ? 'mono trunc' : 'mono'; td.textContent = val; tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
}
function attachSessionWs(sid) {
  if (!sid) return;
  if (sessWs) { try { sessWs.close(); } catch (_) {} sessWs = null; }
  activeSid = sid; readSessionAccount(sid); $('sessIdInput').value = sid; $('sessNotice').textContent = 'Attaching WebSocket to ' + sid + '\\u2026';
  const tok = ($('ingestTokenInput').value || '').trim();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = proto + '//' + location.host + '/sessions/' + encodeURIComponent(sid) + '/ws';
  sessEvents = [];
  sessWs = tok ? new WebSocket(url, [WS_PROTO, tok]) : new WebSocket(url);
  sessWs.onopen = () => { $('sessNotice').textContent = 'Connected to ' + sid; };
  sessWs.onclose = () => { $('sessNotice').textContent = 'Session WS closed (' + sid + ')'; };
  sessWs.onmessage = (ev) => {
    if (ev.data === 'pong') return;
    try {
      const m = JSON.parse(ev.data);
      if (m.type === 'session.snapshot') { sessEvents = Array.isArray(m.events) ? m.events.slice() : []; renderSessionEvents((m.meta && m.meta.status) || 'RUNNING'); }
      else if (m.type === 'session.event' && m.event) { sessEvents.push(m.event); renderSessionEvents(m.status || 'RUNNING'); }
    } catch (_) {}
  };
}
let accountGeneration=0;
async function readSessionAccount(sid){
 const gen=++accountGeneration,status=$('sessAccountStatus'),metrics=$('sessAccountMetrics'),raw=$('sessAccountRaw');
 metrics.replaceChildren();raw.textContent='UNKNOWN';
 if(!sid){status.textContent='Select a session';return;}
 status.textContent='Reading sealed gateway account for '+sid;
 try{
  const r=await fetch('/api/session-account?id='+encodeURIComponent(sid),{credentials:'same-origin',cache:'no-store'});
  if(!r.ok)throw Error('HTTP '+r.status);
  const a=(await r.json()).account;
  if(gen!==accountGeneration)return;
  if(!a||a.session_id!==sid||a.schema!=='meridian.session.gateway-account.v1'){status.textContent='UNKNOWN / no sealed account for '+sid;return;}
  status.textContent='Measured sealed gateway receipts only / not complete session economics / read '+new Date().toISOString();
  for(const [k,v] of [['Receipts',a.sealed_receipts],['Verified',a.verified_receipts],['Reconcile required',a.reconcile_required_receipts],['Reads',a.read_receipts],['Mutations',a.mutation_receipts],['Summed elapsed ms',a.elapsed_ms_sum],['Tokens',a.token_count],['Cost (micro units)',a.cost_micro]]){
   const card=document.createElement('div');card.className='s-card';
   const key=document.createElement('div');key.className='s-k';key.textContent=k;
   const value=document.createElement('div');value.className='s-v';value.textContent=v==null?'UNKNOWN':String(v);
   card.append(key,value);metrics.append(card);
  }
  raw.textContent=JSON.stringify(a,null,2);
 }catch(e){if(gen===accountGeneration)status.textContent='UNKNOWN / '+String(e.message||e);}
}
$('sessAccountRead').addEventListener('click',()=>readSessionAccount(activeSid));
$('sessLineageRead').addEventListener('click',async()=>{
 const btn=$('sessLineageRead'),status=$('sessLineageStatus'),body=$('sessLineageBody'),raw=$('sessLineageRaw');
 btn.disabled=true;status.textContent='Reading authenticated control evidence';body.replaceChildren();raw.textContent='UNKNOWN';
 try{
  const r=await fetch('/control/state',{credentials:'same-origin',cache:'no-store'});
  if(!r.ok)throw Error('HTTP '+r.status);
  const d=await r.json(),e=d.decision?.session_evidence;
  if(!e||!Array.isArray(e.links))throw Error('lineage unavailable');
  status.textContent=(e.historical_matches??0)+' historical event matches / '+e.links.length+' references / attribution is not effect certification';
  for(const l of e.links.slice(0,250)){
   const tr=document.createElement('tr');
   for(const v of [l.subject,l.session_id??'UNKNOWN',l.state]){const td=document.createElement('td');td.textContent=String(v??'UNKNOWN');tr.append(td);}
   body.append(tr);
  }
  if(e.links.length>250)status.textContent+=' / showing first 250';
  raw.textContent=JSON.stringify({as_of:d.as_of,receipt_sha256:d.receipt_sha256,evidence:e},null,2);
 }catch(e){status.textContent='UNKNOWN / '+String(e.message||e);}
 finally{btn.disabled=false;}
});
function renderSessions() {
  const p=projectFounderSessions(S.snap,S.verified,S.wsAlive,Date.now());
  const banner=$('sessAssurance');banner.className='banner '+(p.trusted?'need':'blind');
  banner.textContent=p.trusted?'UNCERTIFIED / '+p.counts.registered+' observed records / '+p.counts.credential_bound+' credential bound / '+p.counts.quad_verified+' QUAD verified / '+p.counts.unknown+' unknown or stale':'UNKNOWN / disconnected or snapshot unverified';
  const tbody=$('sessListBody');tbody.replaceChildren();
  if(!p.rows.length){const tr=document.createElement('tr'),td=document.createElement('td');td.colSpan=5;td.textContent=p.trusted?'No session records observed.':'Session evidence unavailable.';tr.append(td);tbody.append(tr);return;}
  for(const row of p.rows){
   const tr=document.createElement('tr');tr.className='clickable';tr.tabIndex=0;
   for(const v of [row.id,row.agent+' / '+row.model,row.state,row.identity+' / #'+(row.seq??'UNKNOWN'),row.authority]){
    const td=document.createElement('td');td.className='mono';td.textContent=v;tr.append(td);
   }
   tr.addEventListener('click',()=>attachSessionWs(row.id));
   tr.addEventListener('keydown',e=>{if(e.key==='Enter')attachSessionWs(row.id);});
   tbody.append(tr);
  }
}
$('startSessionBtn').addEventListener('click', async () => {
  const tok = ($('ingestTokenInput').value || '').trim(), mission = ($('sessMission').value || '').trim();
  if (!tok || !mission) { $('sessNotice').textContent = 'LIVE_STATE_INGEST_TOKEN and mission required.'; return; }
  const res = await fetch('/sessions', { method: 'POST', headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + tok }, body: JSON.stringify({ agent: $('sessAgent').value.trim() || 'antigravity', model: $('sessModel').value.trim() || 'default', authority: $('sessAuthority').value.trim() || 'founder-edge', mission }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { $('sessNotice').textContent = 'Refused (HTTP ' + res.status + '): ' + (body.error || 'error'); return; }
  $('sessMission').value = ''; $('sessNotice').textContent = 'Started ' + body.session.session_id; attachSessionWs(body.session.session_id);
});
$('attachSessionBtn').addEventListener('click', () => attachSessionWs(($('sessIdInput').value || '').trim()));
$('steerBtn').addEventListener('click', () => { const m = ($('steerInput').value || '').trim(); if (m && sessWs && sessWs.readyState === 1) { sessWs.send(JSON.stringify({ type: 'session.steer', message: m })); $('steerInput').value = ''; } });
$('interruptBtn').addEventListener('click', () => { if (sessWs && sessWs.readyState === 1) sessWs.send(JSON.stringify({ type: 'session.interrupt', reason: 'founder-ui' })); });
$('resumeBtn').addEventListener('click', () => { if (sessWs && sessWs.readyState === 1) sessWs.send(JSON.stringify({ type: 'session.resume', reason: 'founder-ui' })); });

/* ---- VOICE-FIRST ENGINE ---- */
const VoiceCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
let voiceRec = null, haloTimer = null;
function showHalo(text, ms = 5000) { const el = $('voiceHalo'); el.textContent = text; el.classList.add('show'); if (haloTimer) clearTimeout(haloTimer); if (ms > 0) haloTimer = setTimeout(() => el.classList.remove('show'), ms); }
/* Kokoro voice (src/kokoro-voice.mjs): the edge speaks, the browser only plays. No robot voice.
 * Low-latency conversational pipeline:
 * - Persistent hot AudioContext (NEVER torn down on barge-in: <5ms stop latency).
 * - Short first clause (<=90 chars) + 2-clause concurrent prefetch + decoded AudioBuffer LRU cache.
 * - AbortController cancels stale TTS fetches immediately on interruption. */
const KOKORO = { ctx: null, gen: 0, state: 'unknown', voice: 'af_heart', sources: [], abort: null, cache: new Map(), warmed: false };
try { const v = localStorage.getItem('aei.voice'); if (v) KOKORO.voice = v; } catch (_) {}
function voiceStatus(state, note) {
  KOKORO.state = state;
  const el = $('voiceState'); if (!el) return;
  el.className = 'voice-state ' + state;
  el.textContent = note;
}
function audioCtx() {
  const C = window.AudioContext || window.webkitAudioContext;
  if (!C) return null;
  if (!KOKORO.ctx || KOKORO.ctx.state === 'closed') KOKORO.ctx = new C();
  if (KOKORO.ctx.state === 'suspended') KOKORO.ctx.resume().catch(() => {});
  return KOKORO.ctx;
}
function sentences(text) {
  const out = [];
  for (const part of String(text || '').match(/[^.!?;]+[.!?;]*/g) || []) {
    const t = part.trim(); if (!t) continue;
    // Keep the opening clause short so Time-To-First-Audio stays minimal.
    if (out.length === 0 && t.length > 90 && t.includes(',')) {
      const cut = t.indexOf(',') + 1;
      out.push(t.slice(0, cut).trim());
      const rest = t.slice(cut).trim();
      if (rest) out.push(rest);
      continue;
    }
    if (out.length > 1 && out[out.length - 1].length < 48) out[out.length - 1] += ' ' + t;
    else out.push(t);
  }
  return out.slice(0, 12);
}
async function sayClause(clause, ctx, signal) {
  const ck = KOKORO.voice + '|' + clause;
  if (KOKORO.cache.has(ck)) return { audio: KOKORO.cache.get(ck), cached: true };
  const r = await fetch('/voice/say', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: clause, voice: KOKORO.voice }), signal });
  if (!r.ok) throw new Error('voice ' + r.status);
  const audio = await ctx.decodeAudioData(await r.arrayBuffer());
  KOKORO.cache.set(ck, audio);
  if (KOKORO.cache.size > 48) { const oldest = KOKORO.cache.keys().next().value; KOKORO.cache.delete(oldest); }
  return { audio, cached: false };
}
function appendConv(role, text, meta) {
  const log = $('homeConvLog'); if (!log) return;
  const div = document.createElement('div');
  div.className = 'conv-msg ' + role;
  div.textContent = text;
  if (meta) {
    const sp = document.createElement('span');
    sp.className = 'conv-meta';
    sp.textContent = meta;
    div.appendChild(sp);
  }
  log.appendChild(div);
  while (log.children.length > 16) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}
function stopSpeaking() {
  KOKORO.gen++;
  if (KOKORO.abort) { try { KOKORO.abort.abort(); } catch (_) {} KOKORO.abort = null; }
  while (KOKORO.sources.length) {
    const s = KOKORO.sources.pop();
    try { s.stop(); s.disconnect(); } catch (_) {}
  }
  S.voiceState = 'idle'; $('voiceDock').classList.remove('speaking');
}
async function speak(text, tStart) {
  showHalo(text, 9000);
  const ctx = audioCtx(); if (!ctx) { voiceStatus('off', 'No audio on this device'); return; }
  stopSpeaking();
  const gen = KOKORO.gen;
  const ctrl = new AbortController();
  KOKORO.abort = ctrl;
  const parts = sentences(text); if (!parts.length) return;
  if (KOKORO.state !== 'ready') voiceStatus('waking', 'Kokoro waking\\u2026');
  const queue = parts.slice(0, 2).map((c) => sayClause(c, ctx, ctrl.signal));
  let nextIdx = queue.length;
  let at = ctx.currentTime;
  let firstAudioLogged = false;
  try {
    for (let i = 0; i < parts.length; i++) {
      const item = await queue[i];
      if (gen !== KOKORO.gen) return;
      if (nextIdx < parts.length) {
        queue.push(sayClause(parts[nextIdx], ctx, ctrl.signal));
        nextIdx++;
      }
      const src = ctx.createBufferSource(); src.buffer = item.audio; src.connect(ctx.destination);
      KOKORO.sources.push(src);
      at = Math.max(at, ctx.currentTime + 0.01);
      src.start(at); at += item.audio.duration;
      if (!firstAudioLogged) {
        firstAudioLogged = true;
        const ttfa = Math.max(1, Math.round(performance.now() - (tStart || performance.now())));
        if ($('homeKpiVoiceLat')) $('homeKpiVoiceLat').textContent = item.cached ? '0ms' : ttfa + 'ms';
        if ($('homeConvMetric')) $('homeConvMetric').textContent = (item.cached ? 'Cached 0ms' : 'TTFA ' + ttfa + 'ms') + ' \\u00B7 Kokoro hot';
      }
      S.voiceState = 'speaking'; $('voiceDock').classList.add('speaking');
      voiceStatus('ready', 'Kokoro \\u00B7 ' + KOKORO.voice.replace(/^[ab][fm]_/, ''));
      src.onended = () => {
        const idx = KOKORO.sources.indexOf(src); if (idx >= 0) KOKORO.sources.splice(idx, 1);
        if (gen === KOKORO.gen && KOKORO.sources.length === 0) { S.voiceState = 'idle'; $('voiceDock').classList.remove('speaking'); }
      };
    }
  } catch (err) {
    if (gen === KOKORO.gen && (!err || err.name !== 'AbortError')) {
      S.voiceState = 'idle'; $('voiceDock').classList.remove('speaking');
      voiceStatus('off', 'Kokoro offline \\u00B7 text only');
    }
  }
}
/* Presence core (src/presence.mjs via /v1/mcp, founder session): every spoken turn enters Otto's memory with the founder's authority, an answer comes from grounded memory, and speaking over a reply fences it. */
const PRESENCE = { sid: 'face-' + crypto.randomUUID().slice(0, 8), token: null, n: 0 };
async function presenceCall(name, args) {
  const r = await fetch('/v1/mcp', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++PRESENCE.n, method: 'tools/call', params: { name: name, arguments: args } }) });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error((j.error && j.error.message) || ('presence ' + r.status));
  const sc = j.result.structuredContent;
  return sc.receipt ? sc.receipt.output : sc;
}
async function presenceTurn(text) {
  try {
    const out = await presenceCall('voice.turn', { inhabitant_id: 'otto', session_id: PRESENCE.sid, surface: 'WEB_PWA', modality: 'VOICE', utterance: text, idempotency_key: PRESENCE.sid + '-t' + (++PRESENCE.n) });
    PRESENCE.token = out.speech_token;
    return out;
  } catch (_) { return null; }
}
function presenceBargeIn() {
  if (!PRESENCE.token) return;
  PRESENCE.token = null;
  presenceCall('voice.barge_in', { inhabitant_id: 'otto', session_id: PRESENCE.sid, idempotency_key: PRESENCE.sid + '-b' + (++PRESENCE.n) }).catch(() => {});
}
function warmVoice() {
  if (KOKORO.warmed && KOKORO.state === 'ready') return;
  KOKORO.warmed = true;
  voiceStatus('waking', 'Kokoro waking\\u2026');
  fetch('/voice/health', { credentials: 'same-origin', cache: 'no-store' }).then((r) => r.json()).then((j) => {
    if (j && j.ok) {
      voiceStatus('ready', 'Kokoro \\u00B7 ' + KOKORO.voice.replace(/^[ab][fm]_/, ''));
      if ($('homeConvMetric')) $('homeConvMetric').textContent = 'Kokoro warm \\u00B7 ready';
    } else voiceStatus('off', 'Kokoro offline \\u00B7 text only');
  }).catch(() => voiceStatus('off', 'Kokoro offline \\u00B7 text only'));
}
window.addEventListener('pointerdown', () => { audioCtx(); if (!KOKORO.warmed) warmVoice(); }, { once: true, passive: true });
function briefText() {
  if (!S.snap || !S.f5d || !S.verified || !S.wsAlive) return 'No current authenticated live snapshot. Estate state unknown.';
  const f = S.f5d, total = Object.keys(S.snap.subjects || {}).length, blind = (S.snap.blind || []).length;
  return 'Estate live at sequence ' + S.snap.seq + '. ' + total + ' subjects tracked, ' + blind + ' blind. ' + f.committed.length + ' committed obligations, ' + f.opY + ' of ' + f.capItems.length + ' capabilities operational, concierge ' + f.commerceLive + ' of 3 live.';
}
function instantGroundedReply(t) {
  if (t.includes('broken') || t.includes('fail') || t.includes('alert') || t.includes('wrong')) {
    const blind = S.snap && Array.isArray(S.snap.blind) ? S.snap.blind.length : 0;
    const quiet = homeFeeds(S.snap, Date.now()).filter((f) => f.quiet).length;
    return blind || quiet
      ? 'Observed issues right now: ' + blind + ' blind subjects and ' + quiet + ' quiet feeds. Opening failure view.'
      : 'No broken feeds visible in the current live snapshot. Zero blind subjects reported.';
  }
  if (t.includes('registry') || t.includes('atlas') || t.includes('cms')) {
    return 'You can open the AEI-24000 Registry Atlas at slash registry, or edit public websites live at slash cms with zero deploy.';
  }
  if (t.includes('capabilit')) {
    const f = S.f5d;
    return f
      ? f.opY + ' of ' + f.capItems.length + ' capabilities operational. Opening the capability orrery.'
      : 'Showing 6-ring capability orrery.';
  }
  return null;
}
async function execCmd(raw) {
  const clean = String(raw || '').trim();
  const t = clean.toLowerCase(); if (!t) return;
  const t0 = performance.now();
  appendConv('user', clean);
  const turn = presenceTurn(clean);
  const replyNow = (msg, lens) => {
    if (lens) setLens(lens);
    const ttft = Math.max(1, Math.round(performance.now() - t0));
    appendConv('otto', msg, 'TTFT ' + ttft + 'ms');
    speak(msg, t0);
  };
  if (t === 'home' || t === 'open home' || t === 'founder home') { replyNow('Opening AEI-2500 Founder home.', 'home'); return; }
  if (t.includes('brief') || t.includes('status')) { replyNow(briefText()); return; }
  if (t.includes('5d flow') || t.includes('flow')) { replyNow('Showing 5D spatial flow.', 'flow5d'); return; }
  if (t.includes('work') || t.includes('attention')) { replyNow('Opening 5D work and cross-surface attention.', 'work5d'); return; }
  if (t.includes('capabilit')) { replyNow(instantGroundedReply(t), 'capabilities'); return; }
  if (t.includes('session') || t.includes('legion')) { replyNow('Opening live agent sessions and Legion readiness.', 'sessions'); return; }
  if (t.includes('delivery') || t.includes('synapse') || t.includes('artery') || t.includes('certif')) { replyNow('Opening fleet delivery artery.', 'delivery'); return; }
  if (t.includes('commerce') || t.includes('concierge')) { replyNow('Opening commerce and concierge telemetry.', 'commerce'); return; }
  if (t.includes('heartbeat') || t.includes('tempo') || t.includes('lightbulb') || t.includes('illum')) { replyNow('Opening Tempo heartbeats.', 'heartbeats'); return; }
  if (t.includes('system') || t.includes('optimus') || t.includes('chronos') || t.includes('beast') || t.includes('dof') || t.includes('penny')) { replyNow('Opening nine-subsystem fold.', 'systems'); return; }
  if (t.includes('broken') || t.includes('fail') || t.includes('alert') || t.includes('wrong')) { replyNow(instantGroundedReply(t)); return; }
  if (t.includes('blind')) { $('subjStatus').value = 'BLIND'; setLens('subjects'); renderSubjects(); replyNow('Showing blind and stale subjects.'); return; }
  if (t.includes('theme')) { $('themeBtn').click(); replyNow('Theme toggled.'); return; }
  if (t.includes('universe') || t.includes('reset')) { replyNow('Launching full 3D constellation.', 'universe'); return; }
  const fast = instantGroundedReply(t);
  if (fast) { replyNow(fast); return; }
  // Non-blocking fallback: wait up to 900ms for presence recall, else answer immediately from live snapshot.
  const out = await Promise.race([turn, new Promise((r) => setTimeout(() => r(null), 900))]);
  const hit = out && Array.isArray(out.recalled) ? out.recalled.find((i) => i.layer === 'L3_CANONICAL_WIKI') : null;
  if (hit) { replyNow(hit.title + '. ' + hit.summary); return; }
  replyNow(briefText());
}
function startVoice() {
  if (!VoiceCtor) { showHalo('Voice recognition unavailable in this browser; type a command below.'); $('cmdInput').focus(); return; }
  if (S.voiceState === 'listening' && voiceRec) { voiceRec.stop(); return; }
  if (S.voiceState === 'speaking') presenceBargeIn();
  stopSpeaking();
  voiceRec = new VoiceCtor(); voiceRec.lang = 'en-GB'; voiceRec.interimResults = true; voiceRec.continuous = false;
  S.voiceState = 'listening'; $('voiceBtn').setAttribute('aria-pressed', 'true'); $('voiceDock').classList.add('listening');
  showHalo('Listening\\u2026', 0);
  voiceRec.onresult = (ev) => { const last = ev.results[ev.results.length - 1]; $('cmdInput').value = last[0].transcript; showHalo(last[0].transcript, 0); if (last.isFinal) { S.voiceState = 'idle'; $('voiceDock').classList.remove('listening'); execCmd(last[0].transcript); } };
  voiceRec.onerror = () => { S.voiceState = 'idle'; $('voiceDock').classList.remove('listening'); };
  voiceRec.onend = () => { S.voiceState = 'idle'; $('voiceBtn').setAttribute('aria-pressed', 'false'); $('voiceDock').classList.remove('listening'); };
  voiceRec.start();
}

/* ---- AUTH, SNAPSHOT & REAL-TIME WEBSOCKET (ZERO POLLING) ---- */
async function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  S.snap = snap;
  homeOnSnapshot(snap);
  S.computedHash = await computeHash(snap);
  S.verified = Boolean(snap.hash && snap.hash === S.computedHash);
  S.f5d = project5D(snap, Date.now());
  S.lastMsgTs = performance.now();
  const scene = buildScene();
  if (scene.edges.length) {
    const e = scene.edges[snap.seq % scene.edges.length];
    S.pulses.push({ from: e.from, to: e.to, t: 0, speed: 0.015, col: THEME['--good-ink'] });
    if (S.pulses.length > 32) S.pulses.shift();
  }
  renderAll();
}
let passkeyCache = null;
function b64uToBuf(s) {
  const b = atob(String(s || '').replace(/-/g, '+').replace(/_/g, '/'));
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}
function bufToB64u(buf) {
  const u = new Uint8Array(buf); let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
}
async function prefetchPasskeyChallenge() {
  if (!window.PublicKeyCredential) return;
  try {
    const r = await fetch('/auth/passkey/challenge', { method: 'POST', credentials: 'same-origin' });
    if (!r.ok) { passkeyCache = null; return; }
    const data = await r.json();
    if (data && data.challenge) passkeyCache = data;
  } catch (_) { passkeyCache = null; }
}
function showAuthGate(err = '') {
  $('authGate').classList.remove('hidden');
  $('appWorkspace').classList.add('hidden');
  $('authErr').textContent = err;
  prefetchPasskeyChallenge();
}
function showWorkspace() { $('authGate').classList.add('hidden'); $('appWorkspace').classList.remove('hidden'); if (KOKORO.state === 'unknown') warmVoice(); }
async function fetchSnapshot() {
  const res = await fetch('/snapshot', { cache: 'no-store', credentials: 'same-origin' });
  if (res.status === 401) { showAuthGate(); return false; }
  if (!res.ok) { showAuthGate('Snapshot refused: HTTP ' + res.status); return false; }
  showWorkspace();
  await applySnapshot(await res.json());
  loadHeartbeats();
  return true;
}

async function loadHeartbeats() {
  try {
    const r = await fetch('/api/heartbeats', { cache: 'no-store', credentials: 'same-origin' });
    if (!r.ok) return;
    const hb = await r.json();
    S.heartbeats = hb;
    renderHeartbeats(hb);
  } catch (_) {}
}

function renderHeartbeats(hb) {
  if (!hb || !$('hbBody')) return;
  const il = hb.illumination || {};
  const lc=hb.learning_coverage;
  const infra=hb.infrastructure_learning_coverage;
  $('hbInfraLearningPill').textContent=infra?infra.probeModels+' validated probe models; '+infra.resourceModels+' validated resource models; '+infra.predictedBreaches+' threshold forecasts/breaches':'Infrastructure ML: unknown';
  $('hbLearningPill').textContent=lc?lc.evaluated+'/'+lc.total+' cadence evaluated; '+lc.validated+' validated; '+lc.anomalous+' gap anomalies':'ML evidence: unknown';
  $('hbIllumPill').textContent = (il.ILLUMINATED || 0) + ' ILLUMINATED';
  $('hbProvPill').textContent = (il.PROVISIONAL || 0) + ' PROVISIONAL';
  $('hbStalePill').textContent = (il.STALE || 0) + ' STALE';
  $('hbAnomPill').textContent = (il.ANOMALY || 0) + ' ANOMALY';
  $('hbBlindPill').textContent = (il.BLIND || 0) + ' BLIND';
  $('hbChainPill').textContent = hb.chains_valid ? 'Tempo Chain OK' : 'CHAIN TAMPERED';
  $('hbChainPill').className = 'pill mono ' + (hb.chains_valid ? 'good' : 'red');
  const illumClass = { ILLUMINATED: 'good', PROVISIONAL: 'need', STALE: 'stale', ANOMALY: 'red', BLIND: 'blind', PLANNED_SILENCE: 'stale' };
  $('hbBody').innerHTML = (hb.entities || []).map((e) => {
    const cls = illumClass[e.illumination] || 'blind';
    const dot = e.pulsing ? '<span class="pill good">LIVE</span>' : '<span class="pill ' + cls + '">STILL</span>';
    const ageTxt = e.age_ms === null ? 'NEVER' : (Math.round(e.age_ms / 1000) + 's / ' + Math.round(e.ttl_ms / 1000) + 's');
    const srcLink = e.source_url && e.source_url.startsWith('http')
      ? ('<a href="' + esc(e.source_url) + '" target="_blank" rel="noopener noreferrer">src</a>')
      : esc(e.source_url || 'ABSENT');
    return '<tr class="hb-row" data-eid="' + esc(e.entity_id) + '">' +
      '<td>' + dot + '</td>' +
      '<td class="mono"><strong>' + esc(e.entity_id) + '</strong><br><span class="s-sub">' + esc(e.kind) + '</span></td>' +
      '<td class="mono">' + esc(e.liveness) + (e.low_time_confidence ? ' [LOW-TIME]' : '') + '</td>' +
      '<td><span class="pill ' + cls + '">' + esc(e.illumination) + '</span></td>' +
      '<td class="mono">' + esc(e.authority_effective) + '/' + esc(e.authority_granted) + '</td>' +
      '<td class="mono">' + esc(ageTxt) + '</td>' +
      '<td class="mono">' + esc(e.atom_count) + (e.chain_valid ? '' : ' !') + '</td>' +
      '<td class="mono">' + esc(e.learning?.state === 'unknown' || !e.learning ? 'UNKNOWN: '+(e.learning?.reason || 'no model') : e.learning.state+' / n='+e.learning.observations+(e.learning.robust_gap_anomaly?' / GAP ANOMALY':'')) + '</td>' +
      '<td>' + srcLink + '</td></tr>';
  }).join('');
  document.querySelectorAll('.hb-row').forEach((tr) => {
    tr.style.cursor = 'pointer';
    tr.addEventListener('click', (ev) => {
      if (ev.target && ev.target.tagName === 'A') return;
      inspectHeartbeatEntity(tr.dataset.eid);
    });
  });
}

async function inspectHeartbeatEntity(entityId) {
  if (!entityId) return;
  $('hbAtomPill').textContent = 'loading ' + entityId;
  try {
    const r = await fetch('/api/heartbeats/' + encodeURIComponent(entityId) + '/atoms', { cache: 'no-store', credentials: 'same-origin' });
    if (!r.ok) { $('hbAtomPre').textContent = 'HTTP ' + r.status; return; }
    const data = await r.json();
    $('hbAtomPill').textContent = entityId + ' | atoms=' + data.atom_count + ' | chain=' + (data.chain_valid ? 'OK' : 'BROKEN');
    $('hbAtomPill').className = 'pill mono ' + (data.chain_valid ? 'good' : 'red');
    $('hbAtomPre').textContent = JSON.stringify(data, null, 2);
  } catch (err) {
    $('hbAtomPre').textContent = String(err);
  }
}
if ($('hbRefreshBtn')) $('hbRefreshBtn').addEventListener('click', loadHeartbeats);
let ws = null, wsRetry = null;
function connectWS() {
  if (wsRetry) { clearTimeout(wsRetry); wsRetry = null; }
  if (ws) { try { ws.close(); } catch (_) {} }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  try {
    ws = new WebSocket(proto + '//' + location.host + '/ws');
    ws.onopen = () => { S.wsAlive = true; renderAll(); };
    ws.onclose = () => { S.wsAlive = false; renderAll(); if (S.snap) wsRetry = setTimeout(() => { if (S.snap && !S.wsAlive) connectWS(); }, 4000); };
    ws.onerror = () => { S.wsAlive = false; };
    ws.onmessage = async (ev) => { try { const m = JSON.parse(ev.data); if (m && m.snapshot) await applySnapshot(m.snapshot); } catch (_) {} };
  } catch (_) { S.wsAlive = false; }
}

$('faceIdBtn').addEventListener('click', async () => {
  $('authErr').textContent = '';
  if (!window.PublicKeyCredential || !navigator.credentials) {
    $('authErr').textContent = 'WebAuthn unavailable in this browser; use /login or read token.';
    return;
  }
  const ch = passkeyCache;
  passkeyCache = null;
  if (!ch || !ch.challenge) {
    location.href = '/login';
    return;
  }
  try {
    const pubKey = {
      challenge: b64uToBuf(ch.challenge),
      rpId: ch.rp_id || ch.rpId || location.hostname,
      userVerification: 'required',
      timeout: 60000,
    };
    const rawCreds = ch.allow_credentials || ch.allowCredentials;
    if (Array.isArray(rawCreds) && rawCreds.length) {
      pubKey.allowCredentials = rawCreds.map(c => ({
        type: 'public-key',
        id: b64uToBuf(typeof c === 'string' ? c : c.id),
        transports: (typeof c === 'object' && c.transports) ? c.transports : ['internal', 'hybrid'],
      }));
    }
    const cred = await navigator.credentials.get({ publicKey: pubKey });
    if (!cred || !cred.response) { $('authErr').textContent = 'Face ID cancelled.'; prefetchPasskeyChallenge(); return; }
    const vr = await fetch('/auth/passkey/verify', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge: ch.challenge,
        credentialId: bufToB64u(cred.rawId),
        authenticatorData: bufToB64u(cred.response.authenticatorData),
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        signature: bufToB64u(cred.response.signature),
      }),
    });
    if (!vr.ok) {
      const j = await vr.json().catch(() => ({}));
      $('authErr').textContent = 'Face ID refused (HTTP ' + vr.status + '): ' + (j.error || 'unauthorized');
      prefetchPasskeyChallenge();
      return;
    }
    if (await fetchSnapshot()) connectWS();
  } catch (e) {
    $('authErr').textContent = 'Face ID error: ' + (e && e.message ? e.message : String(e));
    prefetchPasskeyChallenge();
  }
});
$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault(); $('authErr').textContent = '';
  const tok = $('tokenInput').value.trim();
  const r = await fetch('/auth/session', { method: 'POST', credentials: 'same-origin', headers: { 'Authorization': 'Bearer ' + tok } });
  $('tokenInput').value = '';
  if (!r.ok) { const j = await r.json().catch(() => ({})); $('authErr').textContent = 'Auth refused (HTTP ' + r.status + '): ' + (j.error || 'unauthorized'); return; }
  if (await fetchSnapshot()) connectWS();
});
$('logoutBtn').addEventListener('click', async () => { await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }); if (ws) { try { ws.close(); } catch (_) {} } S.wsAlive = false; S.snap = null; S.f5d = null; showAuthGate('Signed out.'); });
$('themeBtn').addEventListener('click', () => { const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'; document.documentElement.setAttribute('data-theme', next); try { localStorage.setItem('aei_edge_theme', next); } catch (_) {} refreshTheme(); });
$('refreshBtn').addEventListener('click', fetchSnapshot);
$('voiceBtn').addEventListener('click', startVoice);
const VOICE_CYCLE = ['af_heart', 'bf_emma', 'bm_george', 'am_michael'];
$('voiceState').addEventListener('click', () => {
  const i = VOICE_CYCLE.indexOf(KOKORO.voice);
  KOKORO.voice = VOICE_CYCLE[(i + 1) % VOICE_CYCLE.length];
  try { localStorage.setItem('aei.voice', KOKORO.voice); } catch (_) {}
  speak('This is ' + KOKORO.voice.replace(/^[ab][fm]_/, '') + '.');
});
window.addEventListener('pointerdown', () => { audioCtx(); }, { once: true });
$('briefBtn').addEventListener('click', () => speak(briefText()));
$('cmdInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { const v = $('cmdInput').value; $('cmdInput').value = ''; execCmd(v); } });
$('blindChip').addEventListener('click', () => { $('subjStatus').value = 'BLIND'; setLens('subjects'); renderSubjects(); });
$('haloParity').addEventListener('click', () => { $('inspectorPre').textContent = JSON.stringify({ seq: S.snap?.seq, server_hash: S.snap?.hash, computed_hash: S.computedHash, verified: S.verified }, null, 2); openPane('view-inspector', 'Snapshot SHA-256 Parity', S.snap?.schema || ''); });
$('halo5d').addEventListener('click', () => setLens('work5d'));
$('haloCaps').addEventListener('click', () => setLens('capabilities'));
$('tickerWrap').addEventListener('click', () => setLens('work5d'));
$('camIso').addEventListener('click', () => { cam.tYaw = -0.3; cam.tPitch = 0.32; cam.tZoom = 1.0; cam.tTx = 0; cam.tTy = 0; });
$('camTop').addEventListener('click', () => { cam.tYaw = 0; cam.tPitch = 1.24; cam.tZoom = 0.92; cam.tTx = 0; cam.tTy = 0; });
$('camBlind').addEventListener('click', () => { $('subjStatus').value = 'BLIND'; setLens('subjects'); renderSubjects(); });
$('camReset').addEventListener('click', () => { cam.tYaw = -0.3; cam.tPitch = 0.32; cam.tZoom = 1.0; cam.tTx = 0; cam.tTy = 0; cam.autoOrbit = true; });

document.addEventListener('click', (e) => {
  const row = e.target.closest('[data-subj-key]');
  if (row && S.snap && S.snap.subjects) {
    const k = row.dataset.subjKey, rec = S.snap.subjects[k];
    if (rec) { $('inspectorPre').textContent = JSON.stringify({ key: k, ...rec }, null, 2); openPane('view-inspector', k, rec.status + ' \\u00b7 seq #' + rec.seq); }
  }
});

const uni = $('universe');
uni.addEventListener('pointerdown', (e) => { cam.dragging = true; cam.moved = false; cam.lx = e.clientX; cam.ly = e.clientY; cam.autoOrbit = false; });
window.addEventListener('pointermove', (e) => {
  if (!cam.dragging) return;
  const dx = e.clientX - cam.lx, dy = e.clientY - cam.ly;
  if (Math.abs(dx) + Math.abs(dy) > 3) cam.moved = true;
  cam.tYaw += dx * 0.0065; cam.tPitch = Math.max(-0.55, Math.min(1.35, cam.tPitch + dy * 0.0065));
  cam.lx = e.clientX; cam.ly = e.clientY;
});
window.addEventListener('pointerup', () => { cam.dragging = false; });
uni.addEventListener('wheel', (e) => { e.preventDefault(); cam.tZoom = Math.max(0.55, Math.min(1.85, cam.tZoom * (e.deltaY > 0 ? 0.94 : 1.06))); }, { passive: false });
uni.addEventListener('click', (e) => {
  if (cam.moved || !S.snap) return;
  const hit = S.hitBoxes.find(h => h.r !== undefined ? Math.hypot(e.clientX - h.cx, e.clientY - h.cy) <= h.r : (e.clientX >= h.rx && e.clientX <= h.rx + h.rw && e.clientY >= h.ry && e.clientY <= h.ry + h.rh));
  if (hit) {
    const sample = Object.fromEntries((hit.n.keys || []).slice(0, 20).map(k => [k, S.snap.subjects[k]]));
    $('inspectorPre').textContent = JSON.stringify({ node: hit.n, sample }, null, 2);
    openPane('view-inspector', hit.n.label, hit.n.status + ' \\u00b7 layer ' + hit.n.layer);
  }
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSheet(); return; }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('cmdInput').focus(); return; }
  if (e.code === 'Space' && document.activeElement !== $('cmdInput') && document.activeElement?.tagName !== 'INPUT' && !e.repeat) { e.preventDefault(); startVoice(); }
});

function fitFounderHome(){const h=document.querySelector('.hud-top'),d=document.querySelector('.voice-stage');if(!h||!d)return;const top=Math.ceil(h.getBoundingClientRect().bottom+8),bottom=Math.ceil(innerHeight-d.getBoundingClientRect().top+8);document.documentElement.style.setProperty('--home-top',top+'px');document.documentElement.style.setProperty('--home-bottom',bottom+'px');}
const founderResize=new ResizeObserver(fitFounderHome);founderResize.observe(document.querySelector('.hud-top'));founderResize.observe(document.querySelector('.voice-stage'));addEventListener('resize',fitFounderHome);
setLens('home');fitFounderHome();
fetchSnapshot().then((ok) => { if (ok) connectWS(); });
requestAnimationFrame(renderUniverse);
</script>
</body>
</html>`;
