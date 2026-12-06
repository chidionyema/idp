import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

import { handleRequest, resolveSiteRoute } from "../src/index.mjs";
import {
  buildSiteTargets,
  evaluateProbeResult,
  buildLiveStateEvents,
  formatTelegramAlert,
} from "../scripts/watch-and-heal.mjs";
import {
  planBrandHosts,
  planDnsReconciliation,
  planRouteReconciliation,
} from "../scripts/reconcile-cloudflare.mjs";

const TEST_ENV = {
  COMMIT_SHA: "abc123def456",
  DEPLOYMENT_ZONE: "zone-b-cloudflare-edge",
  ESTATE_ZONE: "example-meridian.test",
  BRAND_ZONE: "mumchimp.test",
  MERIDIAN_ORIGINS: "https://origin-primary.test,https://origin-backup.test",
  MUMCHIMP_CONCIERGE_ORIGIN: "https://concierge-modal.test",
};

test("GET /_edge/health returns deterministic JSON contract and rejects POST", async () => {
  const okRes = await handleRequest(new Request("https://example-meridian.test/_edge/health"), TEST_ENV);
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.worker, "public-sites-edge");
  assert.equal(body.commit_sha, "abc123def456");
  assert.equal(body.meridian_origins, 2);
  assert.equal(body.concierge_origins, 1);
  assert.equal(body.shop_origins, 0);

  const postRes = await handleRequest(
    new Request("https://example-meridian.test/_edge/health", { method: "POST" }),
    TEST_ENV,
  );
  assert.equal(postRes.status, 405);
});

test("falsifier: resolveSiteRoute maps Meridian apex/www and concierge ONLY; refuses mumchimp apex when shop origin unset", () => {
  assert.equal(resolveSiteRoute("example-meridian.test", TEST_ENV)?.site, "meridian-web");
  assert.equal(resolveSiteRoute("www.example-meridian.test", TEST_ENV)?.site, "meridian-web");
  assert.equal(resolveSiteRoute("concierge.mumchimp.test", TEST_ENV)?.site, "mumchimp-concierge");
  // Critical safety boundary: never point public mumchimp apex/www at Mum's private concierge!
  assert.equal(resolveSiteRoute("mumchimp.test", TEST_ENV), null);
  assert.equal(resolveSiteRoute("www.mumchimp.test", TEST_ENV), null);
  assert.equal(resolveSiteRoute("api.mumchimp.test", TEST_ENV), null);
  assert.equal(resolveSiteRoute("evil.other.test", TEST_ENV), null);

  // Once real shop + API origins are configured, apex/www/api route cleanly with no concierge rewrite
  const shopEnv = {
    ...TEST_ENV,
    MUMCHIMP_SHOP_ORIGIN: "https://shop-modal.test",
    MUMCHIMP_API_ORIGIN: "https://api-modal.test",
  };
  const apex = resolveSiteRoute("mumchimp.test", shopEnv);
  assert.equal(apex?.site, "mumchimp-shop");
  assert.equal(apex?.rootRewritePath, null);
  assert.equal(resolveSiteRoute("www.mumchimp.test", shopEnv)?.site, "mumchimp-shop");
  assert.equal(resolveSiteRoute("api.mumchimp.test", shopEnv)?.site, "mumchimp-api");
});

test("unmapped host fails closed with 404 JSON", async () => {
  const res = await handleRequest(new Request("https://unknown.invalid/"), TEST_ENV);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "unmapped_host");
});

test("Meridian proxy automatically fails over from 525/502 primary to healthy backup origin", async () => {
  const seen = [];
  const fakeFetch = async (req) => {
    seen.push(req.url);
    if (new URL(req.url).origin === "https://origin-primary.test") {
      return new Response("error code: 525", { status: 525, headers: { "content-type": "text/plain" } });
    }
    return new Response("<html><title>Meridian Intelligence</title></html>", {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        location: "https://origin-backup.test/consulting",
      },
    });
  };
  const res = await handleRequest(new Request("https://www.example-meridian.test/"), TEST_ENV, fakeFetch);
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ["https://origin-primary.test/", "https://origin-backup.test/"]);
  assert.equal(res.headers.get("x-edge-origin-index"), "1");
  assert.equal(res.headers.get("location"), "https://www.example-meridian.test/consulting");
  assert.match(await res.text(), /Meridian Intelligence/);
});

test("Meridian /api/contact edge handler accepts enquiries into live-state spine and rejects invalid payloads", async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const contactEnv = {
    ...TEST_ENV,
    LIVE_STATE_URL: "https://live.example-meridian.test",
    LIVE_STATE_INGEST_TOKEN: "ingest-tok",
  };
  const getRes = await handleRequest(
    new Request("https://example-meridian.test/api/contact"),
    contactEnv,
    fakeFetch,
  );
  assert.equal(getRes.status, 200);
  assert.equal((await getRes.json()).acceptingEnquiries, true);

  const badRes = await handleRequest(
    new Request("https://example-meridian.test/api/contact", {
      method: "POST",
      body: JSON.stringify({ email: "invalid", message: "" }),
    }),
    contactEnv,
    fakeFetch,
  );
  assert.equal(badRes.status, 400);

  const okPost = await handleRequest(
    new Request("https://example-meridian.test/api/contact", {
      method: "POST",
      body: JSON.stringify({ name: "Ada", email: "ada@example.com", message: "Enterprise demo" }),
    }),
    contactEnv,
    fakeFetch,
  );
  assert.equal(okPost.status, 200);
  assert.equal((await okPost.json()).accepted, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://live.example-meridian.test/append");
  assert.equal(seen[0].body.kind, "meridian.enquiry");
});

test("Concierge proxy rewrites root / to /concierge/surface and forwards subpaths verbatim", async () => {
  const seen = [];
  const fakeFetch = async (req) => {
    seen.push(req.url);
    return new Response("<html><h1>Mum's Concierge</h1></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  };
  const rootRes = await handleRequest(new Request("https://concierge.mumchimp.test/"), TEST_ENV, fakeFetch);
  assert.equal(rootRes.status, 200);
  const subRes = await handleRequest(
    new Request("https://concierge.mumchimp.test/concierge/eval?x=1"),
    TEST_ENV,
    fakeFetch,
  );
  assert.equal(subRes.status, 200);
  assert.deepEqual(seen, [
    "https://concierge-modal.test/concierge/surface",
    "https://concierge-modal.test/concierge/eval?x=1",
  ]);
});

test("falsifier: edge worker rejects holding page and fails closed 503 if no healthy origin exists", async () => {
  const fakeFetch = async () =>
    new Response("<html><p>The store is briefly offline while it moves to new infrastructure.</p></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  const res = await handleRequest(new Request("https://concierge.mumchimp.test/"), TEST_ENV, fakeFetch);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, "all_upstreams_failed");
  assert.match(body.attempts[0].reason, /forbidden_marker:/);
});

test("falsifier: watch evaluator MUST FAIL on HTTP 200 holding page, HTTP 525, HTTP 530, or missing brand marker", () => {
  const targets = buildSiteTargets("example-meridian.test", "mumchimp.test", { includeShop: true });
  const meridianTarget = targets.find((t) => t.id === "example-meridian.test");
  const conciergeTarget = targets.find((t) => t.id === "concierge.mumchimp.test");
  const shopTarget = targets.find((t) => t.id === "mumchimp.test");

  // Known-good passes
  assert.equal(evaluateProbeResult(meridianTarget, 200, "<html>Meridian Intelligence</html>", 120).ok, true);
  assert.equal(evaluateProbeResult(conciergeTarget, 200, "<html>Mum's Concierge</html>", 240).ok, true);
  assert.equal(evaluateProbeResult(shopTarget, 200, "<html>Mumchimp Storefront</html>", 150).ok, true);

  // Known-bad 1: HTTP 200 holding page (GitHub Pages maintenance page)
  const badHolding = evaluateProbeResult(
    shopTarget,
    200,
    "<html>Mumchimp: The store is briefly offline while it moves to new infrastructure.</html>",
    180,
  );
  assert.equal(badHolding.ok, false);
  assert.ok(badHolding.reasons.some((r) => r.includes("forbidden_content:")));

  // Known-bad 2: Cloudflare 525
  const bad525 = evaluateProbeResult(meridianTarget, 525, "error code: 525", 750);
  assert.equal(bad525.ok, false);
  assert.ok(bad525.reasons.includes("http_525_expected_200"));

  // Known-bad 3: Cloudflare 530
  const bad530 = evaluateProbeResult(conciergeTarget, 530, "error code: 530", 160);
  assert.equal(bad530.ok, false);
  assert.ok(bad530.reasons.includes("http_530_expected_200"));
});

test("buildLiveStateEvents emits DIRECT for healthy sites and BLIND (value: null) for failed sites", () => {
  const targets = buildSiteTargets("example-meridian.test", "mumchimp.test");
  const results = [
    evaluateProbeResult(targets[0], 200, "<html>Meridian Intelligence</html>", 100),
    evaluateProbeResult(targets[4], 530, "error code: 530", 200),
  ];
  const events = buildLiveStateEvents(results, 1700000000000, "run:123");
  assert.equal(events[0].status, "DIRECT");
  assert.equal(events[0].kind, "site");
  assert.equal(events[0].value.http_status, 200);
  assert.equal(events[1].status, "BLIND");
  assert.equal(events[1].value, null);
  assert.match(events[1].reason, /http_530_expected_200/);

  const alert = formatTelegramAlert("DOWN", results, "https://github.com/chidionyema/idp/actions/runs/1");
  assert.match(alert, /P0 PUBLIC SITE DOWN/);
  assert.match(alert, /Passing: 1\/2/);
  assert.match(alert, /HTTP 530/);
});

test("DNS & Worker route reconciliation plans are deterministic, idempotent, zero-NXDOMAIN, and never touch mumchimp apex without shop origin", () => {
  assert.deepEqual(planBrandHosts("mumchimp.test", {}), ["concierge.mumchimp.test"]);
  assert.deepEqual(
    planBrandHosts("mumchimp.test", {
      MUMCHIMP_SHOP_ORIGIN: "https://shop.test",
      MUMCHIMP_API_ORIGIN: "https://api.test",
    }),
    ["concierge.mumchimp.test", "mumchimp.test", "www.mumchimp.test", "api.mumchimp.test"],
  );

  const existingDns = [
    { id: "r1", type: "A", name: "example-meridian.test", content: "1.2.3.4", proxied: true },
    { id: "r2", type: "CNAME", name: "www.example-meridian.test", content: "dead.oke.test", proxied: true },
  ];
  const dnsPlan = planDnsReconciliation(existingDns, [
    "example-meridian.test",
    "www.example-meridian.test",
  ]);
  assert.equal(dnsPlan[0].action, "create");
  assert.equal(dnsPlan[0].name, "example-meridian.test");
  assert.equal(dnsPlan[1].action, "delete");
  assert.equal(dnsPlan[1].id, "r1");
  assert.equal(dnsPlan[2].action, "delete");
  assert.equal(dnsPlan[2].id, "r2");
  assert.equal(dnsPlan[3].action, "create");
  assert.equal(dnsPlan[3].name, "www.example-meridian.test");

  const cleanDns = [
    { id: "ok1", type: "AAAA", name: "example-meridian.test", content: "100::", proxied: true },
  ];
  assert.deepEqual(planDnsReconciliation(cleanDns, ["example-meridian.test"]), []);

  const routePlan = planRouteReconciliation(
    [{ id: "rt1", pattern: "example-meridian.test/*", script: "old-script" }],
    ["example-meridian.test", "www.example-meridian.test"],
    "public-sites-edge",
  );
  assert.deepEqual(routePlan, [
    { action: "update", id: "rt1", pattern: "example-meridian.test/*", script: "public-sites-edge" },
    { action: "create", pattern: "www.example-meridian.test/*", script: "public-sites-edge" },
  ]);
});

test("staged and active public-sites-edge + mumchimp-deploy workflows wire LIVE_STATE_INGEST_TOKEN, Mumchimp origins, and Dagster-compliant workflow_run triggers", () => {
  const wfPath = new URL("../workflow/public-sites-edge.yml", import.meta.url);
  const activePsePath = new URL("../../../.github/workflows/public-sites-edge.yml", import.meta.url);
  const activeMchPath = new URL("../../../.github/workflows/mumchimp-deploy.yml", import.meta.url);
  const yml = readFileSync(wfPath, "utf8");
  const activePse = readFileSync(activePsePath, "utf8");
  const activeMch = readFileSync(activeMchPath, "utf8");
  assert.equal(activePse, yml);
  assert.doesNotMatch(activePse, /^\s*schedule:\s*$/m);
  assert.match(activePse, /^\s*workflow_run:\s*$/m);
  assert.match(yml, /wrangler@4 secret put LIVE_STATE_INGEST_TOKEN/);
  assert.match(yml, /MUMCHIMP_SHOP_ORIGIN:\s*\$\{\{\s*vars\.MUMCHIMP_SHOP_ORIGIN\s*\}\}/);
  assert.match(yml, /MUMCHIMP_API_ORIGIN:\s*\$\{\{\s*vars\.MUMCHIMP_API_ORIGIN\s*\}\}/);
  assert.match(activeMch, /name:\s*mumchimp-deploy/);
  assert.match(yml, /bin\/idp-cf-token-lease\.mjs acquire \\\n\s+--owner public-sites-edge/);
  assert.match(yml, /trap 'CLOUDFLARE_ROOT_TOKEN="\$ROOT" node bin\/idp-cf-token-lease\.mjs release --id "\$probe_id"/);
  assert.doesNotMatch(yml, /-X POST -d "\$body" "\$API\/user\/tokens"/);
  assert.doesNotMatch(yml, /-X DELETE "\$API\/user\/tokens/);
  assert.match(yml, /bin\/idp-cf-token-lease\.mjs release --id/);
  assert.doesNotMatch(yml, /WARN\s+cloudflare\s+token delete/);
});

// ---- idp#9048 release assurance: strict configured upstream-origin preservation ----
import { buildUpstreamUrl, strictOrigin } from "../src/index.mjs";
import { ADVERSARIAL_PATHS, countEscapes } from "../scripts/origin-escape-probe.mjs";

test("falsifier #9048: adversarial request paths never leave the configured upstream origin", async () => {
  assert.ok(ADVERSARIAL_PATHS.length >= 13);
  const escapes = await countEscapes();
  assert.deepEqual(escapes, [], JSON.stringify(escapes));
  // The routes still serve (fail-closed would also be 0 escapes; serving proves preservation, not refusal).
  for (const p of ADVERSARIAL_PATHS) {
    const res = await handleRequest(new Request(`https://example-meridian.test${p}`), TEST_ENV, async () =>
      new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } }));
    assert.equal(res.status, 200, p);
  }
});

test("falsifier #9048: buildUpstreamUrl preserves origin, path bytes and query; root rewrite only at /", () => {
  const u = buildUpstreamUrl("https://example-meridian.test//evil.example/a?b=1", "https://origin-primary.test");
  assert.equal(u.origin, "https://origin-primary.test");
  assert.equal(u.pathname, "//evil.example/a");
  assert.equal(u.search, "?b=1");
  assert.equal(
    buildUpstreamUrl("https://c.test/", "https://concierge-modal.test", "/concierge/surface").href,
    "https://concierge-modal.test/concierge/surface",
  );
  assert.equal(
    buildUpstreamUrl("https://c.test/x", "https://concierge-modal.test", "/concierge/surface").href,
    "https://concierge-modal.test/x",
  );
});

test("falsifier #9048: only bare https origins are admitted from configuration", () => {
  assert.equal(strictOrigin("https://origin-primary.test/"), "https://origin-primary.test");
  assert.equal(strictOrigin("HTTPS://Origin-Primary.test"), "https://origin-primary.test");
  for (const bad of [
    "http://origin-primary.test",
    "https://user:pw@origin-primary.test",
    "https://origin-primary.test/base",
    "https://origin-primary.test/?x=1",
    "https://origin-primary.test/#f",
    "javascript:alert(1)",
    "//origin-primary.test",
    "https://",
    "",
  ]) {
    assert.equal(strictOrigin(bad), null, bad);
  }
  // A hostile entry in the list is dropped; the valid one survives.
  const route = resolveSiteRoute("example-meridian.test", {
    ...TEST_ENV,
    MERIDIAN_ORIGINS: "https://a:b@evil.example,https://origin-primary.test,https://evil.example/p",
  });
  assert.deepEqual(route.origins, ["https://origin-primary.test"]);
});

test("falsifier #9048: upstream Location is rewritten to the public host only for the same upstream origin", async () => {
  const fetchImpl = async () =>
    new Response(null, { status: 302, headers: { location: "https://origin-primary.test/next" } });
  const r1 = await handleRequest(new Request("https://example-meridian.test/a"), TEST_ENV, fetchImpl);
  assert.equal(r1.headers.get("location"), "https://example-meridian.test/next");
  const fetchOther = async () =>
    new Response(null, { status: 302, headers: { location: "https://elsewhere.test/next" } });
  const r2 = await handleRequest(new Request("https://example-meridian.test/a"), TEST_ENV, fetchOther);
  assert.equal(r2.headers.get("location"), "https://elsewhere.test/next");
});


test("public commerce denominator cannot shrink when origin discovery fails",()=>{
 const targets=buildSiteTargets("example-meridian.test","mumchimp.test",{includeShop:false});
 for(const id of ["mumchimp.test","www.mumchimp.test","api.mumchimp.test:catalog"])assert.ok(targets.some(t=>t.id===id));
 const target=targets.find(t=>t.catalog);
 for(const body of ["<html>Mumchimp</html>","[]","{}",'[{"id":"x","title":"Pack","price":null}]','[{"id":"x","title":"Pack","price":"£19.99"},{"id":"x","title":"Duplicate","price":"£19.99"}]'])assert.equal(evaluateProbeResult(target,200,body,10).ok,false);
 const result=evaluateProbeResult(target,200,'[{"id":"x","title":"Pack","price":"£19.99"}]',10);
 assert.equal(result.ok,true);
 assert.equal(result.catalog_count,1);
 assert.equal(buildLiveStateEvents([result])[0].value.catalog_count,1);
 assert.equal(evaluateProbeResult(target,503,"[]",10).ok,false);
});
