// Cloudflare Edge fronts for retired-OKE hostnames (submit, beast, mcp.meridianlabs.cloud).
// Eliminates Cloudflare HTTP 525 (dead OKE TLS handshake) at the edge without creating a
// second memory store or faking HTTP 200 on unprovisioned backends.

export interface EdgeDoorEnv {
  COMMIT_SHA: string;
  UPSTREAM_MEMORY_URL?: string;
}

const json = (status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });

const PRIVATE_HOST_RE =
  /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0|\[?::1\]?$|172\.(1[6-9]|2\d|3[01])\.)/i;

export function parseUpstreamMemoryOrigin(raw: string | undefined): URL | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || PRIVATE_HOST_RE.test(host) || host === "mcp.meridianlabs.cloud") return null;
  return parsed;
}

export async function handleEdgeDoor(
  req: Request,
  env: EdgeDoorEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Response | null> {
  const url = new URL(req.url);
  const host = url.hostname.toLowerCase();
  const sha = env.COMMIT_SHA || "unknown";

  if (host === "submit.meridianlabs.cloud") {
    if (req.method === "GET" && url.pathname === "/health") {
      return json(200, {
        ok: true,
        service: "submit-edge-door",
        zone: "zone-b-cloudflare-edge",
        commit_sha: sha,
        authority: "lightspeed-promoter",
        canonical_url: "https://lightspeed.meridianlabs.cloud/health",
        oke_retired: true,
      });
    }
    return json(410, {
      ok: false,
      error: "submit_door_superseded_by_lightspeed",
      authority: "lightspeed-promoter",
      canonical_url: "https://lightspeed.meridianlabs.cloud",
      oke_retired: true,
    });
  }

  if (host === "beast.meridianlabs.cloud") {
    if (req.method === "GET" && url.pathname === "/health") {
      return json(200, {
        ok: true,
        service: "beast-edge-door",
        zone: "zone-b-cloudflare-edge",
        commit_sha: sha,
        authority: "live.meridianlabs.cloud",
        canonical_url: "https://live.meridianlabs.cloud/",
        oke_retired: true,
      });
    }
    if (req.method === "GET" && url.pathname === "/") {
      return new Response(null, {
        status: 302,
        headers: {
          Location: "https://live.meridianlabs.cloud/",
          "Cache-Control": "no-store",
        },
      });
    }
    return json(410, {
      ok: false,
      error: "beast_surface_consolidated",
      canonical_url: "https://live.meridianlabs.cloud/",
      oke_retired: true,
    });
  }

  if (host === "mcp.meridianlabs.cloud") {
    const upstream = parseUpstreamMemoryOrigin(env.UPSTREAM_MEMORY_URL);
    if (!upstream) {
      return json(503, {
        ok: false,
        service: "mcp-edge-front",
        zone: "zone-b-cloudflare-edge",
        commit_sha: sha,
        authority: "cloud-postgres",
        status: "AWAITING_OCI_A1_CAPACITY",
        oke_retired: true,
      });
    }
    if (url.pathname !== "/health" && url.pathname !== "/estate/mcp") {
      return json(404, { ok: false, error: "not_found", service: "mcp-edge-front" });
    }
    const target = new URL(url.pathname + url.search, upstream.origin);
    const fwdHeaders = new Headers();
    for (const h of ["authorization", "content-type", "accept", "idempotency-key", "x-request-id"]) {
      const v = req.headers.get(h);
      if (v) fwdHeaders.set(h, v);
    }
    try {
      const upstreamRes = await fetchImpl(target.toString(), {
        method: req.method,
        headers: fwdHeaders,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
        redirect: "manual",
      });
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        headers: {
          "Content-Type": upstreamRes.headers.get("content-type") || "application/json",
          "Cache-Control": "no-store",
          "X-Edge-Front": "mcp-edge-front",
        },
      });
    } catch {
      return json(502, {
        ok: false,
        service: "mcp-edge-front",
        authority: "cloud-postgres",
        error: "upstream_memory_unreachable",
        oke_retired: true,
      });
    }
  }

  return null;
}
