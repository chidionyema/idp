import { SCHEMA, canonical } from "./fold.mjs";
import { EstateLiveStateDO } from "./live-state-do.mjs";

export { EstateLiveStateDO };

const HOST_SERVICES = Object.freeze({
  submit: "submit-edge",
  mcp: "mcp-edge",
  beast: "beast-edge",
});

const MANAGED_DOORS = Object.freeze(["live", "submit", "mcp", "beast"]);

const json = (body, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compare two secrets without leaking where they differ: hash both, then compare the digests. */
async function sameSecret(given, wanted) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(wanted)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Fail closed: a missing secret refuses every caller, it never lets them in. */
async function authorize(request, secret) {
  if (typeof secret !== "string" || secret.length === 0) return { ok: false, status: 503, error: "secret not provisioned" };
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (given.length === 0 || !(await sameSecret(given, secret))) return { ok: false, status: 401, error: "unauthorized" };
  return { ok: true };
}

function serviceForHost(hostname) {
  const prefix = String(hostname || "").toLowerCase().split(".")[0];
  return HOST_SERVICES[prefix] ?? null;
}

async function readSnapshot(stub) {
  const res = await stub.fetch(new Request("https://do.internal/snapshot", { method: "GET" }));
  return res.json();
}

function summarizeInfra(snap, env, hostname) {
  const subjects = snap && typeof snap.subjects === "object" && snap.subjects ? snap.subjects : {};
  const keys = Object.keys(subjects);
  const blindKeys = Array.isArray(snap?.blind) ? snap.blind : [];
  const directCount = keys.filter((k) => subjects[k]?.status === "DIRECT").length;
  const evalEntries = keys
    .filter((k) => k.startsWith("session_eval:") && subjects[k]?.status === "DIRECT" && typeof subjects[k]?.value?.score === "number")
    .map((k) => ({ subject: k.slice("session_eval:".length), ...subjects[k].value, ts: subjects[k].ts, seq: subjects[k].seq }))
    .sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
  const evalCount = evalEntries.length;
  const avgScore = evalCount > 0 ? Math.round((evalEntries.reduce((acc, e) => acc + e.score, 0) / evalCount) * 100) / 100 : null;
  const lowClasses = [...new Set(evalEntries.filter((e) => e.score < 8 && e.root_class).map((e) => e.root_class))];
  return {
    ok: true,
    schema: SCHEMA,
    service: serviceForHost(hostname) ?? "live-state-edge",
    host: hostname,
    zone: env.DEPLOYMENT_ZONE ?? null,
    commit_sha: env.COMMIT_SHA ?? null,
    doors: [...MANAGED_DOORS],
    live_state: {
      seq: snap?.seq ?? 0,
      hash: snap?.hash ?? null,
      as_of: snap?.as_of ?? null,
      subjects_count: keys.length,
      direct_count: directCount,
      blind_count: blindKeys.length,
      blind_keys: blindKeys,
    },
    founder_eval: {
      count: evalCount,
      mean_score_out_of_10: avgScore,
      open_improvement_classes: lowClasses,
      recent: evalEntries.slice(0, 10),
    },
  };
}

async function handleEval(request, stub) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: "body is not JSON" }, 400);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return json({ error: "eval must be a JSON object" }, 400);
  }
  const score = Number(payload.score);
  if (!Number.isFinite(score) || score < 0 || score > 10) {
    return json({ error: "score must be a number between 0 and 10" }, 422);
  }
  const sessionId = typeof payload.session_id === "string" && payload.session_id.trim() ? payload.session_id.trim() : "";
  if (!sessionId) {
    return json({ error: "session_id is required" }, 422);
  }
  const surface = typeof payload.surface === "string" && payload.surface.trim() ? payload.surface.trim() : "unknown";
  const note = typeof payload.note === "string" ? payload.note.trim().slice(0, 1000) : "";
  const rootClass = typeof payload.root_class === "string" ? payload.root_class.trim().slice(0, 120) : "";
  const record = {
    session_id: sessionId,
    score: Math.round(score * 100) / 100,
    surface,
    note,
    root_class: rootClass || null,
  };
  const digest = await sha256Hex(canonical(record));
  const event = {
    source: `founder-eval:${surface}`,
    kind: "session_eval",
    subject: sessionId,
    status: "DIRECT",
    value: { ...record, sha256: digest },
    interval_s: 86400 * 30,
  };
  const appendRes = await stub.fetch(
    new Request("https://do.internal/append", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  const appendBody = await appendRes.json();
  if (!appendRes.ok) return json({ error: "eval persist failed", detail: appendBody }, appendRes.status);
  return json(
    {
      ok: true,
      service: "founder-eval-edge",
      session_id: sessionId,
      score: record.score,
      surface,
      eval_sha256: digest,
      seq: appendBody.seq,
    },
    201,
  );
}

async function handlePacket(request, stub) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: "body is not JSON" }, 400);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return json({ error: "packet must be a JSON object" }, 400);
  }
  const canonicalText = canonical(payload);
  const digest = await sha256Hex(canonicalText);
  const subject = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : `pkt-${digest.slice(0, 16)}`;
  const event = {
    source: "submit-edge",
    kind: "packet",
    subject,
    status: "DIRECT",
    value: {
      sha256: digest,
      bytes: canonicalText.length,
      keys: Object.keys(payload).sort(),
    },
    interval_s: 3600,
  };
  const appendRes = await stub.fetch(
    new Request("https://do.internal/append", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  const appendBody = await appendRes.json();
  if (!appendRes.ok) return json({ error: "packet persist failed", detail: appendBody }, appendRes.status);
  return json(
    {
      ok: true,
      service: "submit-edge",
      subject,
      packet_sha256: digest,
      seq: appendBody.seq,
    },
    201,
  );
}

async function handleMcp(request, stub, env, hostname) {
  let rpc;
  try {
    rpc = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  if (rpc === null || typeof rpc !== "object" || Array.isArray(rpc)) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
  }
  const id = rpc.id ?? null;
  const method = rpc.method;
  if (method === "initialize") {
    return json({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "estate-mcp-edge", version: env.COMMIT_SHA ?? "dev-local" },
        capabilities: { tools: {} },
      },
    });
  }
  if (method === "tools/list") {
    return json({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: "estate_infra_status",
            description: "Return live edge door topology and Durable Object state summary.",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "estate_live_state_snapshot",
            description: "Return full live EstateLiveStateDO snapshot with SHA-256 hash.",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "estate_session_eval_summary",
            description: "Return rolling Founder 0-10 session evaluations and open improvement classes.",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
  }
  if (method === "tools/call") {
    const name = rpc.params?.name;
    const snap = await readSnapshot(stub);
    if (name === "estate_infra_status") {
      const summary = summarizeInfra(snap, env, hostname);
      return json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(summary) }], structuredContent: summary },
      });
    }
    if (name === "estate_live_state_snapshot") {
      return json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(snap) }], structuredContent: snap },
      });
    }
    if (name === "estate_session_eval_summary") {
      const evalSummary = summarizeInfra(snap, env, hostname).founder_eval;
      return json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(evalSummary) }], structuredContent: evalSummary },
      });
    }
    return json({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${String(name)}` } }, 404);
  }
  return json({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(method)}` } }, 404);
}

function renderBoardHtml(hostname) {
  const safeHost = String(hostname || "live").replace(/[^a-zA-Z0-9.-]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Estate Live Infra HUD - ${safeHost}</title>
<style>
  :root { color-scheme: dark; --bg: #0b0f14; --panel: #121923; --ok: #22c55e; --bad: #ef4444; --warn: #f59e0b; --text: #e5edf5; --muted: #8b9bb4; }
  body { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--bg); color: var(--text); padding: 20px; }
  h1 { margin: 0 0 6px; font-size: 18px; letter-spacing: 0.04em; }
  .sub { color: var(--muted); font-size: 12px; margin-bottom: 18px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .card { background: var(--panel); border: 1px solid #1f2b3a; border-radius: 8px; padding: 14px; }
  .label { color: var(--muted); font-size: 11px; text-transform: uppercase; }
  .val { font-size: 20px; margin-top: 4px; font-weight: 700; }
  .ok { color: var(--ok); } .bad { color: var(--bad); } .warn { color: var(--warn); }
  table { width: 100%; border-collapse: collapse; background: var(--panel); border-radius: 8px; overflow: hidden; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #1f2b3a; font-size: 13px; }
  th { color: var(--muted); font-size: 11px; text-transform: uppercase; }
</style>
</head>
<body>
  <h1>ESTATE EXTREME INFRA HUD</h1>
  <div class="sub" id="meta">Loading live control plane state...</div>
  <div class="grid" id="cards"></div>
  <table>
    <thead><tr><th>Edge Door</th><th>Status</th><th>Service / Detail</th></tr></thead>
    <tbody id="doors"></tbody>
  </table>
  <h2 style="margin-top:22px;font-size:15px;">FOUNDER SESSION EVALUATION (0-10 LAW)</h2>
  <div class="sub" id="eval-meta">Loading Founder session ratings...</div>
  <div class="card" style="margin-bottom:14px;">
    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
      <input id="ev-session" placeholder="session_id" style="background:#0b0f14;color:#e5edf5;border:1px solid #2b3a4e;border-radius:4px;padding:6px 8px;" />
      <input id="ev-score" type="number" min="0" max="10" step="0.5" placeholder="0-10" style="width:76px;background:#0b0f14;color:#e5edf5;border:1px solid #2b3a4e;border-radius:4px;padding:6px 8px;" />
      <input id="ev-surface" value="browser-hud" placeholder="surface" style="width:120px;background:#0b0f14;color:#e5edf5;border:1px solid #2b3a4e;border-radius:4px;padding:6px 8px;" />
      <input id="ev-class" placeholder="root_class (if < 8)" style="background:#0b0f14;color:#e5edf5;border:1px solid #2b3a4e;border-radius:4px;padding:6px 8px;" />
      <input id="ev-note" placeholder="verdict / learning note" style="flex:1;min-width:180px;background:#0b0f14;color:#e5edf5;border:1px solid #2b3a4e;border-radius:4px;padding:6px 8px;" />
      <input id="ev-token" type="password" placeholder="ingest bearer token" style="width:150px;background:#0b0f14;color:#e5edf5;border:1px solid #2b3a4e;border-radius:4px;padding:6px 8px;" />
      <button id="ev-submit" style="background:#22c55e;color:#08120c;border:none;border-radius:4px;padding:7px 12px;font-weight:700;cursor:pointer;">Rate /10</button>
    </div>
    <div id="ev-result" class="sub" style="margin:8px 0 0;"></div>
  </div>
  <table>
    <thead><tr><th>Session</th><th>Score /10</th><th>Surface</th><th>Root Class</th><th>Note</th></tr></thead>
    <tbody id="evals"></tbody>
  </table>
<script>
const DOORS = ["llm", "lifeboat-llm", "live", "submit", "mcp", "beast"];
const parts = location.hostname.split(".");
const zone = parts.length >= 2 ? parts.slice(1).join(".") : location.hostname;
async function refresh() {
  const infra = await fetch("/infra").then((r) => r.json());
  const ls = infra.live_state || {};
  const fe = infra.founder_eval || {};
  document.getElementById("meta").textContent =
    "host=" + infra.host + " | zone=" + infra.zone + " | sha=" + infra.commit_sha + " | seq=" + ls.seq + " | hash=" + String(ls.hash || "").slice(0, 16);
  document.getElementById("cards").innerHTML = [
    ["DO Sequence", ls.seq ?? 0, "ok"],
    ["Direct Subjects", ls.direct_count ?? 0, "ok"],
    ["Blind Subjects", ls.blind_count ?? 0, (ls.blind_count || 0) > 0 ? "warn" : "ok"],
    ["Founder Mean /10", fe.mean_score_out_of_10 == null ? "NONE" : fe.mean_score_out_of_10 + "/10", (fe.mean_score_out_of_10 ?? 10) >= 8 ? "ok" : "warn"],
  ].map(([l, v, c]) => '<div class="card"><div class="label">' + l + '</div><div class="val ' + c + '">' + v + '</div></div>').join("");
  document.getElementById("eval-meta").textContent =
    "rated=" + (fe.count || 0) + " | open_improvement_classes=" + ((fe.open_improvement_classes || []).join(", ") || "none");
  document.getElementById("evals").innerHTML = (fe.recent || []).map((e) =>
    '<tr><td>' + e.session_id + '</td><td class="' + (e.score >= 8 ? "ok" : "warn") + '">' + e.score + '/10</td><td>' + e.surface + '</td><td>' + (e.root_class || "-") + '</td><td>' + (e.note || "") + '</td></tr>'
  ).join("") || '<tr><td colspan="5">No session evaluations recorded yet.</td></tr>';
  const rows = await Promise.all(DOORS.map(async (d) => {
    const url = "https://" + d + "." + zone + "/health";
    try {
      const r = await fetch(url);
      const b = await r.json().catch(() => ({}));
      return [d + "." + zone, "HTTP " + r.status, b.service || b.status || b.schema || "ok", r.ok ? "ok" : "bad"];
    } catch (e) {
      return [d + "." + zone, "UNREACHABLE", String(e.message || e), "bad"];
    }
  }));
  document.getElementById("doors").innerHTML = rows.map(([h, s, detail, cls]) =>
    '<tr><td>' + h + '</td><td class="' + cls + '">' + s + '</td><td>' + detail + '</td></tr>'
  ).join("");
}
document.getElementById("ev-submit").addEventListener("click", async () => {
  const token = document.getElementById("ev-token").value.trim();
  const res = await fetch("/eval", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    body: JSON.stringify({
      session_id: document.getElementById("ev-session").value.trim(),
      score: Number(document.getElementById("ev-score").value),
      surface: document.getElementById("ev-surface").value.trim(),
      root_class: document.getElementById("ev-class").value.trim(),
      note: document.getElementById("ev-note").value.trim(),
    }),
  });
  const body = await res.json().catch(() => ({}));
  document.getElementById("ev-result").textContent = "HTTP " + res.status + " " + JSON.stringify(body);
  if (res.ok) refresh();
});
refresh();
setInterval(refresh, 15000);
</script>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname, hostname } = url;
    const hostService = serviceForHost(hostname);

    if (pathname === "/health" && request.method === "GET") {
      const base = {
        ok: true,
        schema: SCHEMA,
        zone: env.DEPLOYMENT_ZONE ?? null,
        commit_sha: env.COMMIT_SHA ?? null,
      };
      if (hostService !== null) {
        return json(
          { ...base, service: hostService, host: hostname },
          200,
          { "access-control-allow-origin": "*" },
        );
      }
      return json(base, 200, { "access-control-allow-origin": "*" });
    }

    const stub = env.LIVE_STATE.get(env.LIVE_STATE.idFromName("estate"));

    if (pathname === "/infra" && request.method === "GET") {
      const snap = await readSnapshot(stub);
      return json(summarizeInfra(snap, env, hostname), 200, { "access-control-allow-origin": "*" });
    }
    if (pathname === "/board" && request.method === "GET") {
      return new Response(renderBoardHtml(hostname), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (pathname === "/packet" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      return auth.ok ? handlePacket(request, stub) : json({ error: auth.error }, auth.status);
    }
    if (pathname === "/eval" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      return auth.ok ? handleEval(request, stub) : json({ error: auth.error }, auth.status);
    }
    if (pathname === "/mcp" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_READ_TOKEN);
      return auth.ok ? handleMcp(request, stub, env, hostname) : json({ error: auth.error }, auth.status);
    }
    if (pathname === "/append" && request.method === "POST") {
      const auth = await authorize(request, env.LIVE_STATE_INGEST_TOKEN);
      return auth.ok ? stub.fetch(request) : json({ error: auth.error }, auth.status);
    }
    if ((pathname === "/snapshot" && request.method === "GET") || pathname === "/ws") {
      const auth = await authorize(request, env.LIVE_STATE_READ_TOKEN);
      return auth.ok ? stub.fetch(request) : json({ error: auth.error }, auth.status);
    }
    return json({ error: "not found" }, 404);
  },
};
