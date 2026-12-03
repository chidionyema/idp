#!/usr/bin/env node
// Idempotent Cloudflare DNS + Worker Route Reconciler for Public Websites.
// Replaces dead retired-OKE A/CNAME records and offline GitHub Pages records
// with Cloudflare-proxied AAAA 100:: records + Worker routes to public-sites-edge.

const CF_API = "https://api.cloudflare.com/client/v4";
const EDGE_PLACEHOLDER_AAAA = "100::";
const SCRIPT_NAME = "public-sites-edge";

export function planDnsReconciliation(existingRecords, hostnames) {
  const actions = [];
  for (const rawHost of hostnames) {
    const host = rawHost.toLowerCase();
    const matching = existingRecords.filter(
      (r) =>
        String(r.name || "").toLowerCase() === host &&
        ["A", "AAAA", "CNAME"].includes(String(r.type || "").toUpperCase()),
    );
    const exactProxied = matching.find(
      (r) =>
        String(r.type).toUpperCase() === "AAAA" &&
        r.content === EDGE_PLACEHOLDER_AAAA &&
        r.proxied === true,
    );
    const cnames = matching.filter((r) => String(r.type).toUpperCase() === "CNAME");
    const nonCnames = matching.filter(
      (r) => String(r.type).toUpperCase() !== "CNAME" && (!exactProxied || r.id !== exactProxied.id),
    );
    // Delete CNAME first (Cloudflare forbids CNAME + AAAA on same name), then create AAAA 100::,
    // then remove stale A/AAAA so there is zero NXDOMAIN window during cutover.
    for (const r of cnames) {
      actions.push({ action: "delete", id: r.id, name: host, type: r.type, content: r.content });
    }
    if (!exactProxied) {
      actions.push({
        action: "create",
        name: host,
        type: "AAAA",
        content: EDGE_PLACEHOLDER_AAAA,
        proxied: true,
        ttl: 1,
      });
    }
    for (const r of nonCnames) {
      actions.push({ action: "delete", id: r.id, name: host, type: r.type, content: r.content });
    }
  }
  return actions;
}

export function planRouteReconciliation(existingRoutes, hostnames, scriptName = SCRIPT_NAME) {
  const actions = [];
  for (const rawHost of hostnames) {
    const pattern = `${rawHost.toLowerCase()}/*`;
    const match = existingRoutes.find((r) => String(r.pattern || "").toLowerCase() === pattern);
    if (!match) {
      actions.push({ action: "create", pattern, script: scriptName });
    } else if (match.script !== scriptName) {
      actions.push({ action: "update", id: match.id, pattern, script: scriptName });
    }
  }
  return actions;
}

async function cfRequest(token, method, endpoint, body = null) {
  const res = await fetch(`${CF_API}${endpoint}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(
      `Cloudflare ${method} ${endpoint} failed HTTP ${res.status}: ${JSON.stringify(data.errors || [])}`,
    );
  }
  return data.result;
}

async function reconcileZone(token, zoneName, hostnames) {
  const zones = await cfRequest(token, "GET", `/zones?name=${encodeURIComponent(zoneName)}`);
  if (!zones || zones.length === 0) {
    throw new Error(`Zone ${zoneName} not found in Cloudflare account`);
  }
  const zoneId = zones[0].id;
  console.log(`ok      zone ${zoneName} resolved (id=${zoneId.slice(0, 8)}...)`);

  const existingRecords = await cfRequest(
    token,
    "GET",
    `/zones/${zoneId}/dns_records?per_page=100`,
  );
  const dnsPlan = planDnsReconciliation(existingRecords, hostnames);
  for (const step of dnsPlan) {
    if (step.action === "delete") {
      await cfRequest(token, "DELETE", `/zones/${zoneId}/dns_records/${step.id}`);
      console.log(`healed  dns DELETE ${step.type} ${step.name} -> ${step.content}`);
    } else if (step.action === "create") {
      await cfRequest(token, "POST", `/zones/${zoneId}/dns_records`, {
        type: step.type,
        name: step.name,
        content: step.content,
        proxied: true,
        ttl: 1,
        comment: "Managed by public-sites-edge reconciler",
      });
      console.log(`healed  dns CREATE proxied ${step.type} ${step.name} -> ${step.content}`);
    }
  }
  if (dnsPlan.length === 0) {
    console.log(`ok      dns ${zoneName} already reconciled (${hostnames.join(", ")})`);
  }

  const existingRoutes = await cfRequest(token, "GET", `/zones/${zoneId}/workers/routes`);
  const routePlan = planRouteReconciliation(existingRoutes, hostnames, SCRIPT_NAME);
  for (const step of routePlan) {
    if (step.action === "create") {
      await cfRequest(token, "POST", `/zones/${zoneId}/workers/routes`, {
        pattern: step.pattern,
        script: step.script,
      });
      console.log(`healed  route CREATE ${step.pattern} -> ${step.script}`);
    } else if (step.action === "update") {
      await cfRequest(token, "PUT", `/zones/${zoneId}/workers/routes/${step.id}`, {
        pattern: step.pattern,
        script: step.script,
      });
      console.log(`healed  route UPDATE ${step.pattern} -> ${step.script}`);
    }
  }
  if (routePlan.length === 0) {
    console.log(`ok      routes ${zoneName} already bound to ${SCRIPT_NAME}`);
  }
}

export function planBrandHosts(brandZone, env = {}) {
  const bz = String(brandZone || "mumchimp.com").trim().toLowerCase();
  const hosts = [`concierge.${bz}`];
  if (String(env.MUMCHIMP_SHOP_ORIGIN || "").trim()) {
    hosts.push(bz, `www.${bz}`);
  }
  if (String(env.MUMCHIMP_API_ORIGIN || "").trim()) {
    hosts.push(`api.${bz}`);
  }
  return hosts;
}

async function main() {
  const token = process.env.CLOUDFLARE_API_TOKEN || "";
  const estateZone = (process.env.ESTATE_ZONE || "").trim().toLowerCase();
  const brandZone = (process.env.BRAND_ZONE || "mumchimp.com").trim().toLowerCase();
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is required");
  if (!estateZone) throw new Error("ESTATE_ZONE is required");

  await reconcileZone(token, estateZone, [estateZone, `www.${estateZone}`]);
  await reconcileZone(token, brandZone, planBrandHosts(brandZone, process.env));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`FAIL    reconcile-cloudflare  ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
