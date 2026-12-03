// AEI-2300 Cloudflare Edge Founder Control Plane served at GET / on live.meridianlabs.cloud.
// - Tokens match packages/estate-ui-kit/tokens.json verbatim (checked by test/aei-surface.test.mjs).
// - Zero inline onclick interpolations (delegated listeners + textContent / escaped markup only).
// - Fail-closed: GET / carries no private state; founder authenticates via POST /auth/session
//   (HttpOnly; SameSite=Strict cookie) and the browser recomputes SHA-256 snapshot parity locally.
// - Voice-first: Web Speech API press-to-talk primitive matching @estate/ui-kit/voice.

export const AEI_PAGE = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230b0c0e'/%3E%3Ccircle cx='16' cy='16' r='8' fill='%233ecf8e'/%3E%3C/svg%3E">
<title>AEI-2300 &#x2014; MERIDIAN ESTATE PULSE</title>
<style>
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
  --sans:-apple-system,BlinkMacSystemFont,"SF Pro Text",Inter,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  --mono:ui-monospace,SFMono-Regular,"SF Mono","JetBrains Mono",Menlo,monospace;
  --xs:0.8125rem; --sm:0.9375rem; --md:1.0625rem; --lg:1.25rem; --xl:1.75rem; --2xl:2.75rem;
  --sp1:0.25rem; --sp2:0.5rem; --sp3:0.75rem; --sp4:1rem; --sp6:1.5rem; --sp8:2rem;
  --r-sm:3px; --r-md:6px; --r-pill:999px;
  --ease:cubic-bezier(0.2,0.8,0.2,1);
  --tap-min:44px;
}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%;background:var(--canvas);color:var(--tx);font-family:var(--sans);font-size:var(--sm);line-height:1.5;-webkit-font-smoothing:antialiased}
a{color:var(--ac);text-decoration:none} a:hover{text-decoration:underline}
.mono{font-family:var(--mono);font-variant-numeric:tabular-nums}
.tx-good{color:var(--good-ink)} .tx-need{color:var(--need-ink)} .tx-red{color:var(--red-ink)} .tx-stale{color:var(--stale-ink)} .tx-blind{color:var(--blind-ink)} .tx-muted{color:var(--txm)} .tx-ac{color:var(--ac)}
.hidden{display:none !important}

.shell{display:grid;grid-template-columns:232px minmax(0,1fr);grid-template-rows:auto auto 1fr;min-height:100vh}
.topbar{grid-column:1/-1;display:flex;align-items:center;gap:var(--sp2);padding:var(--sp2) var(--sp4);background:var(--s1);border-bottom:1px solid var(--bd);position:sticky;top:0;z-index:30;flex-wrap:nowrap;overflow-x:auto}
.brand{display:flex;align-items:center;gap:var(--sp2);white-space:nowrap}
.brand-title{margin:0;font-size:var(--md);font-weight:700;letter-spacing:-0.015em}
.brand-mark{width:10px;height:10px;border-radius:var(--r-pill);background:var(--good-ink);flex-shrink:0}
.brand-mark.paused{background:var(--red-ink)}
.top-meta{display:flex;align-items:center;gap:var(--sp2);margin-left:auto;flex-wrap:nowrap;flex-shrink:0}

.pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:var(--r-pill);font-size:var(--xs);font-weight:500;white-space:nowrap;border:1px solid transparent}
.pill.up,.pill.good{background:var(--good-bg);color:var(--good-ink);border-color:color-mix(in srgb,var(--good-ink) 28%,transparent)}
.pill.degraded,.pill.need{background:var(--need-bg);color:var(--need-ink);border-color:color-mix(in srgb,var(--need-ink) 28%,transparent)}
.pill.refused,.pill.red{background:var(--red-bg);color:var(--red-ink);border-color:color-mix(in srgb,var(--red-ink) 28%,transparent)}
.pill.stale{background:var(--stale-bg);color:var(--stale-ink);border-color:color-mix(in srgb,var(--stale-ink) 28%,transparent)}
.pill.blind{background:var(--blind-bg);color:var(--blind-ink);border-color:var(--bd2)}
.pill.run{background:var(--run-bg);color:var(--run-ink);border-color:color-mix(in srgb,var(--run-ink) 28%,transparent)}
.dot{width:7px;height:7px;border-radius:var(--r-pill);background:currentColor}

.attention{grid-column:1/-1;display:flex;align-items:center;gap:var(--sp2);padding:var(--sp2) var(--sp4);background:var(--s2);border-bottom:1px solid var(--bd);font-size:var(--xs);flex-wrap:wrap}
.attention-label{color:var(--txm);font-weight:600;margin-right:var(--sp1)}
.att-chip{display:inline-flex;align-items:center;gap:6px;padding:0 var(--sp3);border-radius:var(--r-md);cursor:pointer;border:1px solid var(--bd2);background:var(--s1);color:var(--tx);font-size:var(--xs);min-height:var(--tap-min);transition:border-color 120ms var(--ease)}
.att-chip:hover{border-color:var(--bd3)}
.att-chip.red{background:var(--red-bg);color:var(--red-ink);border-color:color-mix(in srgb,var(--red-ink) 35%,transparent)}
.att-chip.need{background:var(--need-bg);color:var(--need-ink);border-color:color-mix(in srgb,var(--need-ink) 35%,transparent)}
.att-chip.good{background:var(--good-bg);color:var(--good-ink);border-color:color-mix(in srgb,var(--good-ink) 35%,transparent)}
.att-chip.stale{background:var(--stale-bg);color:var(--stale-ink);border-color:color-mix(in srgb,var(--stale-ink) 35%,transparent)}

.sidebar{background:var(--s1);border-right:1px solid var(--bd);padding:var(--sp4) var(--sp3);display:flex;flex-direction:column;gap:var(--sp1)}
.nav-section{font-size:var(--xs);color:var(--txm);padding:var(--sp3) var(--sp3) var(--sp1);font-weight:600}
.nav-btn{display:flex;align-items:center;justify-content:space-between;width:100%;min-height:var(--tap-min);padding:0 var(--sp3);border-radius:var(--r-md);border:1px solid transparent;background:transparent;color:var(--tx2);font-family:var(--sans);font-size:var(--sm);font-weight:500;cursor:pointer;text-align:left;transition:background 120ms var(--ease),color 120ms var(--ease)}
.nav-btn:hover{background:var(--s2);color:var(--tx)}
.nav-btn.active{background:var(--ac-soft);color:var(--ac);border-color:color-mix(in srgb,var(--ac) 35%,transparent)}
.nav-badge{font-family:var(--mono);font-size:var(--xs);padding:1px 7px;border-radius:var(--r-pill);background:var(--s3);color:var(--tx2)}
.nav-badge.red{background:var(--red-bg);color:var(--red-ink)}
.nav-badge.good{background:var(--good-bg);color:var(--good-ink)}
.sidebar-foot{margin-top:auto;padding-top:var(--sp4);border-top:1px solid var(--bd);display:flex;flex-direction:column;gap:var(--sp1);font-size:var(--xs);color:var(--txm)}

.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:var(--tap-min);padding:0 var(--sp3);border-radius:var(--r-md);border:1px solid var(--bd2);background:var(--s2);color:var(--tx);font-family:var(--sans);font-size:var(--xs);font-weight:500;cursor:pointer;white-space:nowrap;transition:border-color 120ms var(--ease),background 120ms var(--ease)}
.btn:hover{border-color:var(--bd3);background:var(--s3)}
.btn:focus-visible{outline:2px solid var(--ac);outline-offset:2px}
.btn.primary{background:var(--ac);color:var(--on-ac);border-color:var(--ac);font-weight:600}
.btn.primary:hover{background:var(--ac-p);border-color:var(--ac-p)}
.btn.danger{background:var(--red-bg);color:var(--red-ink);border-color:color-mix(in srgb,var(--red-ink) 40%,transparent)}
.btn.voice{border-radius:var(--r-pill);padding:0 var(--sp4)}
.btn.voice.listening{background:var(--run-bg);color:var(--run-ink);border-color:var(--run-ink)}
.btn.voice.error{background:var(--red-bg);color:var(--red-ink);border-color:var(--red-ink)}
.btn.voice:disabled{background:var(--blind-bg);color:var(--blind-ink);opacity:0.75;cursor:not-allowed}
.btn.mobile-only{display:none}
input,select{background:var(--canvas);color:var(--tx);border:1px solid var(--bd2);border-radius:var(--r-md);padding:0 var(--sp3);font-family:var(--mono);font-size:var(--xs);min-height:var(--tap-min);width:100%}
input:focus,select:focus{outline:2px solid var(--ac);outline-offset:1px}

.main{padding:var(--sp4) var(--sp6) var(--sp8);min-width:0;display:flex;flex-direction:column;gap:var(--sp4)}
.view{display:none;flex-direction:column;gap:var(--sp4)}
.view.active{display:flex}

.kpi-grid{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:var(--sp2)}
@media (max-width:1280px){.kpi-grid{grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}}
.kpi{background:var(--s1);border:1px solid var(--bd);border-radius:var(--r-md);padding:var(--sp3);cursor:pointer;text-align:left;min-width:0;min-height:var(--tap-min);transition:border-color 120ms var(--ease)}
.kpi:hover{border-color:var(--ac)}
.kpi-k{font-size:var(--xs);color:var(--txm);display:flex;justify-content:space-between;align-items:center;gap:4px}
.kpi-v{font-family:var(--mono);font-size:var(--xl);font-weight:700;letter-spacing:-0.015em;margin-top:4px;color:var(--tx)}
.kpi-v.good{color:var(--good-ink)} .kpi-v.need{color:var(--need-ink)} .kpi-v.red{color:var(--red-ink)} .kpi-v.stale{color:var(--stale-ink)} .kpi-v.blind{color:var(--blind-ink)}
.kpi-sub{font-size:var(--xs);color:var(--txm);margin-top:4px}

.axes-strip{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:var(--sp2)}
@media (max-width:1280px){.axes-strip{grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}}
.axis-box{background:var(--s2);border:1px solid var(--bd);border-radius:var(--r-md);padding:var(--sp2) var(--sp3);font-size:var(--xs)}
.axis-box b{display:block;color:var(--tx);margin-bottom:2px}
.axis-box span{color:var(--txm);font-family:var(--mono)}

.panel{background:var(--s1);border:1px solid var(--bd);border-radius:var(--r-md);overflow:hidden}
.panel-head{display:flex;align-items:center;justify-content:space-between;gap:var(--sp3);padding:var(--sp3) var(--sp4);border-bottom:1px solid var(--bd);background:var(--s2);flex-wrap:wrap}
.panel-title{font-size:var(--md);font-weight:600;margin:0;display:flex;align-items:center;gap:var(--sp2)}
.panel-sub{font-size:var(--xs);color:var(--txm)}
.panel-body{padding:var(--sp4)}
.controls-row{display:flex;gap:var(--sp2);flex-wrap:wrap;align-items:center}

.stage-wrap{position:relative;height:460px;background:radial-gradient(ellipse at 50% 45%, color-mix(in srgb,var(--ac) 7%,var(--canvas)) 0%, var(--canvas) 75%);border-bottom:1px solid var(--bd);overflow:hidden;cursor:grab;user-select:none}
.stage-wrap:active{cursor:grabbing}
canvas#topo3d{width:100%;height:100%;display:block}
.stage-legend{position:absolute;bottom:10px;left:12px;right:12px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;pointer-events:none;font-size:var(--xs);color:var(--txm)}
.stage-legend-items{display:flex;gap:12px;flex-wrap:wrap;background:color-mix(in srgb,var(--s1) 88%,transparent);padding:5px 10px;border-radius:var(--r-md);border:1px solid var(--bd)}

.tbl-wrap{overflow:auto;max-height:56vh}
table{width:100%;border-collapse:collapse;font-size:var(--xs);font-variant-numeric:tabular-nums}
th{position:sticky;top:0;background:var(--s2);color:var(--txm);text-align:left;font-weight:600;padding:10px 12px;border-bottom:1px solid var(--bd2);white-space:nowrap}
td{padding:10px 12px;border-bottom:1px solid var(--bd);color:var(--tx2);vertical-align:top}
tr.clickable{cursor:pointer} tr.clickable:hover td{background:var(--s2);color:var(--tx)}
.truncate{max-width:42ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.auth-gate{max-width:520px;margin:var(--sp8) auto;background:var(--s1);border:1px solid var(--bd2);border-radius:var(--r-md);padding:var(--sp6);display:flex;flex-direction:column;gap:var(--sp4)}
.console-out{background:var(--canvas);border:1px solid var(--bd2);border-radius:var(--r-md);padding:var(--sp3);font-family:var(--mono);font-size:var(--xs);max-height:60vh;overflow:auto;white-space:pre-wrap;word-break:break-word;color:var(--tx2)}

.drawer-backdrop{position:fixed;inset:0;background:color-mix(in srgb,var(--canvas) 65%,transparent);z-index:50;display:none}
.drawer-backdrop.open{display:block}
.drawer{position:fixed;top:0;right:0;bottom:0;width:min(620px,96vw);background:var(--s1);border-left:1px solid var(--bd2);z-index:60;transform:translateX(100%);transition:transform 200ms var(--ease);display:flex;flex-direction:column}
.drawer.open{transform:translateX(0)}
.drawer-head{display:flex;align-items:center;justify-content:space-between;padding:var(--sp4);border-bottom:1px solid var(--bd);background:var(--s2)}
.drawer-body{padding:var(--sp4);overflow:auto;display:flex;flex-direction:column;gap:var(--sp4);flex:1}

.cmdk-wrap{position:fixed;inset:0;background:color-mix(in srgb,var(--canvas) 70%,transparent);z-index:70;display:none;align-items:flex-start;justify-content:center;padding-top:12vh}
.cmdk-wrap.open{display:flex}
.cmdk{width:min(600px,92vw);background:var(--s1);border:1px solid var(--bd3);border-radius:var(--r-md);overflow:hidden}
.cmdk input{border:none;border-bottom:1px solid var(--bd2);border-radius:0;font-size:var(--md);padding:12px 16px}
.cmdk-list{max-height:360px;overflow:auto}
.cmdk-item{display:flex;justify-content:space-between;align-items:center;padding:0 var(--sp4);min-height:var(--tap-min);cursor:pointer;border-bottom:1px solid var(--bd);font-size:var(--sm)}
.cmdk-item:hover,.cmdk-item.sel{background:var(--ac-soft);color:var(--ac)}

@media (max-width:1024px){
  .shell{grid-template-columns:1fr}
  .btn.mobile-only{display:inline-flex}
  .topbar{flex-wrap:wrap;overflow-x:visible;padding:var(--sp2) var(--sp3)}
  .top-meta{margin-left:0;flex-wrap:wrap;width:100%}
  .sidebar{display:none;position:fixed;top:0;left:0;bottom:0;width:min(280px,86vw);z-index:65;overflow-y:auto}
  .sidebar.mobile-open{display:flex}
  .main{padding:var(--sp3) var(--sp3) var(--sp6)}
}
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <button class="btn mobile-only" id="menuBtn" aria-label="Toggle navigation menu" aria-expanded="false">&#x2630;</button>
    <div class="brand">
      <span class="brand-mark paused" id="liveDot"></span>
      <h1 class="brand-title">AEI-2300</h1>
    </div>
    <span class="pill blind" id="wsPill"><span class="dot"></span>Connecting</span>
    <span class="pill run mono" id="utcClock">UTC &#x2014;</span>
    <span class="pill blind mono" id="parityPill">Parity: unverified</span>
    <div class="top-meta">
      <button class="btn voice" id="voiceBtn" aria-pressed="false"><span class="dot"></span><span id="voiceLabel">Press to talk</span></button>
      <button class="btn" id="cmdkBtn" title="Command palette">Search <span class="mono">&#x2318;K</span></button>
      <button class="btn" id="themeBtn">Theme</button>
      <a class="btn" href="/registry">Registry</a>
      <button class="btn hidden" id="logoutBtn">Sign out</button>
    </div>
  </header>

  <div class="attention" id="attentionBar">
    <span class="attention-label">Two-second status:</span>
    <span class="att-chip">Checking edge session&#x2026;</span>
  </div>

  <nav class="sidebar" aria-label="Cloud control plane workspaces">
    <div class="nav-section">Cloud Control Plane</div>
    <button class="nav-btn active" data-view="deck"><span>Command deck (3D)</span><span class="nav-badge" id="nbDeck">0</span></button>
    <button class="nav-btn" data-view="sessions"><span>Live agent sessions</span><span class="nav-badge" id="nbSess">0</span></button>
    <button class="nav-btn" data-view="subjects"><span>Molecular subjects</span><span class="nav-badge" id="nbSubj">0</span></button>
    <button class="nav-btn" data-view="blind"><span>BLIND &amp; stale</span><span class="nav-badge red" id="nbBlind">0</span></button>
    <button class="nav-btn" data-view="registry"><span>Capabilities</span><span class="nav-badge" id="nbCaps">0</span></button>

    <div class="nav-section">Direct actions</div>
    <button class="btn" id="refreshBtn">Refresh snapshot</button>
    <button class="btn" id="speakSummaryBtn">Speak live summary</button>

    <div class="sidebar-foot mono">
      <div>Home: live.meridianlabs.cloud</div>
      <div>Zone: zone-b-cloudflare-edge</div>
      <div id="seqFoot">seq: &#x2014;</div>
      <div id="hashFoot">sha256: &#x2014;</div>
    </div>
  </nav>

  <main class="main">
    <section class="auth-gate hidden" id="authGate" aria-label="Read token authentication">
      <h2 class="panel-title">Authenticate to Estate Live State</h2>
      <div class="panel-sub">Fail-closed Cloudflare Edge Durable Object. Your read token is exchanged via POST /auth/session for an HttpOnly SameSite=Strict session cookie and never stored in localStorage or URLs.</div>
      <form id="authForm" class="controls-row">
        <input id="tokenInput" type="password" autocomplete="off" required aria-label="LIVE_STATE_READ_TOKEN" placeholder="Paste LIVE_STATE_READ_TOKEN&#x2026;">
        <button class="btn primary" type="submit">Authenticate</button>
      </form>
      <div class="panel-sub mono tx-red" id="authErr"></div>
    </section>

    <div id="appWorkspace" class="hidden">
      <section class="view active" id="view-deck">
        <div class="kpi-grid" id="kpiGrid"></div>

        <div class="axes-strip">
          <div class="axis-box"><b>1 &#x00B7; Time</b><span id="axTime">&#x2014;</span></div>
          <div class="axis-box"><b>2 &#x00B7; Identity</b><span id="axIdent">&#x2014;</span></div>
          <div class="axis-box"><b>3 &#x00B7; Capability</b><span id="axCap">&#x2014;</span></div>
          <div class="axis-box"><b>4 &#x00B7; State</b><span id="axState">&#x2014;</span></div>
          <div class="axis-box"><b>5 &#x00B7; Causality</b><span id="axCaus">&#x2014;</span></div>
          <div class="axis-box"><b>6 &#x00B7; Authority</b><span id="axAuth">&#x2014;</span></div>
          <div class="axis-box"><b>7 &#x00B7; Cost</b><span id="axCost">&#x2014;</span></div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">3D Authority &amp; Subject Topology <span class="pill run mono" id="fpsBadge">60 fps</span></h2>
              <div class="panel-sub">Cloudflare Durable Object subjects grouped across authority layers. Motion halts when WebSocket stops or a subject is BLIND.</div>
            </div>
            <div class="controls-row">
              <button class="btn" id="camIso">Isometric</button>
              <button class="btn" id="camTop">Top-down</button>
              <button class="btn" id="camMotion">Pause motion</button>
            </div>
          </div>
          <div class="stage-wrap" id="stageWrap">
            <canvas id="topo3d" aria-label="3D Cloud Estate Topology"></canvas>
            <div class="stage-legend">
              <div class="stage-legend-items">
                <span class="tx-good">&#x25CF; DIRECT / verified</span>
                <span class="tx-need">&#x25CF; ALLOCATED / ESTIMATED</span>
                <span class="tx-red">&#x25CF; BLIND / refused</span>
              </div>
              <div class="stage-legend-items mono" id="motionState">Motion: waiting for live feed</div>
            </div>
          </div>
        </div>
      </section>

      <section class="view" id="view-sessions">
        <div class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">Live Cloud Agent Sessions (AgentSessionDO) <span class="pill blind mono" id="sessStatusBadge">session: NONE</span></h2>
              <div class="panel-sub">Start, inspect, and steer cloud agent sessions directly over Cloudflare Edge WebSockets. Ingest token stays in memory only.</div>
            </div>
            <div class="controls-row">
              <input id="ingestTokenInput" type="password" autocomplete="off" aria-label="LIVE_STATE_INGEST_TOKEN" placeholder="LIVE_STATE_INGEST_TOKEN (start / steer)" style="width:260px">
            </div>
          </div>
          <div class="panel-body">
            <div class="controls-row" style="margin-bottom:var(--sp3)">
              <input id="sessAgent" aria-label="Agent name" value="antigravity" placeholder="Agent" style="width:140px">
              <input id="sessModel" aria-label="Model name" value="default" placeholder="Model" style="width:140px">
              <input id="sessAuthority" aria-label="Authority scope" value="founder-edge" placeholder="Authority" style="width:140px">
              <input id="sessMission" aria-label="Session mission" placeholder="Mission objective&#x2026;" style="flex:1;min-width:220px">
              <button class="btn primary" id="startSessionBtn" type="button">Start Live Session</button>
            </div>
            <div class="controls-row" style="margin-bottom:var(--sp3)">
              <input id="sessIdInput" aria-label="Session ID to attach" placeholder="Session ID (click a row below or paste)&#x2026;" style="width:280px">
              <button class="btn" id="attachSessionBtn" type="button">Attach WS</button>
              <input id="steerInput" aria-label="Steer message" placeholder="Steer agent mid-flight&#x2026;" style="flex:1;min-width:200px">
              <button class="btn" id="steerBtn" type="button">Steer</button>
              <button class="btn danger" id="interruptBtn" type="button">Interrupt</button>
              <button class="btn" id="resumeBtn" type="button">Resume</button>
            </div>
            <div class="panel-sub mono" id="sessNotice"></div>
          </div>
          <div class="tbl-wrap">
            <table>
              <thead><tr><th>Session ID</th><th>Agent / Model</th><th>Status</th><th>Mission</th><th>Authority</th></tr></thead>
              <tbody id="sessListBody"><tr><td colspan="5">No live agent-session subjects in current snapshot.</td></tr></tbody>
            </table>
          </div>
        </div>
        <div class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">Attached Session Stream</h2>
              <div class="panel-sub">Real-time AgentSessionDO events delivered over WebSocket without polling</div>
            </div>
          </div>
          <div class="tbl-wrap">
            <table>
              <thead><tr><th>UTC</th><th>Seq</th><th>Kind</th><th>Actor</th><th>Payload</th></tr></thead>
              <tbody id="sessEventBody"><tr><td colspan="5">Attach a session above to stream live events.</td></tr></tbody>
            </table>
          </div>
        </div>
      </section>

      <section class="view" id="view-subjects">
        <div class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">Molecular Event Store (Live DO Snapshot)</h2>
              <div class="panel-sub" id="subjMeta">Click any subject row to inspect raw payload, age, and evidence</div>
            </div>
            <div class="controls-row">
              <input id="subjSearch" aria-label="Filter subjects" placeholder="Filter key, source, status, value&#x2026;" style="width:240px">
              <select id="subjStatus" aria-label="Filter subject status" style="width:auto">
                <option value="">All statuses</option>
                <option value="DIRECT">DIRECT</option>
                <option value="ALLOCATED">ALLOCATED</option>
                <option value="ESTIMATED">ESTIMATED</option>
                <option value="BLIND">BLIND</option>
              </select>
              <button class="btn" id="subjReset">Reset</button>
            </div>
          </div>
          <div class="tbl-wrap">
            <table>
              <thead><tr><th>Key</th><th>Status</th><th>Value / Reason</th><th>Source</th><th>Age / Interval</th><th>Seq</th></tr></thead>
              <tbody id="subjBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section class="view" id="view-blind">
        <div class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">BLIND, Stale &amp; Rejected Subjects</h2>
              <div class="panel-sub">Truthful blindness: missing, malformed, or silent producers are first-class BLIND states, never coerced to 0.</div>
            </div>
          </div>
          <div class="tbl-wrap">
            <table>
              <thead><tr><th>Key</th><th>Reason</th><th>Source</th><th>Last Seen</th><th>Interval</th></tr></thead>
              <tbody id="blindBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section class="view" id="view-registry">
        <div class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">Capability Registry (Live Edge View)</h2>
              <div class="panel-sub">Public capability records folded into the same Durable Object snapshot.</div>
            </div>
            <a class="btn" href="/registry">Standalone public registry &#x2197;</a>
          </div>
          <div class="tbl-wrap">
            <table>
              <thead><tr><th>Capability</th><th>Kind</th><th>Plane</th><th>Health</th><th>Owner</th><th>Summary</th></tr></thead>
              <tbody id="capBody"></tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  </main>
</div>

<div class="drawer-backdrop" id="drawerBg"></div>
<aside class="drawer" id="drawer" aria-label="Subject atom inspector">
  <div class="drawer-head">
    <div>
      <h2 class="panel-title" id="drawerTitle">Subject Inspector</h2>
      <div class="panel-sub mono" id="drawerSub">&#x2014;</div>
    </div>
    <button class="btn" id="drawerClose">Close (Esc)</button>
  </div>
  <div class="drawer-body" id="drawerBody"></div>
</aside>

<div class="cmdk-wrap" id="cmdkWrap">
  <div class="cmdk">
    <input id="cmdkInput" aria-label="Command palette search" placeholder="Jump to workspace, subject, or action&#x2026;">
    <div class="cmdk-list" id="cmdkList"></div>
  </div>
</div>

<script>
const S = {
  snap: null,
  verified: false,
  computedHash: '',
  wsAlive: false,
  activeView: 'deck',
  motionPaused: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  cmdkIdx: 0,
  cmdkItems: [],
  topoNodes: [],
  topoEdges: [],
};

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const THEME = {};
function refreshTheme() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ['--bd2','--s1','--tx','--txm','--ac','--good-ink','--need-ink','--red-ink','--stale-ink','--blind-ink']) {
    THEME[k] = cs.getPropertyValue(k).trim();
  }
}
const savedTheme = (() => { try { return localStorage.getItem('aei_edge_theme'); } catch (_) { return null; } })();
if (savedTheme === 'light' || savedTheme === 'dark') document.documentElement.setAttribute('data-theme', savedTheme);
refreshTheme();

function fmtUtc(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return '\\u2014';
  return new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}
function fmtAge(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return 'blind';
  const d = Math.max(0, Math.floor((Date.now() - Number(ms)) / 1000));
  if (d < 60) return d + 's';
  if (d < 3600) return Math.floor(d / 60) + 'm ' + (d % 60) + 's';
  return Math.floor(d / 3600) + 'h ' + Math.floor((d % 3600) / 60) + 'm';
}

/* Client-side canonical JSON + SHA-256 parity check (mirrors src/fold.mjs) */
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

function statusPill(st) {
  if (st === 'DIRECT') return 'up';
  if (st === 'ALLOCATED' || st === 'ESTIMATED') return 'degraded';
  if (st === 'BLIND') return 'refused';
  return 'blind';
}

function switchView(name) {
  if (!$('view-' + name)) return;
  S.activeView = name;
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  document.querySelector('.sidebar')?.classList.remove('mobile-open');
  $('menuBtn')?.setAttribute('aria-expanded', 'false');
}

document.querySelectorAll('.nav-btn').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));
$('menuBtn').addEventListener('click', () => {
  const open = document.querySelector('.sidebar').classList.toggle('mobile-open');
  $('menuBtn').setAttribute('aria-expanded', String(open));
});
$('themeBtn').addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('aei_edge_theme', next); } catch (_) {}
  refreshTheme();
});

function openDrawer(title, sub, obj) {
  $('drawerTitle').textContent = title;
  $('drawerSub').textContent = sub;
  const pre = document.createElement('pre');
  pre.className = 'console-out';
  pre.textContent = JSON.stringify(obj, null, 2);
  $('drawerBody').replaceChildren(pre);
  $('drawerBg').classList.add('open');
  $('drawer').classList.add('open');
}
function closeDrawer() {
  $('drawerBg').classList.remove('open');
  $('drawer').classList.remove('open');
}
$('drawerClose').addEventListener('click', closeDrawer);
$('drawerBg').addEventListener('click', closeDrawer);

document.addEventListener('click', (e) => {
  const row = e.target.closest('[data-subj-key]');
  if (row && S.snap && S.snap.subjects) {
    const k = row.dataset.subjKey;
    const rec = S.snap.subjects[k];
    if (rec) openDrawer(k, rec.status + ' \\u00b7 seq #' + rec.seq + ' \\u00b7 ' + fmtUtc(rec.ts), { key: k, ...rec });
  }
});

/* ---- VOICE-FIRST PRIMITIVE (matches @estate/ui-kit/voice) ---- */
const VoiceCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
let voiceListening = false, voiceRec = null;
function setVoiceUi(state, text) {
  const btn = $('voiceBtn');
  btn.className = 'btn voice' + (state === 'listening' ? ' listening' : state === 'error' ? ' error' : '');
  btn.setAttribute('aria-pressed', String(state === 'listening'));
  $('voiceLabel').textContent = text;
}
function speak(text) {
  if (!window.speechSynthesis) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-GB';
    window.speechSynthesis.speak(u);
  } catch (_) {}
}
function liveSummaryText() {
  if (!S.snap) return 'No verified snapshot loaded.';
  const total = Object.keys(S.snap.subjects || {}).length;
  const blind = (S.snap.blind || []).length;
  const parity = S.verified ? 'hash verified' : 'hash mismatch';
  return 'Estate live state sequence ' + S.snap.seq + ', ' + parity + '. ' + total + ' subjects, ' + blind + ' blind.';
}
function handleVoiceCommand(raw) {
  const t = String(raw || '').toLowerCase().trim();
  if (t.includes('blind')) { switchView('blind'); speak('Showing blind and stale subjects.'); return; }
  if (t.includes('theme')) { $('themeBtn').click(); speak('Theme toggled.'); return; }
  if (t.includes('clear')) { $('subjSearch').value = ''; $('subjStatus').value = ''; renderSubjects(); speak('Filters cleared.'); return; }
  if (t.startsWith('filter ')) { $('subjSearch').value = t.slice(7).trim(); switchView('subjects'); renderSubjects(); speak('Filtered by ' + t.slice(7).trim()); return; }
  speak(liveSummaryText());
}
if (!VoiceCtor) {
  $('voiceBtn').disabled = true;
  setVoiceUi('unsupported', "Voice can't run here");
} else {
  $('voiceBtn').addEventListener('click', () => {
    if (voiceListening && voiceRec) { voiceRec.stop(); return; }
    voiceRec = new VoiceCtor();
    voiceRec.lang = 'en-GB';
    voiceRec.interimResults = true;
    voiceRec.continuous = false;
    voiceListening = true;
    setVoiceUi('listening', 'Listening\\u2026');
    voiceRec.onresult = (ev) => {
      const last = ev.results[ev.results.length - 1];
      setVoiceUi('listening', last[0].transcript);
      if (last.isFinal) handleVoiceCommand(last[0].transcript);
    };
    voiceRec.onerror = () => { voiceListening = false; setVoiceUi('error', 'Did not catch that'); };
    voiceRec.onend = () => { voiceListening = false; setVoiceUi('idle', 'Press to talk'); };
    voiceRec.start();
  });
}
$('speakSummaryBtn').addEventListener('click', () => speak(liveSummaryText()));

/* ---- DATA & AUTH ---- */
async function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  S.snap = snap;
  S.computedHash = await computeHash(snap);
  S.verified = Boolean(snap.hash && snap.hash === S.computedHash);
  buildTopology(snap);
  renderAll();
}

function showAuthGate(err = '') {
  $('authGate').classList.remove('hidden');
  $('appWorkspace').classList.add('hidden');
  $('logoutBtn').classList.add('hidden');
  $('authErr').textContent = err;
  $('attentionBar').innerHTML = '<span class="attention-label">Two-second status:</span><span class="att-chip need">Authentication required \\u2014 read token not active</span>';
}

function showWorkspace() {
  $('authGate').classList.add('hidden');
  $('appWorkspace').classList.remove('hidden');
  $('logoutBtn').classList.remove('hidden');
}

async function fetchSnapshot() {
  const res = await fetch('/snapshot', { cache: 'no-store', credentials: 'same-origin' });
  if (res.status === 401) { showAuthGate(); return false; }
  if (!res.ok) { showAuthGate('Snapshot refused: HTTP ' + res.status); return false; }
  showWorkspace();
  await applySnapshot(await res.json());
  return true;
}

let ws = null;
let wsRetryTimer = null;
function connectWS() {
  if (wsRetryTimer) { clearTimeout(wsRetryTimer); wsRetryTimer = null; }
  if (ws) { try { ws.close(); } catch (_) {} }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  try {
    ws = new WebSocket(proto + '//' + location.host + '/ws');
    ws.onopen = () => { S.wsAlive = true; updateClock(); };
    ws.onclose = () => {
      S.wsAlive = false;
      updateClock();
      if (S.snap) wsRetryTimer = setTimeout(() => { if (S.snap && !S.wsAlive) connectWS(); }, 4000);
    };
    ws.onerror = () => { S.wsAlive = false; updateClock(); };
    ws.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg && msg.snapshot) await applySnapshot(msg.snapshot);
      } catch (_) {}
    };
  } catch (_) {
    S.wsAlive = false;
  }
}

$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('authErr').textContent = '';
  const tok = $('tokenInput').value.trim();
  const r = await fetch('/auth/session', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Authorization': 'Bearer ' + tok },
  });
  $('tokenInput').value = '';
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    $('authErr').textContent = 'Auth refused (HTTP ' + r.status + '): ' + (j.error || 'unauthorized');
    return;
  }
  if (await fetchSnapshot()) connectWS();
});

$('logoutBtn').addEventListener('click', async () => {
  await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
  if (ws) { try { ws.close(); } catch (_) {} }
  S.wsAlive = false;
  S.snap = null;
  showAuthGate('Signed out.');
});
$('refreshBtn').addEventListener('click', fetchSnapshot);

function buildTopology(snap) {
  const subjects = snap.subjects || {};
  const entries = Object.entries(subjects);
  const byKind = new Map();
  for (const [k, v] of entries) {
    const kind = k.slice(0, k.indexOf(':')) || 'other';
    if (!byKind.has(kind)) byKind.set(kind, []);
    byKind.get(kind).push([k, v]);
  }
  const layerFor = (kind) => {
    if (kind.includes('agent') || kind.includes('session')) return 0;
    if (kind.includes('solomon') || kind.includes('authority')) return 1;
    if (kind.includes('capability') || kind.includes('gate')) return 2;
    if (kind.includes('nats') || kind.includes('host') || kind.includes('optimus')) return 3;
    return 4;
  };
  const nodes = [];
  for (const [kind, list] of byKind.entries()) {
    const blindN = list.filter(([, v]) => v.status === 'BLIND').length;
    const directN = list.filter(([, v]) => v.status === 'DIRECT').length;
    const status = blindN === list.length ? 'BLIND' : (blindN > 0 ? 'ESTIMATED' : 'DIRECT');
    nodes.push({
      id: 'k_' + kind,
      label: kind + ' (' + directN + '/' + list.length + ')',
      layer: layerFor(kind),
      status,
      atoms: list.length,
      live: status !== 'BLIND',
    });
  }
  if (!nodes.some(n => n.layer === 4)) {
    nodes.push({ id: 'edge_do', label: 'live.meridianlabs.cloud DO', layer: 4, status: S.verified ? 'DIRECT' : 'BLIND', atoms: entries.length, live: S.verified });
  }
  const edges = [];
  const root = nodes[nodes.length - 1];
  for (const n of nodes) {
    if (n.id !== root.id) edges.push({ from: n.id, to: root.id, live: n.live && root.live });
  }
  S.topoNodes = nodes;
  S.topoEdges = edges;
}

function renderAll() {
  const snap = S.snap;
  if (!snap) return;
  const subjects = snap.subjects || {};
  const entries = Object.entries(subjects);
  const blindKeys = snap.blind || [];
  const directN = entries.filter(([, v]) => v.status === 'DIRECT').length;
  const capEntries = entries.filter(([k]) => k.startsWith('capability:'));
  const nonCapEntries = entries.filter(([k]) => !k.startsWith('capability:'));

  $('parityPill').className = 'pill mono ' + (S.verified ? 'up' : 'refused');
  $('parityPill').textContent = S.verified ? ('Parity OK \\u00b7 #' + snap.seq) : 'HASH MISMATCH';
  $('seqFoot').textContent = 'seq: #' + snap.seq;
  $('hashFoot').textContent = 'sha256: ' + S.computedHash.slice(0, 14);
  $('nbDeck').textContent = S.topoNodes.length;
  $('nbSubj').textContent = entries.length;
  $('nbBlind').textContent = blindKeys.length;
  $('nbBlind').className = 'nav-badge ' + (blindKeys.length ? 'red' : 'good');
  $('nbCaps').textContent = capEntries.length;

  const chips = [];
  if (!S.verified) chips.push({ cls: 'red', text: 'HASH MISMATCH \\u2014 refusing unverified snapshot', fn: () => openDrawer('Hash verification failed', 'expected vs computed', { server_hash: snap.hash, computed_hash: S.computedHash }) });
  if (blindKeys.length) chips.push({ cls: 'red', text: blindKeys.length + ' BLIND subject(s): ' + blindKeys.slice(0, 4).join(', '), fn: () => switchView('blind') });
  if ((snap.rejected || []).length) chips.push({ cls: 'need', text: snap.rejected.length + ' rejected event(s)', fn: () => openDrawer('Rejected events', 'Malformed or duplicate seq', snap.rejected) });
  if (chips.length === 0) chips.push({ cls: 'good', text: 'All ' + entries.length + ' subjects verified \\u00b7 zero BLIND', fn: () => switchView('subjects') });

  const bar = $('attentionBar');
  bar.innerHTML = '<span class="attention-label">Two-second status:</span>';
  for (const c of chips) {
    const b = document.createElement('button');
    b.className = 'att-chip ' + c.cls;
    b.textContent = c.text;
    b.onclick = c.fn;
    bar.appendChild(b);
  }

  const kpis = [
    { k: 'Snapshot seq', v: '#' + snap.seq, cls: S.verified ? 'good' : 'red', sub: S.verified ? 'SHA-256 verified' : 'HASH MISMATCH', fn: () => openDrawer('Snapshot parity', snap.schema, { seq: snap.seq, server_hash: snap.hash, computed_hash: S.computedHash, as_of: snap.as_of }) },
    { k: 'Live DIRECT', v: directN, cls: directN ? 'good' : 'blind', sub: 'of ' + entries.length + ' subjects', fn: () => { $('subjStatus').value = 'DIRECT'; switchView('subjects'); renderSubjects(); } },
    { k: 'BLIND subjects', v: blindKeys.length, cls: blindKeys.length ? 'red' : 'good', sub: 'Never coerced to 0', fn: () => switchView('blind') },
    { k: 'Capabilities', v: capEntries.length, cls: capEntries.length ? 'good' : 'blind', sub: 'Registry in DO', fn: () => switchView('registry') },
    { k: 'Telemetry signals', v: nonCapEntries.length, cls: nonCapEntries.length ? '' : 'blind', sub: 'Optimus / NATS / Ops', fn: () => switchView('subjects') },
    { k: 'Rejected log', v: (snap.rejected || []).length, cls: (snap.rejected || []).length ? 'need' : 'good', sub: 'Malformed / dup seq', fn: () => openDrawer('Rejected events', snap.schema, snap.rejected || []) },
  ];
  $('kpiGrid').replaceChildren();
  for (const item of kpis) {
    const btn = document.createElement('button');
    btn.className = 'kpi';
    btn.innerHTML = '<div class="kpi-k"><span>' + esc(item.k) + '</span><span class="mono">\\u2197</span></div><div class="kpi-v ' + item.cls + '">' + esc(item.v) + '</div><div class="kpi-sub">' + esc(item.sub) + '</div>';
    btn.onclick = item.fn;
    $('kpiGrid').appendChild(btn);
  }

  $('axTime').textContent = fmtUtc(snap.as_of).slice(11) + ' \\u00b7 seq #' + snap.seq;
  const sources = new Set(entries.map(([, v]) => v.source).filter(Boolean));
  $('axIdent').textContent = sources.size ? (sources.size + ' producer(s)') : 'BLIND';
  $('axCap').textContent = capEntries.length ? (capEntries.length + ' capabilities') : 'BLIND';
  $('axState').textContent = directN + ' live \\u00b7 ' + blindKeys.length + ' BLIND';
  $('axCaus').textContent = S.topoEdges.length + ' edges \\u00b7 clickable';
  $('axAuth').textContent = S.verified ? 'Read-token cookie \\u00b7 SHA OK' : 'UNVERIFIED';
  const costEntries = entries.filter(([k]) => k.includes('cost') || k.includes('spend') || k.includes('penny'));
  $('axCost').textContent = costEntries.length ? (costEntries.length + ' cost signals') : 'BLIND (no cost producer)';

  renderSubjects();
  renderBlind();
  renderCaps();
  renderSessions();
}

/* ---- LIVE AGENT SESSIONS (AgentSessionDO) ---- */
const WS_PROTO = 'estate-bearer';
let sessWs = null;
let activeSessionId = '';
let sessEvents = [];

function renderSessionEvents(status) {
  $('sessStatusBadge').textContent = 'session: ' + (activeSessionId || 'NONE') + ' (' + (status || '\\u2014') + ')';
  $('sessStatusBadge').className = 'pill mono ' + (status === 'RUNNING' ? 'up' : (status === 'INTERRUPTED' ? 'refused' : 'run'));
  const tbody = $('sessEventBody');
  tbody.replaceChildren();
  const list = sessEvents.slice(-50).reverse();
  if (!list.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.textContent = 'Waiting for session events\\u2026';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const e of list) {
    const tr = document.createElement('tr');
    const cells = [fmtUtc(e.ts), '#' + String(e.seq ?? ''), String(e.kind ?? ''), String(e.actor ?? ''), JSON.stringify(e.payload ?? {})];
    cells.forEach((val, idx) => {
      const td = document.createElement('td');
      td.className = idx === 4 ? 'mono truncate' : 'mono';
      td.textContent = val;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
}

function attachSessionWs(sessionId) {
  if (!sessionId) return;
  if (sessWs) { try { sessWs.close(); } catch (_) {} sessWs = null; }
  activeSessionId = sessionId;
  $('sessIdInput').value = sessionId;
  $('sessNotice').textContent = 'Attaching WebSocket to session ' + sessionId + '\\u2026';
  const ingestTok = ($('ingestTokenInput').value || '').trim();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = proto + '//' + location.host + '/sessions/' + encodeURIComponent(sessionId) + '/ws';
  sessEvents = [];
  try {
    sessWs = ingestTok ? new WebSocket(wsUrl, [WS_PROTO, ingestTok]) : new WebSocket(wsUrl);
    sessWs.onopen = () => { $('sessNotice').textContent = 'Connected to session ' + sessionId; };
    sessWs.onclose = () => { $('sessNotice').textContent = 'Session WebSocket closed (' + sessionId + ')'; };
    sessWs.onmessage = (ev) => {
      if (ev.data === 'pong') return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'session.snapshot') {
          sessEvents = Array.isArray(msg.events) ? msg.events.slice() : [];
          renderSessionEvents((msg.meta && msg.meta.status) || 'RUNNING');
        } else if (msg.type === 'session.event' && msg.event) {
          sessEvents.push(msg.event);
          renderSessionEvents(msg.status || 'RUNNING');
        }
      } catch (_) {}
    };
  } catch (err) {
    $('sessNotice').textContent = 'WebSocket attach failed: ' + String(err);
  }
}

function renderSessions() {
  if (!S.snap) return;
  const rows = Object.entries(S.snap.subjects || {}).filter(([k]) => k.startsWith('agent-session:')).sort(([a], [b]) => a < b ? -1 : 1);
  $('nbSess').textContent = rows.length;
  const tbody = $('sessListBody');
  tbody.replaceChildren();
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.textContent = 'No live agent-session subjects in current snapshot.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const [k, v] of rows) {
    const sid = k.slice('agent-session:'.length);
    const val = (v && v.value) || {};
    const tr = document.createElement('tr');
    tr.className = 'clickable';
    tr.dataset.sessionId = sid;
    const cols = [sid, (val.agent || '?') + ' / ' + (val.model || '?'), String(val.status || v.status || '\\u2014'), String(val.mission || ''), String(val.authority || '\\u2014')];
    cols.forEach((txt, i) => {
      const td = document.createElement('td');
      td.className = i === 3 ? 'truncate' : 'mono';
      td.textContent = txt;
      tr.appendChild(td);
    });
    tr.addEventListener('click', () => attachSessionWs(sid));
    tbody.appendChild(tr);
  }
}

$('startSessionBtn').addEventListener('click', async () => {
  const tok = ($('ingestTokenInput').value || '').trim();
  const mission = ($('sessMission').value || '').trim();
  if (!tok || !mission) { $('sessNotice').textContent = 'LIVE_STATE_INGEST_TOKEN and mission are required to start a session.'; return; }
  const res = await fetch('/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + tok },
    body: JSON.stringify({ agent: $('sessAgent').value.trim() || 'antigravity', model: $('sessModel').value.trim() || 'default', authority: $('sessAuthority').value.trim() || 'founder-edge', mission }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { $('sessNotice').textContent = 'Start session refused (HTTP ' + res.status + '): ' + (body.error || 'error'); return; }
  $('sessMission').value = '';
  $('sessNotice').textContent = 'Started session ' + body.session.session_id;
  attachSessionWs(body.session.session_id);
});
$('attachSessionBtn').addEventListener('click', () => attachSessionWs(($('sessIdInput').value || '').trim()));
$('steerBtn').addEventListener('click', () => {
  const msg = ($('steerInput').value || '').trim();
  if (!msg || !sessWs || sessWs.readyState !== 1) return;
  sessWs.send(JSON.stringify({ type: 'session.steer', message: msg }));
  $('steerInput').value = '';
});
$('interruptBtn').addEventListener('click', () => {
  if (sessWs && sessWs.readyState === 1) sessWs.send(JSON.stringify({ type: 'session.interrupt', reason: 'founder-ui' }));
});
$('resumeBtn').addEventListener('click', () => {
  if (sessWs && sessWs.readyState === 1) sessWs.send(JSON.stringify({ type: 'session.resume', reason: 'founder-ui' }));
});

function renderSubjects() {
  if (!S.snap) return;
  const q = ($('subjSearch').value || '').toLowerCase().trim();
  const st = $('subjStatus').value;
  const rows = Object.entries(S.snap.subjects || {}).filter(([k, v]) => {
    if (st && v.status !== st) return false;
    if (q && !(k + ' ' + v.status + ' ' + (v.source || '') + ' ' + JSON.stringify(v.value) + ' ' + (v.reason || '')).toLowerCase().includes(q)) return false;
    return true;
  }).sort(([a], [b]) => a < b ? -1 : 1);
  $('subjMeta').textContent = 'Showing ' + rows.length + ' of ' + Object.keys(S.snap.subjects || {}).length + ' subjects \\u00b7 seq #' + S.snap.seq;
  $('subjBody').innerHTML = rows.slice(0, 300).map(([k, v]) => {
    const val = v.status === 'BLIND' ? ('BLIND: ' + (v.reason || 'no reason')) : (typeof v.value === 'string' ? v.value : JSON.stringify(v.value));
    return '<tr class="clickable" data-subj-key="' + esc(k) + '"><td class="mono">' + esc(k) + '</td><td><span class="pill ' + statusPill(v.status) + '">' + esc(v.status) + '</span></td><td class="mono truncate">' + esc(val) + '</td><td class="mono">' + esc(v.source || 'BLIND') + '</td><td class="mono">' + fmtAge(v.ts) + ' / ' + esc(v.interval_s || '?') + 's</td><td class="mono">#' + esc(v.seq) + '</td></tr>';
  }).join('') || '<tr><td colspan="6">No subjects match current filter.</td></tr>';
}
$('subjSearch').addEventListener('input', renderSubjects);
$('subjStatus').addEventListener('change', renderSubjects);
$('subjReset').addEventListener('click', () => { $('subjSearch').value = ''; $('subjStatus').value = ''; renderSubjects(); });

function renderBlind() {
  if (!S.snap) return;
  const rows = (S.snap.blind || []).map(k => [k, S.snap.subjects[k]]).filter(([, v]) => Boolean(v));
  $('blindBody').innerHTML = rows.map(([k, v]) =>
    '<tr class="clickable" data-subj-key="' + esc(k) + '"><td class="mono">' + esc(k) + '</td><td class="tx-red mono">' + esc(v.reason || 'unexplained BLIND') + '</td><td class="mono">' + esc(v.source || 'UNKNOWN') + '</td><td class="mono">' + fmtUtc(v.last_seen_ts || v.ts) + '</td><td class="mono">' + esc(v.interval_s || '?') + 's</td></tr>'
  ).join('') || '<tr><td colspan="5">Zero BLIND subjects in current snapshot.</td></tr>';
}

function renderCaps() {
  if (!S.snap) return;
  const rows = Object.entries(S.snap.subjects || {}).filter(([k]) => k.startsWith('capability:')).sort(([a], [b]) => a < b ? -1 : 1);
  $('capBody').innerHTML = rows.slice(0, 300).map(([k, v]) => {
    const val = v.value || {};
    return '<tr class="clickable" data-subj-key="' + esc(k) + '"><td class="mono">' + esc(k.slice(11)) + '</td><td>' + esc(val.kind || '\\u2014') + '</td><td>' + esc(val.plane || '\\u2014') + '</td><td><span class="pill ' + statusPill(v.status) + '">' + esc(v.status === 'BLIND' ? 'BLIND' : (val.health || v.status)) + '</span></td><td class="mono">' + esc(val.owner || '\\u2014') + '</td><td class="truncate">' + esc(val.summary || v.reason || '') + '</td></tr>';
  }).join('') || '<tr><td colspan="6">No capability records in current snapshot.</td></tr>';
}

function updateClock() {
  $('utcClock').textContent = fmtUtc(Date.now());
  $('liveDot').classList.toggle('paused', !S.wsAlive);
  $('wsPill').className = 'pill ' + (S.wsAlive ? 'up' : (S.snap ? 'degraded' : 'blind'));
  $('wsPill').innerHTML = '<span class="dot"></span>' + (S.wsAlive ? 'WS live' : (S.snap ? 'WS reconnecting' : 'Disconnected'));
  $('motionState').textContent = !S.wsAlive ? 'Motion halted: WS offline' : (S.motionPaused ? 'Motion paused' : 'Motion: live WS feed');
}

/* ---- 3D CANVAS (CACHED TOKENS, ZERO getComputedStyle PER FRAME) ---- */
const cam = { yaw: -0.22, pitch: 0.24, zoom: 0.96, dragging: false, lx: 0, ly: 0 };
let frameCount = 0, lastFpsTs = performance.now();
function project3D(x, y, z, w, h) {
  const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  const x1 = x * cy - z * sy, z1 = x * sy + z * cy, y2 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
  const scale = (700 * cam.zoom * Math.min(1, w / 960)) / Math.max(220, 820 + z2);
  return { sx: w * 0.54 + x1 * scale, sy: h * 0.44 + y2 * scale, scale, depth: z2 };
}
function nodeColor(st) {
  if (st === 'DIRECT') return THEME['--good-ink'];
  if (st === 'BLIND') return THEME['--red-ink'];
  return THEME['--need-ink'];
}
function draw3D(now) {
  const cv = $('topo3d'), wrap = $('stageWrap');
  if (!document.hidden && cv && wrap && wrap.clientWidth > 0 && S.activeView === 'deck' && S.snap) {
    const dpr = window.devicePixelRatio || 1, w = wrap.clientWidth, h = wrap.clientHeight;
    if (cv.width !== Math.floor(w * dpr) || cv.height !== Math.floor(h * dpr)) { cv.width = Math.floor(w * dpr); cv.height = Math.floor(h * dpr); }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const layers = ['0 \\u00b7 Identity', '1 \\u00b7 Authority', '2 \\u00b7 Capabilities', '3 \\u00b7 Telemetry', '4 \\u00b7 Cloud Edge'];
    for (let l = 4; l >= 0; l--) {
      const z = (l - 2) * 90, yBase = (2 - l) * 40 + 16;
      const pts = [project3D(-310, yBase, z - 20, w, h), project3D(310, yBase, z - 20, w, h), project3D(310, yBase, z + 20, w, h), project3D(-310, yBase, z + 20, w, h)];
      ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p.sx, p.sy) : ctx.moveTo(p.sx, p.sy)); ctx.closePath();
      ctx.globalAlpha = 0.06; ctx.fillStyle = THEME['--ac']; ctx.fill(); ctx.globalAlpha = 1;
      ctx.strokeStyle = THEME['--bd2']; ctx.stroke();
      const lp = project3D(-325, yBase - 4, z, w, h);
      ctx.fillStyle = THEME['--txm']; ctx.font = '600 10.5px ui-monospace, Menlo, monospace'; ctx.textAlign = 'right';
      ctx.fillText(layers[l], Math.max(115, lp.sx - 6), lp.sy); ctx.textAlign = 'left';
    }

    const byLayer = new Map();
    for (const n of S.topoNodes) { if (!byLayer.has(n.layer)) byLayer.set(n.layer, []); byLayer.get(n.layer).push(n); }
    const coords = {};
    for (let l = 0; l <= 4; l++) {
      const arr = byLayer.get(l) || [];
      arr.forEach((n, idx) => {
        const x = arr.length === 1 ? 0 : ((idx / (arr.length - 1)) - 0.5) * 520;
        coords[n.id] = { x, y: (2 - l) * 40, z: (l - 2) * 90, node: n };
      });
    }
    const move = S.wsAlive && !S.motionPaused;
    S.topoEdges.forEach((e, idx) => {
      const a = coords[e.from], b = coords[e.to]; if (!a || !b) return;
      const pa = project3D(a.x, a.y, a.z, w, h), pb = project3D(b.x, b.y, b.z, w, h);
      ctx.beginPath(); ctx.moveTo(pa.sx, pa.sy); ctx.lineTo(pb.sx, pb.sy); ctx.strokeStyle = THEME['--bd2']; ctx.stroke();
      if (move && e.live) {
        const p = (now * 0.00035 + idx * 0.19) % 1;
        ctx.beginPath(); ctx.arc(pa.sx + (pb.sx - pa.sx) * p, pa.sy + (pb.sy - pa.sy) * p, 2.5, 0, Math.PI * 2);
        ctx.fillStyle = nodeColor(a.node.status); ctx.fill();
      }
    });
    Object.values(coords).forEach(({ x, y, z, node }) => {
      const p = project3D(x, y, z, w, h), r = Math.max(7, (7 + Math.min(7, Math.log2(1 + node.atoms))) * Math.min(1.1, p.scale));
      ctx.beginPath(); ctx.arc(p.sx, p.sy, r, 0, Math.PI * 2); ctx.fillStyle = nodeColor(node.status); ctx.fill();
      ctx.font = '500 11px -apple-system, BlinkMacSystemFont, sans-serif';
      const tw = ctx.measureText(node.label).width;
      ctx.fillStyle = THEME['--s1']; ctx.globalAlpha = 0.9; ctx.fillRect(p.sx - tw / 2 - 5, p.sy + r + 3, tw + 10, 16); ctx.globalAlpha = 1;
      ctx.strokeStyle = THEME['--bd2']; ctx.strokeRect(p.sx - tw / 2 - 5, p.sy + r + 3, tw + 10, 16);
      ctx.fillStyle = THEME['--tx']; ctx.textAlign = 'center'; ctx.fillText(node.label, p.sx, p.sy + r + 15); ctx.textAlign = 'left';
    });
    frameCount++;
    if (now - lastFpsTs >= 1000) { $('fpsBadge').textContent = frameCount + ' fps'; frameCount = 0; lastFpsTs = now; updateClock(); }
  } else if (now - lastFpsTs >= 1000) {
    lastFpsTs = now;
    updateClock();
  }
  requestAnimationFrame(draw3D);
}
$('camIso').onclick = () => { cam.yaw = -0.22; cam.pitch = 0.24; cam.zoom = 0.96; };
$('camTop').onclick = () => { cam.yaw = 0; cam.pitch = 1.12; cam.zoom = 0.88; };
$('camMotion').onclick = () => { S.motionPaused = !S.motionPaused; $('camMotion').textContent = S.motionPaused ? 'Resume motion' : 'Pause motion'; updateClock(); };

/* ---- COMMAND PALETTE WITH FULL KEYBOARD NAV ---- */
const baseCmds = [
  { label: 'Workspace: Command Deck (3D)', run: () => switchView('deck') },
  { label: 'Workspace: Live Agent Sessions', run: () => switchView('sessions') },
  { label: 'Workspace: Molecular Subjects', run: () => switchView('subjects') },
  { label: 'Workspace: BLIND & Stale Subjects', run: () => switchView('blind') },
  { label: 'Workspace: Capability Registry', run: () => switchView('registry') },
  { label: 'Action: Refresh Live Snapshot', run: () => fetchSnapshot() },
  { label: 'Action: Speak Live Summary', run: () => speak(liveSummaryText()) },
  { label: 'Action: Toggle Dark / Light Theme', run: () => $('themeBtn').click() },
];
function renderCmdk() {
  const q = ($('cmdkInput').value || '').toLowerCase();
  S.cmdkItems = baseCmds.filter(i => i.label.toLowerCase().includes(q));
  if (S.cmdkIdx >= S.cmdkItems.length) S.cmdkIdx = 0;
  $('cmdkList').replaceChildren();
  S.cmdkItems.forEach((item, idx) => {
    const d = document.createElement('div');
    d.className = 'cmdk-item' + (idx === S.cmdkIdx ? ' sel' : '');
    d.textContent = item.label;
    d.onclick = () => { $('cmdkWrap').classList.remove('open'); item.run(); };
    $('cmdkList').appendChild(d);
  });
}
$('cmdkBtn').onclick = () => { S.cmdkIdx = 0; $('cmdkWrap').classList.add('open'); $('cmdkInput').value = ''; renderCmdk(); $('cmdkInput').focus(); };
$('cmdkWrap').onclick = (e) => { if (e.target === $('cmdkWrap')) $('cmdkWrap').classList.remove('open'); };
$('cmdkInput').oninput = () => { S.cmdkIdx = 0; renderCmdk(); };
$('cmdkInput').addEventListener('keydown', (e) => {
  if (!S.cmdkItems.length) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); S.cmdkIdx = (S.cmdkIdx + 1) % S.cmdkItems.length; renderCmdk(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); S.cmdkIdx = (S.cmdkIdx - 1 + S.cmdkItems.length) % S.cmdkItems.length; renderCmdk(); }
  else if (e.key === 'Enter') { e.preventDefault(); const it = S.cmdkItems[S.cmdkIdx]; $('cmdkWrap').classList.remove('open'); if (it) it.run(); }
});
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('cmdkBtn').click(); }
  if (e.key === 'Escape') { $('cmdkWrap').classList.remove('open'); closeDrawer(); }
});

fetchSnapshot().then((ok) => { if (ok) connectWS(); });
updateClock();
requestAnimationFrame(draw3D);
</script>
</body>
</html>`;
