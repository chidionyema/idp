// The cloud's own invariant checks, made from GitHub Actions so the console at
// https://live.meridianlabs.cloud/invariants has readings with every laptop switched off.
//
//   node scripts/invariants-forward.mjs        (needs LIVE_STATE_INGEST_TOKEN)
//
// Each check is one live-state event (kind "invariant", subject = parameter id). The laptop sensor
// (invariant_watch.py) pushes its own readings; when it goes silent the fold turns them BLIND by the
// fold's own rule (twice the declared interval), so no card outlives its sensor.
const SOURCE_CLOUD = "invariants-forward@actions";

async function probe(fetchImpl, url, want) {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    return { code: res.status, ok: res.status === want };
  } catch {
    return { code: null, ok: false };
  }
}

export async function cloudEvents(fetchImpl, nowMs) {
  const checks = [
    ["cloud.router_health", "HOMES", "Cloud router /health", "https://llm.meridianlabs.cloud/health", 200],
    ["cloud.seal_retired", "SEAL", "/seal answers 410 (retired signer)", "https://lifeboat-llm.meridianlabs.cloud/seal", 410],
    ["cloud.live_state_health", "HOMES", "Live-state worker /health", "https://live.meridianlabs.cloud/health", 200],
  ];
  const out = [];
  for (const [id, consoleName, title, url, want] of checks) {
    const r = await probe(fetchImpl, url, want);
    out.push({
      source: SOURCE_CLOUD,
      kind: "invariant",
      subject: id,
      ts: nowMs,
      status: "DIRECT",
      value: {
        status: r.ok ? "GO" : "WARNING",
        title,
        console: consoleName,
        value: r.code === null ? "no answer" : r.code,
        detail: `${url} expected ${want}`,
        checked_at: nowMs / 1000,
        changed_at: null,
      },
      interval_s: 600,
    });
  }
  return out;
}

export async function forward({ fetchImpl = fetch, ingestUrl, token, nowMs = Date.now() }) {
  const events = await cloudEvents(fetchImpl, nowMs);
  const res = await fetchImpl(ingestUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(events),
  });
  return { status: res.status, sent: events.length, body: await res.text() };
}

if (process.argv[1] && process.argv[1].endsWith("invariants-forward.mjs")) {
  const token = process.env.LIVE_STATE_INGEST_TOKEN ?? "";
  if (token === "") {
    console.log("BLIND   invariants-forward  LIVE_STATE_INGEST_TOKEN not set");
    process.exit(2);
  }
  const r = await forward({
    ingestUrl: "https://live.meridianlabs.cloud/append",
    token,
  });
  console.log(`${r.status === 200 ? "ok     " : "FAIL   "} invariants-forward  sent=${r.sent} status=${r.status} ${r.body.slice(0, 200)}`);
  process.exit(r.status === 200 ? 0 : 1);
}
