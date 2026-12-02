// Cloud-native, event-driven AEI-2300 Estate Pulse (#8705).
// Served directly from Cloudflare Edge (live.meridianlabs.cloud/pulse):
//   - Zero localhost / laptop dependencies
//   - Zero setInterval polling (real-time WebSocket push from EstateLiveStateDO)
//   - Honest BLIND & LOCKED states; cryptographic seq + sha256 verification badge

export const PULSE_PAGE = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Meridian Estate Pulse — Cloud Edge AEI-2300</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Ccircle cx='16' cy='16' r='14' fill='%230b1220' stroke='%2338bdf8' stroke-width='2'/%3E%3Ccircle cx='16' cy='16' r='5' fill='%2334d399'/%3E%3C/svg%3E" />
<style>
:root[data-theme="dark"] {
  --bg: #070b14; --panel: #0d1424; --panel2: #111b30; --border: #1e2d4a;
  --text: #e6eefc; --muted: #8fa3c7; --accent: #38bdf8; --ok: #34d399;
  --warn: #fbbf24; --blind: #f87171; --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
}
:root[data-theme="light"] {
  --bg: #f4f7fc; --panel: #ffffff; --panel2: #eef3fb; --border: #cfdcf0;
  --text: #0f172a; --muted: #475569; --accent: #0284c7; --ok: #059669;
  --warn: #d97706; --blind: #dc2626; --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
}
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; background: var(--panel); border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 10; }
.brand { display: flex; align-items: center; gap: 10px; font-weight: 700; letter-spacing: .02em; }
.dot { width: 10px; height: 10px; border-radius: 50%; background: var(--warn); box-shadow: 0 0 10px var(--warn); }
.dot.live { background: var(--ok); box-shadow: 0 0 12px var(--ok); }
.dot.blind { background: var(--blind); box-shadow: 0 0 12px var(--blind); }
.badges { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-family: var(--mono); font-size: 12px; }
.pill { padding: 4px 9px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel2); color: var(--muted); }
.pill strong { color: var(--text); }
button, input, select { font: inherit; background: var(--panel2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; }
button { cursor: pointer; }
button:hover { border-color: var(--accent); }
main { max-width: 1440px; margin: 0 auto; padding: 18px 20px 48px; display: grid; gap: 16px; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
.card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
.kpi-label { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
.kpi-val { font-size: 28px; font-weight: 700; margin-top: 6px; font-family: var(--mono); }
.kpi-val.ok { color: var(--ok); }
.kpi-val.blind { color: var(--blind); }
.controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
.grid2 { display: grid; grid-template-columns: 2fr 1fr; gap: 16px; }
@media (max-width: 980px) { .grid2 { grid-template-columns: 1fr; } }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
tr.row { cursor: pointer; }
tr.row:hover { background: var(--panel2); }
.tag { display: inline-block; padding: 2px 7px; border-radius: 6px; font-family: var(--mono); font-size: 11px; font-weight: 600; }
.tag.DIRECT { background: rgba(52,211,153,.14); color: var(--ok); border: 1px solid rgba(52,211,153,.35); }
.tag.BLIND { background: rgba(248,113,113,.15); color: var(--blind); border: 1px solid rgba(248,113,113,.4); }
.tag.OTHER { background: rgba(251,191,36,.14); color: var(--warn); border: 1px solid rgba(251,191,36,.35); }
pre { margin: 0; font-family: var(--mono); font-size: 12px; white-space: pre-wrap; word-break: break-word; background: var(--panel2); border: 1px solid var(--border); border-radius: 8px; padding: 12px; max-height: 420px; overflow: auto; }
.feed { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; max-height: 360px; overflow: auto; font-family: var(--mono); font-size: 12px; }
.feed li { padding: 8px 10px; border-radius: 8px; background: var(--panel2); border: 1px solid var(--border); }
.authbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.authbar input { min-width: 240px; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span id="connDot" class="dot"></span>
    <span>MERIDIAN ESTATE PULSE</span>
    <span class="pill">zone: <strong id="zoneVal">cloudflare-edge</strong></span>
    <span class="pill">transport: <strong id="transportVal">event-ws</strong></span>
  </div>
  <div class="badges">
    <span class="pill">seq: <strong id="seqVal">—</strong></span>
    <span class="pill">sha256: <strong id="hashVal">—</strong></span>
    <a class="pill" href="/registry" style="text-decoration:none">Capability Registry</a>
    <button id="themeBtn" type="button">Theme</button>
  </div>
</header>
<main>
  <section class="card controls">
    <div class="authbar">
      <input id="tokenInput" type="password" placeholder="LIVE_STATE_READ_TOKEN (full WebSocket push)" autocomplete="off" />
      <button id="connectBtn" type="button">Connect Live WS</button>
      <button id="disconnectBtn" type="button">Clear Token</button>
    </div>
    <div class="authbar">
      <input id="filterInput" type="search" placeholder="Filter kind, subject, source..." />
      <select id="statusFilter">
        <option value="ALL">All Statuses</option>
        <option value="DIRECT">DIRECT</option>
        <option value="BLIND">BLIND</option>
      </select>
    </div>
  </section>

  <section class="kpis">
    <div class="card"><div class="kpi-label">Tracked Subjects</div><div id="kpiTotal" class="kpi-val">—</div></div>
    <div class="card"><div class="kpi-label">DIRECT (Verified Live)</div><div id="kpiDirect" class="kpi-val ok">—</div></div>
    <div class="card"><div class="kpi-label">BLIND (Silent / Missing)</div><div id="kpiBlind" class="kpi-val blind">—</div></div>
    <div class="card"><div class="kpi-label">Sequence / Push Mode</div><div id="kpiMode" class="kpi-val">PUBLIC</div></div>
  </section>

  <section class="card" id="liveSessionDeck">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
      <strong>Live Cloud Agent Sessions (Zero-Mac Interactive Control)</strong>
      <span id="sessStatusBadge" class="pill">session: <strong>NONE</strong></span>
    </div>
    <div class="authbar" style="margin-bottom:10px">
      <input id="ingestTokenInput" type="password" placeholder="LIVE_STATE_INGEST_TOKEN (start / steer / interrupt)" autocomplete="off" />
      <select id="sessAgent">
        <option value="meridian-cloud">meridian-cloud</option>
        <option value="concierge-audit">concierge-audit</option>
        <option value="voice-bench">voice-bench</option>
      </select>
      <select id="sessModel">
        <option value="pennyd/auto">pennyd/auto</option>
        <option value="pennyd/minimax-m2.7">pennyd/minimax-m2.7</option>
        <option value="pennyd/deepseek-chat">pennyd/deepseek-chat</option>
      </select>
      <select id="sessAuthority">
        <option value="supervised">supervised</option>
        <option value="read-only">read-only</option>
        <option value="autonomous-bounded">autonomous-bounded</option>
      </select>
      <input id="sessMission" type="text" placeholder="Mission objective..." style="flex:1;min-width:220px" />
      <button id="startSessionBtn" type="button">Start Live Session</button>
    </div>
    <div class="authbar" style="margin-bottom:10px">
      <input id="sessIdInput" type="text" placeholder="Active session_id (reconnect from any device)" />
      <button id="attachSessionBtn" type="button">Reconnect WS</button>
      <input id="steerInput" type="text" placeholder="Steer agent mid-flight..." style="flex:1;min-width:220px" />
      <button id="steerBtn" type="button">Steer</button>
      <button id="interruptBtn" type="button">Interrupt</button>
      <button id="resumeBtn" type="button">Resume</button>
    </div>
    <ul id="sessionFeed" class="feed"><li>No live cloud session attached. Start one above or reconnect by session_id.</li></ul>
  </section>

  <section class="grid2">
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <strong>Live Estate Subjects (Durable Object Fold)</strong>
        <span id="asOfVal" style="font-family:var(--mono);font-size:12px;color:var(--muted)">as_of: —</span>
      </div>
      <div style="overflow:auto">
        <table>
          <thead><tr><th>Subject</th><th>Status</th><th>Source</th><th>Timestamp (UTC)</th><th>Value / Reason</th><th>Seq</th></tr></thead>
          <tbody id="subjectBody"><tr><td colspan="6">Loading cloud snapshot...</td></tr></tbody>
        </table>
      </div>
    </div>

    <div style="display:grid;gap:16px;align-content:start">
      <div class="card">
        <strong style="display:block;margin-bottom:8px">Molecular Evidence Inspector</strong>
        <pre id="inspector">Click any subject row to inspect its exact signed/hashed Durable Object record.</pre>
      </div>
      <div class="card">
        <strong style="display:block;margin-bottom:8px">Event-Driven Push Feed (Zero Polling)</strong>
        <ul id="eventFeed" class="feed"><li>Waiting for Durable Object snapshot/push...</li></ul>
      </div>
    </div>
  </section>
</main>
<script>
(() => {
  const WS_PROTO = "estate-bearer";
  let state = { seq: 0, as_of: null, hash: null, subjects: {}, blind: [] };
  let ws = null;
  let reconnectTimer = null;
  let retryMs = 1000;
  let feed = [];

  const $ = (id) => document.getElementById(id);

  function fmtUtc(ts) {
    if (!ts) return "—";
    const ms = typeof ts === "number" ? (ts > 1e12 ? ts : ts * 1000) : Date.parse(String(ts));
    if (!Number.isFinite(ms)) return "—";
    const d = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    const age = d < 60 ? (d + "s") : (d < 3600 ? (Math.floor(d / 60) + "m") : (Math.floor(d / 3600) + "h"));
    return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z (" + age + " ago)";
  }

  function addFeed(msg) {
    feed.unshift("[" + new Date().toISOString().replace("T", " ").slice(0, 19) + "Z] " + msg);
    feed = feed.slice(0, 40);
    $("eventFeed").innerHTML = feed.map((x) => "<li>" + esc(x) + "</li>").join("");
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function render() {
    const q = ($("filterInput").value || "").trim().toLowerCase();
    const sf = $("statusFilter").value;
    const entries = Object.entries(state.subjects || {});
    const direct = entries.filter(([, v]) => v.status === "DIRECT").length;
    const blind = (state.blind || []).length;

    $("kpiTotal").textContent = String(entries.length);
    $("kpiDirect").textContent = String(direct);
    $("kpiBlind").textContent = String(blind);
    $("seqVal").textContent = String(state.seq ?? "—");
    $("hashVal").textContent = state.hash ? String(state.hash).slice(0, 12) : "public-slice";
    $("asOfVal").textContent = "as_of: " + (state.as_of || "—");

    const rows = entries.filter(([k, v]) => {
      if (sf !== "ALL" && v.status !== sf) return false;
      if (!q) return true;
      return k.toLowerCase().includes(q) || String(v.source || "").toLowerCase().includes(q);
    });

    const tbody = $("subjectBody");
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6">No matching subjects in current cloud state.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.slice(0, 250).map(([k, v]) => {
      const cls = v.status === "DIRECT" ? "DIRECT" : (v.status === "BLIND" ? "BLIND" : "OTHER");
      const valText = v.status === "BLIND" ? (v.reason || "BLIND") : JSON.stringify(v.value);
      return '<tr class="row" data-key="' + esc(k) + '">' +
        '<td style="font-family:var(--mono)">' + esc(k) + '</td>' +
        '<td><span class="tag ' + cls + '">' + esc(v.status) + '</span></td>' +
        '<td style="font-family:var(--mono)">' + esc(v.source || "—") + '</td>' +
        '<td style="font-family:var(--mono);white-space:nowrap">' + esc(fmtUtc(v.ts || state.as_of)) + '</td>' +
        '<td style="font-family:var(--mono);max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(valText) + '</td>' +
        '<td style="font-family:var(--mono)">' + esc(v.seq ?? "—") + '</td>' +
      '</tr>';
    }).join("");

    tbody.querySelectorAll("tr.row").forEach((tr) => {
      tr.addEventListener("click", () => {
        const k = tr.getAttribute("data-key");
        $("inspector").textContent = JSON.stringify({ key: k, record: state.subjects[k] }, null, 2);
      });
    });
  }

  async function loadPublicBootstrap() {
    try {
      const h = await fetch("/health", { cache: "no-store" }).then((r) => r.json());
      $("zoneVal").textContent = h.zone || "cloudflare-edge";
    } catch {}
    try {
      const pub = await fetch("/registry.json", { cache: "no-store" }).then((r) => r.json());
      state = pub;
      $("kpiMode").textContent = "PUBLIC (LOCKED)";
      $("connDot").className = "dot";
      addFeed("Public capability slice loaded (seq=" + pub.seq + "). Provide LIVE_STATE_READ_TOKEN for authenticated WebSocket push.");
      render();
    } catch (err) {
      $("connDot").className = "dot blind";
      addFeed("Public bootstrap failed: " + err);
    }
  }

  function connectWs(token) {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (ws) { try { ws.close(); } catch {} ws = null; }
    if (!token) { loadPublicBootstrap(); return; }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = proto + "//" + location.host + "/ws";
    $("transportVal").textContent = "ws-connecting";
    ws = new WebSocket(url, [WS_PROTO, token]);

    ws.addEventListener("open", () => {
      retryMs = 1000;
      $("connDot").className = "dot live";
      $("transportVal").textContent = "ws-push-live";
      $("kpiMode").textContent = "LIVE PUSH";
      addFeed("Authenticated WebSocket connected to EstateLiveStateDO (push-only, zero polling).");
    });

    ws.addEventListener("message", (ev) => {
      if (ev.data === "pong") return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.snapshot) {
          state = msg.snapshot;
          render();
          addFeed("Push " + (msg.type || "update") + " -> seq=" + state.seq + " blind=" + (state.blind || []).length);
        }
      } catch {}
    });

    ws.addEventListener("close", (ev) => {
      $("connDot").className = "dot blind";
      $("transportVal").textContent = "ws-closed(" + ev.code + ")";
      if (ev.code === 1008 || ev.code === 4401) {
        addFeed("WebSocket unauthorized; token rejected.");
        return;
      }
      const saved = sessionStorage.getItem("meridian_live_read_token");
      if (saved) {
        addFeed("WebSocket closed (code=" + ev.code + "); reconnecting in " + Math.round(retryMs / 1000) + "s");
        reconnectTimer = setTimeout(() => connectWs(saved), retryMs);
        retryMs = Math.min(retryMs * 2, 30000);
      }
    });
  }

  $("themeBtn").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "dark";
    document.documentElement.setAttribute("data-theme", cur === "dark" ? "light" : "dark");
  });
  $("filterInput").addEventListener("input", render);
  $("statusFilter").addEventListener("change", render);
  $("connectBtn").addEventListener("click", () => {
    const tok = ($("tokenInput").value || "").trim();
    if (!tok) return;
    sessionStorage.setItem("meridian_live_read_token", tok);
    $("tokenInput").value = "";
    connectWs(tok);
  });
  $("disconnectBtn").addEventListener("click", () => {
    sessionStorage.removeItem("meridian_live_read_token");
    connectWs("");
  });

  let sessWs = null;
  let activeSessionId = "";

  function renderSessionEvents(events, status) {
    $("sessStatusBadge").innerHTML = "session: <strong>" + esc(activeSessionId || "NONE") + " (" + esc(status || "—") + ")</strong>";
    const list = (events || []).slice(-40).reverse();
    $("sessionFeed").innerHTML = list.length
      ? list.map((e) => "<li>[" + esc(fmtUtc(e.ts)) + "] #" + esc(e.seq) + " <b>" + esc(e.kind) + "</b> (" + esc(e.actor) + ") " + esc(JSON.stringify(e.payload)) + "</li>").join("")
      : "<li>Waiting for session events...</li>";
  }

  function attachSessionWs(sessionId) {
    if (!sessionId) return;
    if (sessWs) { try { sessWs.close(); } catch {} sessWs = null; }
    activeSessionId = sessionId;
    $("sessIdInput").value = sessionId;
    const tok = ($("ingestTokenInput").value || sessionStorage.getItem("meridian_live_ingest_token") || sessionStorage.getItem("meridian_live_read_token") || "").trim();
    if (!tok) { addFeed("Provide read or ingest token to attach live session WebSocket."); return; }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const collected = [];
    sessWs = new WebSocket(proto + "//" + location.host + "/sessions/" + encodeURIComponent(sessionId) + "/ws", [WS_PROTO, tok]);
    sessWs.addEventListener("message", (ev) => {
      if (ev.data === "pong") return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "session.snapshot") {
          collected.length = 0;
          (msg.events || []).forEach((x) => collected.push(x));
          renderSessionEvents(collected, msg.meta?.status || "RUNNING");
        } else if (msg.type === "session.event" && msg.event) {
          collected.push(msg.event);
          renderSessionEvents(collected, msg.status || "RUNNING");
        }
      } catch {}
    });
  }

  $("startSessionBtn").addEventListener("click", async () => {
    const tok = ($("ingestTokenInput").value || sessionStorage.getItem("meridian_live_ingest_token") || "").trim();
    const mission = ($("sessMission").value || "").trim();
    if (!tok || !mission) { addFeed("Ingest token and mission are required to start a live cloud session."); return; }
    sessionStorage.setItem("meridian_live_ingest_token", tok);
    const res = await fetch("/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + tok },
      body: JSON.stringify({
        agent: $("sessAgent").value,
        model: $("sessModel").value,
        authority: $("sessAuthority").value,
        mission,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { addFeed("Start session refused (" + res.status + "): " + (body.error || "error")); return; }
    $("sessMission").value = "";
    attachSessionWs(body.session.session_id);
  });

  $("attachSessionBtn").addEventListener("click", () => attachSessionWs(($("sessIdInput").value || "").trim()));
  $("steerBtn").addEventListener("click", () => {
    const msg = ($("steerInput").value || "").trim();
    if (!msg || !sessWs || sessWs.readyState !== 1) return;
    sessWs.send(JSON.stringify({ type: "session.steer", message: msg }));
    $("steerInput").value = "";
  });
  $("interruptBtn").addEventListener("click", () => {
    if (sessWs && sessWs.readyState === 1) sessWs.send(JSON.stringify({ type: "session.interrupt", reason: "founder-ui" }));
  });
  $("resumeBtn").addEventListener("click", () => {
    if (sessWs && sessWs.readyState === 1) sessWs.send(JSON.stringify({ type: "session.resume", reason: "founder-ui" }));
  });

  const existing = sessionStorage.getItem("meridian_live_read_token");
  if (existing) connectWs(existing);
  else loadPublicBootstrap();
})();
</script>
</body>
</html>
`;
