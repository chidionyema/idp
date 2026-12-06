/**
 * Public-safe Estate Heartbeat & Tempo Flow collector for the Meridian company site.
 *
 * Security & privacy invariants:
 * - Never hardcodes a DNS zone literal (LAW 46): derives target hosts from
 *   MERIDIAN_SITE_URL (or the request origin when running on a public host).
 * - Never forwards raw upstream bodies, headers, tokens, stack traces, or
 *   internal identifiers to visitors.
 * - Fails closed: unreachable or malformed probes report "unavailable", never
 *   fabricated healthy status.
 */

const PROBE_TIMEOUT_MS = 3000;
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function isPublicHostname(host) {
  if (!host || !HOST_RE.test(host)) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".invalid") ||
    host.endsWith(".vercel.app")
  ) {
    return false;
  }
  if (/^\d+(?:\.\d+){3}$/.test(host)) return false;
  return true;
}

export function resolveEstateZone(env = process.env, requestUrl = "") {
  const candidates = [
    env?.MERIDIAN_SITE_URL,
    env?.MERDIAN_SITE_URL,
    env?.MERIAN_SITE_URL,
    requestUrl,
  ];
  for (const raw of candidates) {
    if (!raw || typeof raw !== "string") continue;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
      const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
      if (isPublicHostname(host)) return host;
    } catch {
      // Ignore malformed candidate and try next source.
    }
  }
  return null;
}

export function resolveHeartbeatHref(env = process.env, requestUrl = "") {
  const explicit = env?.MERIDIAN_HEARTBEAT_URL;
  if (typeof explicit === "string" && explicit.trim()) {
    try {
      const parsed = new URL(explicit.trim());
      if (parsed.protocol === "https:" && isPublicHostname(parsed.hostname.toLowerCase())) {
        return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
      }
    } catch {
      // Ignore malformed override.
    }
  }
  const zone = resolveEstateZone(env, requestUrl);
  return zone ? `https://live.${zone}` : null;
}

const PLANE_SPECS = [
  {
    id: "pulse",
    label: "Estate Pulse",
    subdomain: "live",
    path: "/health",
    validate: (body) => Boolean(body && body.ok === true),
    extract: () => ({}),
  },
  {
    id: "router",
    label: "Model Router",
    subdomain: "llm",
    path: "/health",
    validate: (body) => Boolean(body && body.status === "ok"),
    extract: (body) => ({
      configured_roles: Number.isSafeInteger(body?.configured_roles) ? body.configured_roles : null,
      ledger_ok: body?.ledger_ok === true,
    }),
  },
  {
    id: "delivery",
    label: "Delivery Engine",
    subdomain: "lightspeed",
    path: "/health",
    validate: (body) => Boolean(body && body.service === "lightspeed-promoter"),
    extract: () => ({}),
  },
];

async function probePlane(spec, zone, fetchImpl, nowMs) {
  const url = `https://${spec.subdomain}.${zone}${spec.path}`;
  const started = nowMs();
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      headers: {
        accept: "application/json",
        "user-agent": "Meridian-Public-Heartbeat/1.0",
      },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const elapsed = Math.max(1, Math.round(nowMs() - started));
    if (!res.ok) {
      return { id: spec.id, label: spec.label, status: "unavailable", latency_ms: null, meta: {} };
    }
    const body = await res.json().catch(() => null);
    if (!spec.validate(body)) {
      return { id: spec.id, label: spec.label, status: "unavailable", latency_ms: null, meta: {} };
    }
    return { id: spec.id, label: spec.label, status: "operational", latency_ms: elapsed, meta: spec.extract(body) };
  } catch {
    return { id: spec.id, label: spec.label, status: "unavailable", latency_ms: null, meta: {} };
  }
}

async function probeTraceCertificate(zone, fetchImpl) {
  const url = `https://live.${zone}/api/trace/certificate`;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      headers: {
        accept: "application/json",
        "user-agent": "Meridian-Public-Heartbeat/1.0",
      },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    if (!body || typeof body !== "object" || !body.denominator) return null;
    const preds = Array.isArray(body.predicates) ? body.predicates : [];
    const passed = preds.filter((p) => p && p.status === "PASS").length;
    const surfaces = Number.isSafeInteger(body.denominator.surfaces) ? body.denominator.surfaces : null;
    const critical = Number.isSafeInteger(body.denominator.critical) ? body.denominator.critical : null;
    const eventsObserved = Number.isSafeInteger(body.denominator.failures_observed)
      ? body.denominator.failures_observed
      : null;
    if (surfaces === null) return null;
    return {
      surfaces,
      critical,
      events_observed: eventsObserved,
      predicates_passed: passed,
      predicates_total: preds.length,
      computed_at: typeof body.computed_at === "number" ? new Date(body.computed_at).toISOString() : null,
    };
  } catch {
    return null;
  }
}

export async function collectPublicHeartbeat({
  env = process.env,
  requestUrl = "",
  fetchImpl = fetch,
  nowMs = () => Date.now(),
} = {}) {
  const observedAt = new Date(nowMs()).toISOString();
  const zone = resolveEstateZone(env, requestUrl);
  const heartbeatUrl = resolveHeartbeatHref(env, requestUrl);

  if (!zone) {
    return {
      schema: "meridian.public-heartbeat.v1",
      status: "unavailable",
      planes_up: 0,
      planes_total: PLANE_SPECS.length,
      avg_latency_ms: null,
      pulse_bpm: 0,
      observed_at: observedAt,
      heartbeat_url: heartbeatUrl,
      tempo: {
        surfaces_monitored: null,
        critical_surfaces: null,
        events_observed: null,
        router_roles: null,
        predicates_passed: null,
        predicates_total: null,
      },
      planes: PLANE_SPECS.map((spec) => ({
        id: spec.id,
        label: spec.label,
        status: "unavailable",
        latency_ms: null,
      })),
    };
  }

  const [settledRaw, cert] = await Promise.all([
    Promise.all(PLANE_SPECS.map((spec) => probePlane(spec, zone, fetchImpl, nowMs))),
    probeTraceCertificate(zone, fetchImpl),
  ]);

  const routerProbe = settledRaw.find((p) => p.id === "router");
  const planes = settledRaw.map(({ id, label, status, latency_ms }) => ({ id, label, status, latency_ms }));
  const responding = planes.filter((p) => p.status === "operational");
  const planesUp = responding.length;
  const avgLatency = planesUp
    ? Math.round(responding.reduce((sum, p) => sum + (p.latency_ms ?? 0), 0) / planesUp)
    : null;

  let status = "unavailable";
  let pulseBpm = 0;
  if (planesUp === PLANE_SPECS.length) {
    status = "operational";
    pulseBpm = Math.max(60, Math.min(88, Math.round(82 - Math.min(avgLatency ?? 120, 440) / 20)));
  } else if (planesUp > 0) {
    status = "degraded";
    pulseBpm = 46;
  }

  return {
    schema: "meridian.public-heartbeat.v1",
    status,
    planes_up: planesUp,
    planes_total: PLANE_SPECS.length,
    avg_latency_ms: avgLatency,
    pulse_bpm: pulseBpm,
    observed_at: observedAt,
    heartbeat_url: heartbeatUrl,
    tempo: {
      surfaces_monitored: cert?.surfaces ?? null,
      critical_surfaces: cert?.critical ?? null,
      events_observed: cert?.events_observed ?? null,
      router_roles: routerProbe?.meta?.configured_roles ?? null,
      predicates_passed: cert?.predicates_passed ?? null,
      predicates_total: cert?.predicates_total ?? null,
    },
    planes,
  };
}
