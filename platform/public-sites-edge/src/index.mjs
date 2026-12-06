// Public Websites Cloudflare Edge Front-Door (Meridian Intelligence + Mumchimp).
// Fails closed on unmapped hosts or dead upstreams, fails over across multiple
// Meridian origins automatically, and refuses offline holding/525/530 responses.

const DEFAULT_MERIDIAN_ORIGINS = [
  "https://meridian-intelligence-uk.vercel.app",
  "https://merdian-intelligence.vercel.app",
  "https://merian-intelligence.vercel.app",
];

const DEFAULT_CONCIERGE_ORIGIN =
  "https://chidionyema--mums-concierge-web-web.us-east.modal.run";

const DEFAULT_BRAND_ZONE = "mumchimp.com";

export const FORBIDDEN_BODY_MARKERS = [
  "Store temporarily offline",
  "briefly offline while it moves to new infrastructure",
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

// A configured upstream is admitted only as a bare https origin: no userinfo,
// no path, no query, no fragment. Anything else is dropped (fail closed), so a
// mis-typed or hostile config value can never widen where the edge forwards.
export function strictOrigin(raw) {
  const s = trimTrailingSlashes(raw);
  if (!/^https:\/\//i.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !u.hostname) return null;
  if (u.username || u.password) return null;
  if (u.pathname !== "/" || u.search || u.hash) return null;
  return u.origin;
}

function parseOrigins(raw, fallback) {
  const list = String(raw || "")
    .split(",")
    .map(strictOrigin)
    .filter(Boolean);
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
  const conciergeOrigins = parseOrigins(
    env.MUMCHIMP_CONCIERGE_ORIGIN || env.MUMCHIMP_ORIGIN,
    [DEFAULT_CONCIERGE_ORIGIN],
  );
  const shopOrigins = parseOrigins(env.MUMCHIMP_SHOP_ORIGIN, []);
  const apiOrigins = parseOrigins(env.MUMCHIMP_API_ORIGIN, []);

  if (estateZone && (host === estateZone || host === `www.${estateZone}`)) {
    return {
      site: "meridian-web",
      host,
      origins: meridianOrigins,
      rootRewritePath: null,
    };
  }

  if (brandZone && host === `concierge.${brandZone}`) {
    return {
      site: "mumchimp-concierge",
      host,
      origins: conciergeOrigins,
      rootRewritePath: "/concierge/surface",
    };
  }

  // Never point the public storefront apex/www at Mum's private concierge surface.
  // Only route apex/www once the real Mumchimp storefront origin is configured.
  if (
    brandZone &&
    shopOrigins.length > 0 &&
    (host === brandZone || host === `www.${brandZone}`)
  ) {
    return {
      site: "mumchimp-shop",
      host,
      origins: shopOrigins,
      rootRewritePath: null,
    };
  }

  if (brandZone && apiOrigins.length > 0 && host === `api.${brandZone}`) {
    return {
      site: "mumchimp-api",
      host,
      origins: apiOrigins,
      rootRewritePath: null,
    };
  }

  return null;
}

async function handleMeridianContact(request, env, estateZone, fetchImpl) {
  const ingestToken = String(env.LIVE_STATE_INGEST_TOKEN || "").trim();
  const liveBase = trimTrailingSlashes(
    env.LIVE_STATE_URL || (estateZone ? `https://live.${estateZone}` : ""),
  );
  if (!ingestToken || !liveBase) return null;

  if (request.method === "GET") {
    return jsonResponse({
      ok: true,
      acceptingEnquiries: true,
      via: "public-sites-edge",
    });
  }
  if (request.method !== "POST") {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }
  const name = String(body?.name || "").trim().slice(0, 120);
  const email = String(body?.email || "").trim().slice(0, 160);
  const message = String(body?.message || body?.enquiry || "").trim().slice(0, 2000);
  if (!email || !email.includes("@") || !message) {
    return jsonResponse(
      { ok: false, error: "email_and_message_required" },
      400,
    );
  }
  const enquiryId = `enq-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    const res = await fetchImpl(`${liveBase}/append`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ingestToken}`,
      },
      body: JSON.stringify({
        source: "public-sites-edge",
        kind: "meridian.enquiry",
        subject: enquiryId,
        status: "DIRECT",
        ts: Date.now(),
        interval_s: 30 * 24 * 3600,
        value: { enquiry_id: enquiryId, name, email, message },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return jsonResponse({ ok: false, error: "enquiry_store_failed" }, 503);
    }
    return jsonResponse({ ok: true, accepted: true, enquiry_id: enquiryId });
  } catch {
    return jsonResponse({ ok: false, error: "enquiry_store_unreachable" }, 503);
  }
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

// Upstream-origin preservation: the outbound URL is built by assigning the
// path and query onto the configured origin, never by resolving request text
// against it. Resolution would let "//evil/x", "/\\evil/x" or "/..//evil/x"
// (which the URL parser normalises to "//evil/x") become a network-path
// reference and turn the edge into an open proxy.
export function buildUpstreamUrl(requestUrl, origin, rootRewritePath = null) {
  const inUrl = new URL(requestUrl);
  const targetOrigin = new URL(origin);
  const pathname =
    rootRewritePath && (inUrl.pathname === "/" || inUrl.pathname === "")
      ? rootRewritePath
      : inUrl.pathname;
  const outUrl = new URL(targetOrigin.origin);
  outUrl.pathname = pathname;
  outUrl.search = inUrl.search;
  if (outUrl.origin !== targetOrigin.origin) {
    throw new Error("upstream_origin_escape");
  }
  return outUrl;
}

function buildUpstreamRequest(request, origin, rootRewritePath) {
  const inUrl = new URL(request.url);
  const targetOrigin = new URL(origin);
  const outUrl = buildUpstreamUrl(request.url, origin, rootRewritePath);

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
      concierge_origins: parseOrigins(
        env.MUMCHIMP_CONCIERGE_ORIGIN || env.MUMCHIMP_ORIGIN,
        [DEFAULT_CONCIERGE_ORIGIN],
      ).length,
      shop_origins: parseOrigins(env.MUMCHIMP_SHOP_ORIGIN, []).length,
      api_origins: parseOrigins(env.MUMCHIMP_API_ORIGIN, []).length,
      contact_edge_enabled: Boolean(env.LIVE_STATE_INGEST_TOKEN && (env.LIVE_STATE_URL || estateZone)),
    });
  }

  const route = resolveSiteRoute(host, env);
  if (!route) {
    return jsonResponse({ ok: false, error: "unmapped_host", host }, 404);
  }

  if (route.site === "meridian-web" && (env.MERIDIAN_WEB || env.MERIDIAN_NATIVE_REQUIRED === "true")) {
    if (!env.MERIDIAN_WEB) return jsonResponse({ ok: false, error: "native_meridian_binding_missing" }, 503);
    try {
      // A binding is an account-local capability, not an external hostname.
      // Preserve original host, query, body and trusted Cloudflare ingress headers.
      return await env.MERIDIAN_WEB.fetch(request);
    } catch {
      // Never fall through to legacy Vercel or replay a contact submission.
      return jsonResponse({ ok: false, error: "native_meridian_unavailable" }, 503);
    }
  }

  if (route.site === "meridian-web" && url.pathname === "/api/contact") {
    const contactRes = await handleMeridianContact(request, env, estateZone, fetchImpl);
    if (contactRes) return contactRes;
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
