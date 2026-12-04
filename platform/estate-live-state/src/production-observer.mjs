// The independent effect observer (#9284, Meridian 2300: "These proofs must have distinct provenance
// and cannot simply be three agents interpreting the same CI result"). production-proof.yml proves
// production from a GitHub runner and publishes each surface's contract (identity URL and field, the
// commit it must run, and every probe with the text its answer must carry) to this live state as
// production:<surface>. This module re-reads the same contract from the Cloudflare edge, on the
// worker's own clock, and records what it saw as observed:<surface> with source edge-observer. Two
// networks, two identities, one contract: a surface is fit only when both agree.

const OBSERVE_EVERY_MIN = 15;

async function readText(fetchImpl, url) {
  try {
    const r = await fetchImpl(url, { headers: { "user-agent": "estate-edge-observer" }, cf: { cacheTtl: 0 } });
    return { status: r.status, body: (await r.text()).slice(0, 262144) };
  } catch (e) {
    return { status: 0, body: "", why: String(e && e.name ? e.name : e) };
  }
}

/** One surface's contract, observed. Pure apart from fetchImpl. */
export async function observeSurface(surface, value, fetchImpl) {
  const out = { surface, identity: null, probes: [], ok: false };
  const id = value && value.identity;
  if (id && id.url && id.field) {
    const { status, body } = await readText(fetchImpl, id.url);
    let running = null;
    try { running = JSON.parse(body)[id.field] ?? null; } catch { running = null; }
    out.identity = { url: id.url, status, running, expected: value.sha };
    if (running !== value.sha) {
      out.reason = `the edge sees ${running || `no ${id.field} (HTTP ${status})`}, not ${value.sha}`;
      return out;
    }
  }
  for (const p of (value && value.probes) || []) {
    const { status, body } = await readText(fetchImpl, p.url);
    const carries = p.contains ? body.includes(p.contains) : true;
    out.probes.push({ url: p.url, status, ...(p.contains ? { contains: p.contains, contains_ok: carries } : {}) });
    if (status !== 200 || !carries) {
      out.reason = status !== 200 ? `${p.url} answered HTTP ${status} at the edge` : `${p.url} does not carry ${JSON.stringify(p.contains)} at the edge`;
      return out;
    }
  }
  if (!id) {
    out.reason = "no identity in the contract: the edge cannot say what production runs";
    return out;
  }
  out.ok = true;
  return out;
}

/** Events for every production:<surface> contract in the snapshot. */
export async function observe(snapshot, fetchImpl, now = Date.now()) {
  const events = [];
  for (const [key, s] of Object.entries((snapshot && snapshot.subjects) || {})) {
    if (!key.startsWith("production:") || !s || !s.value || !s.value.sha) continue;
    const surface = key.slice("production:".length);
    const o = await observeSurface(surface, s.value, fetchImpl);
    events.push({
      source: "edge-observer",
      kind: "observed",
      subject: surface,
      status: o.ok ? "DIRECT" : "FAIL",
      ts: now,
      interval_s: OBSERVE_EVERY_MIN * 60 * 2,
      value: { sha: s.value.sha, identity: o.identity, probes: o.probes },
      ...(o.ok ? {} : { reason: o.reason }),
    });
  }
  return events;
}

/** The scheduled entry: every OBSERVE_EVERY_MIN minutes, observe and append. */
export async function runObserver(stub, fetchImpl, now = Date.now()) {
  if (Math.floor(now / 60000) % OBSERVE_EVERY_MIN !== 0) return { skipped: true };
  const snap = await (await stub.fetch(new Request("https://live-state/snapshot"))).json();
  const events = await observe(snap, fetchImpl, now);
  if (events.length === 0) return { observed: 0 };
  const r = await stub.fetch(
    new Request("https://live-state/append", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(events) }),
  );
  return { observed: events.length, status: r.status };
}
