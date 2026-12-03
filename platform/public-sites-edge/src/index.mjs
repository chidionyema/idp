// Public Websites Cloudflare Edge Front-Door (Meridian Intelligence + Mumchimp).
// Fails closed on unmapped hosts or dead upstreams, fails over across multiple
// Meridian origins automatically, and refuses offline holding/525/530 responses.

const DEFAULT_MERIDIAN_ORIGINS = [
  "https://meridian-intelligence-uk.vercel.app",
  "https://merdian-intelligence.vercel.app",
  "https://merian-intelligence.vercel.app",
];

const DEFAULT_MUMCHIMP_ORIGIN =
  "https://chidionyema--mums-concierge-web-web.us-east.modal.run";

const DEFAULT_BRAND_ZONE = "mumchimp.com";

export const FORBIDDEN_BODY_MARKERS = [
  "Store temporarily offline",
  "error code: 525",
  "error code: 530",
];

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
]);

function normalizeHost(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "");
}

function trimTrailingSlashes(str) {
  let out = String(str || "").trim();
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

function parseOrigins(raw, fallback) {
  const list = String(raw || "")
    .split(",")
    .map(trimTrailingSlashes)
    .filter((s) => /^https:\/\//i.test(s));
  return list.length > 0 ? list : fallback;
}

export function resolveSiteRoute(hostname, env = {}) {
  const host = normalizeHost(hostname);
  const estateZone = normalizeHost(env.ESTATE_ZONE || "");
  const brandZone = normalizeHost(env.BRAND_ZONE || DEFAULT_BRAND_ZONE);
  const meridianOrigins = parseOrigins(
    env.MERIDIAN_ORIGINS,
    DEFAULT_MERIDIAN_ORIGINS,
  );
  const mumchimpOrigins = parseOrigins(env.MUMCHIMP_ORIGIN, [
    DEFAULT_MUMCHIMP_ORIGIN,
  ]);

  if (estateZone && (host === estateZone || host === `www.${estateZone}`)) {
    return {
      site: "meridian-web",
      host,
      origins: meridianOrigins,
      rootRewritePath: null,
    };
  }

  if (
    brandZone &&
    (host === brandZone ||
      host === `www.${brandZone}` ||
      host === `concierge.${brandZone}`)
  ) {
    return {
      site: host === `concierge.${brandZone}` ? "mumchimp-concierge" : "mumchimp-web",
      host,
      origins: mumchimpOrigins,
      rootRewritePath: "/concierge/surface",
    };
  }

  return null;
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-edge-worker": "public-sites-edge",
      ...extraHeaders,
    },
  });
}

function buildUpstreamRequest(request, origin, rootRewritePath) {
  const inUrl = new URL(request.url);
  const targetOrigin = new URL(origin);
  const pathname =
    rootRewritePath && (inUrl.pathname === "/" || inUrl.pathname === "")
      ? rootRewritePath
      : inUrl.pathname;
  const outUrl = new URL(pathname + inUrl.search, targetOrigin);

  const headers = new Headers();
  for (const [k, v] of request.headers.entries()) {
    if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
      headers.set(k, v);
    }
  }
  headers.set("x-forwarded-host", inUrl.host);
  headers.set("x-forwarded-proto", "https");
  headers.set("host", targetOrigin.host);

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return new Request(outUrl.toString(), {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
  });
}

function rewriteResponseHeaders(upstreamHeaders, origin, publicHost, meta) {
  const headers = new Headers();
  for (const [k, v] of upstreamHeaders.entries()) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk)) continue;
    if (lk === "location") {
      try {
        const locUrl = new URL(v, origin);
        const origUrl = new URL(origin);
        if (locUrl.host === origUrl.host) {
          locUrl.host = publicHost;
          locUrl.protocol = "https:";
          headers.set(k, locUrl.toString());
          continue;
        }
      } catch {
        // leave relative or malformed location untouched
      }
    }
    headers.set(k, v);
  }
  headers.set("x-edge-worker", "public-sites-edge");
  headers.set("x-edge-site", meta.site);
  headers.set("x-edge-origin-index", String(meta.originIndex));
  headers.set("x-edge-commit", meta.commitSha);
  if (!headers.has("strict-transport-security")) {
    headers.set("strict-transport-security", "max-age=63072000; includeSubDomains; preload");
  }
  return headers;
}

async function isUnhealthyHtmlBody(response) {
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("text/html") && !ct.includes("text/plain")) {
    return { bad: false, body: null };
  }
  const text = await response.text();
  for (const marker of FORBIDDEN_BODY_MARKERS) {
    if (text.includes(marker)) {
      return { bad: true, reason: `forbidden_marker:${marker}`, body: text };
    }
  }
  return { bad: false, body: text };
}

export async function handleRequest(request, env = {}, fetchImpl = fetch) {
  const url = new URL(request.url);
  const host = normalizeHost(url.hostname);
  const commitSha = String(env.COMMIT_SHA || "dev-local");
  const deploymentZone = String(env.DEPLOYMENT_ZONE || "zone-b-cloudflare-edge");
  const estateZone = normalizeHost(env.ESTATE_ZONE || "");
  const brandZone = normalizeHost(env.BRAND_ZONE || DEFAULT_BRAND_ZONE);

  if (url.pathname === "/_edge/health") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
    }
    return jsonResponse({
      ok: true,
      worker: "public-sites-edge",
      commit_sha: commitSha,
      zone: deploymentZone,
      estate_zone: estateZone || null,
      brand_zone: brandZone,
      meridian_origins: parseOrigins(env.MERIDIAN_ORIGINS, DEFAULT_MERIDIAN_ORIGINS).length,
      mumchimp_origins: parseOrigins(env.MUMCHIMP_ORIGIN, [DEFAULT_MUMCHIMP_ORIGIN]).length,
    });
  }

  const route = resolveSiteRoute(host, env);
  if (!route) {
    return jsonResponse({ ok: false, error: "unmapped_host", host }, 404);
  }

  const attempts = [];
  for (let i = 0; i < route.origins.length; i += 1) {
    const origin = route.origins[i];
    try {
      const upstreamReq = buildUpstreamRequest(request, origin, route.rootRewritePath);
      const upstreamRes = await fetchImpl(upstreamReq);
      if (upstreamRes.status >= 500) {
        attempts.push({ origin, status: upstreamRes.status, reason: "upstream_5xx" });
        continue;
      }
      const checked = await isUnhealthyHtmlBody(upstreamRes);
      if (checked.bad) {
        attempts.push({ origin, status: upstreamRes.status, reason: checked.reason });
        continue;
      }
      const headers = rewriteResponseHeaders(upstreamRes.headers, origin, url.host, {
        site: route.site,
        originIndex: i,
        commitSha,
      });
      return new Response(checked.body !== null ? checked.body : upstreamRes.body, {
        status: upstreamRes.status,
        headers,
      });
    } catch (err) {
      attempts.push({
        origin,
        status: 0,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return jsonResponse(
    {
      ok: false,
      error: "all_upstreams_failed",
      site: route.site,
      host,
      attempts,
    },
    503,
  );
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};
