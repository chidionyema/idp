// Pure deterministic projection for Workstream 03 (Fleet Reactor) over AgentSessionDO +
// EstateLiveStateDO (`estate-live-state.v1`).
//
// Supersedes laptop-bound FleetReactorApp polling (`127.0.0.1:8799`, 2s setInterval) with
// zero-polling Cloudflare Edge WebSocket steering (`wss://live.meridianlabs.cloud/sessions/:id/ws`).

export const FLEET_REACTOR_SCHEMA = "fleet-reactor.v1";
export const SESSION_STALE_MS = 300_000; // 5 minutes without event heartbeat

function safeObj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function ageSeconds(rec, now) {
  const ts = rec?.last_seen_ts ?? rec?.ts;
  return typeof ts === "number" && Number.isFinite(ts) ? Math.max(0, Math.round((now - ts) / 1000)) : null;
}

/**
 * Project live cloud workforce sessions, Legion lanes, hosts, topology graph, and blast radius
 * from an `estate-live-state.v1` snapshot. Pure and deterministic: caller passes (snapshot, now).
 */
export function projectFleetReactor(snapshot, now = Date.now()) {
  const subjects = safeObj(snapshot?.subjects);
  const sessions = [];
  const lanes = [];
  const hosts = [];

  for (const [key, rec] of Object.entries(subjects)) {
    const val = safeObj(rec?.value);
    const ageS = ageSeconds(rec, now);

    if (key.startsWith("agent-session:")) {
      const sessionId = key.slice("agent-session:".length);
      const rawStatus = String(val.status || (rec?.status === "BLIND" ? "BLIND" : "UNKNOWN")).toUpperCase();
      const active = rawStatus === "RUNNING" || rawStatus === "INTERRUPTED";
      const stale = active && ageS !== null && ageS * 1000 > SESSION_STALE_MS;
      const encoded = encodeURIComponent(sessionId);

      sessions.push({
        session_id: sessionId,
        key,
        agent: String(val.agent || "unknown"),
        model: String(val.model || "unknown"),
        authority: String(val.authority || "declared"),
        status: rawStatus,
        do_status: rec?.status ?? "BLIND",
        mission: String(val.mission || ""),
        age_s: ageS,
        stale,
        steerable: rawStatus === "RUNNING" || rawStatus === "INTERRUPTED",
        controls: {
          ws: `/sessions/${encoded}/ws`,
          steer: `/sessions/${encoded}/steer`,
          interrupt: `/sessions/${encoded}/interrupt`,
          resume: `/sessions/${encoded}/resume`,
        },
      });
    } else if (key.startsWith("legion-lane:") || key.startsWith("legion-muster:")) {
      lanes.push({
        key,
        id: key.slice(key.indexOf(":") + 1),
        kind: key.slice(0, key.indexOf(":")),
        status: rec?.status ?? "BLIND",
        state: String(val.state || val.status || (rec?.status === "BLIND" ? "BLIND" : "DIRECT")),
        owner: String(val.owner || val.agent || "unassigned"),
        age_s: ageS,
      });
    } else if (key.startsWith("host:")) {
      hosts.push({
        key,
        id: key.slice("host:".length),
        status: rec?.status ?? "BLIND",
        age_s: ageS,
        reason: rec?.status === "BLIND" ? String(rec?.reason || "host probe silent") : null,
      });
    }
  }

  sessions.sort((a, b) => (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0));
  lanes.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  hosts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const running = sessions.filter((s) => s.status === "RUNNING").length;
  const interrupted = sessions.filter((s) => s.status === "INTERRUPTED").length;
  const staleCount = sessions.filter((s) => s.stale).length;

  // Topology graph anchored on Cloudflare Edge Durable Objects (never a laptop)
  const nodes = [
    { id: "edge:live-state-do", label: "EstateLiveStateDO", role: "spine", status: snapshot ? "DIRECT" : "BLIND" },
    { id: "edge:agent-session-do", label: "AgentSessionDO", role: "session-spine", status: sessions.length > 0 ? "DIRECT" : "BLIND" },
    { id: "edge:router", label: "llm.meridianlabs.cloud", role: "router", status: subjects["capability-registry:main"]?.status === "DIRECT" ? "DIRECT" : "BLIND" },
    ...sessions.map((s) => ({
      id: `session:${s.session_id}`,
      label: `${s.agent} (${s.session_id})`,
      role: "worker-session",
      status: s.stale ? "STALE" : s.status,
    })),
    ...lanes.map((l) => ({
      id: `lane:${l.id}`,
      label: l.id,
      role: "legion-lane",
      status: l.status,
    })),
  ];

  const edges = [
    { from: "edge:live-state-do", to: "edge:agent-session-do", relation: "indexes" },
    ...sessions.map((s) => ({
      from: "edge:agent-session-do",
      to: `session:${s.session_id}`,
      relation: "steers-ws",
    })),
    ...lanes.map((l) => ({
      from: "edge:live-state-do",
      to: `lane:${l.id}`,
      relation: "tracks",
    })),
  ];

  // Blast-radius calculation: dependents reachable from any node
  const dependentsOf = (rootId) => {
    const visited = new Set();
    const queue = [rootId];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const e of edges) {
        if (e.from === cur && !visited.has(e.to)) {
          visited.add(e.to);
          queue.push(e.to);
        }
      }
    }
    return [...visited].sort();
  };

  const blastRadius = {
    "edge:live-state-do": dependentsOf("edge:live-state-do"),
    "edge:agent-session-do": dependentsOf("edge:agent-session-do"),
  };

  return {
    schema: FLEET_REACTOR_SCHEMA,
    generated_at: now,
    transport: {
      mode: "wss-push",
      polling_interval_ms: 0,
      ws_protocol: "estate-bearer",
    },
    summary: {
      sessions_total: sessions.length,
      sessions_running: running,
      sessions_interrupted: interrupted,
      sessions_stale: staleCount,
      lanes_total: lanes.length,
      hosts_total: hosts.length,
      workforce_status: sessions.length > 0 || lanes.length > 0 ? "DIRECT" : "BLIND",
    },
    sessions,
    lanes,
    hosts,
    topology: { nodes, edges },
    blast_radius: blastRadius,
  };
}
