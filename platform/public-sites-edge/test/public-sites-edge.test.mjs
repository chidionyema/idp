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
  planDnsReconciliation,
  planRouteReconciliation,
} from "../scripts/reconcile-cloudflare.mjs";

const TEST_ENV = {
  COMMIT_SHA: "abc123def456",
  DEPLOYMENT_ZONE: "zone-b-cloudflare-edge",
  ESTATE_ZONE: "example-meridian.test",
  BRAND_ZONE: "mumchimp.test",
  MERIDIAN_ORIGINS: "https://origin-primary.test,https://origin-backup.test",
  MUMCHIMP_ORIGIN: "https://concierge-modal.test",
};

test("GET /_edge/health returns deterministic JSON contract and rejects POST", async () => {
  const okRes = await handleRequest(new Request("https://example-meridian.test/_edge/health"), TEST_ENV);
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.worker, "public-sites-edge");
  assert.equal(body.commit_sha, "abc123def456");
  assert.equal(body.meridian_origins, 2);

  const postRes = await handleRequest(
    new Request("https://example-meridian.test/_edge/health", { method: "POST" }),
    TEST_ENV,
  );
  assert.equal(postRes.status, 405);
});

test("resolveSiteRoute maps apex/www estate zone to Meridian and brand/concierge to Mumchimp, refusing unknown hosts", () => {
  assert.equal(resolveSiteRoute("example-meridian.test", TEST_ENV)?.site, "meridian-web");
  assert.equal(resolveSiteRoute("www.example-meridian.test", TEST_ENV)?.site, "meridian-web");
  assert.equal(resolveSiteRoute("mumchimp.test", TEST_ENV)?.site, "mumchimp-web");
  assert.equal(resolveSiteRoute("www.mumchimp.test", TEST_ENV)?.site, "mumchimp-web");
  assert.equal(resolveSiteRoute("concierge.mumchimp.test", TEST_ENV)?.site, "mumchimp-concierge");
  assert.equal(resolveSiteRoute("evil.other.test", TEST_ENV), null);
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

test("Mumchimp proxy rewrites root / to /concierge/surface and forwards subpaths verbatim", async () => {
  const seen = [];
  const fakeFetch = async (req) => {
    seen.push(req.url);
    return new Response("<html><h1>Mum's Concierge</h1></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  };
  const rootRes = await handleRequest(new Request("https://mumchimp.test/"), TEST_ENV, fakeFetch);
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

test("falsifier: edge worker rejects 'Store temporarily offline' holding page and fails closed 503 if no healthy origin exists", async () => {
  const fakeFetch = async () =>
    new Response("<html><p>Store temporarily offline</p></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  const res = await handleRequest(new Request("https://mumchimp.test/"), TEST_ENV, fakeFetch);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, "all_upstreams_failed");
  assert.match(body.attempts[0].reason, /forbidden_marker:Store temporarily offline/);
});

test("falsifier: watch evaluator MUST FAIL on HTTP 200 holding page, HTTP 525, HTTP 530, or missing brand marker", () => {
  const targets = buildSiteTargets("example-meridian.test", "mumchimp.test");
  const meridianTarget = targets.find((t) => t.id === "example-meridian.test");
  const mumchimpTarget = targets.find((t) => t.id === "mumchimp.test");

  // Known-good passes
  const goodM = evaluateProbeResult(meridianTarget, 200, "<html>Meridian Intelligence</html>", 120);
  assert.equal(goodM.ok, true);
  const goodC = evaluateProbeResult(mumchimpTarget, 200, "<html>Mum's Concierge</html>", 240);
  assert.equal(goodC.ok, true);

  // Known-bad 1: HTTP 200 holding page (the exact blind spot that caused days of silent outage)
  const badHolding = evaluateProbeResult(
    mumchimpTarget,
    200,
    "<html>Store temporarily offline - We're moving the store to new infrastructure.</html>",
    180,
  );
  assert.equal(badHolding.ok, false);
  assert.ok(badHolding.reasons.some((r) => r.includes("forbidden_content:Store temporarily offline")));

  // Known-bad 2: Cloudflare 525
  const bad525 = evaluateProbeResult(meridianTarget, 525, "error code: 525", 750);
  assert.equal(bad525.ok, false);
  assert.ok(bad525.reasons.includes("http_525_expected_200"));

  // Known-bad 3: Cloudflare 530
  const bad530 = evaluateProbeResult(mumchimpTarget, 530, "error code: 530", 160);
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

test("DNS & Worker route reconciliation plans are deterministic, idempotent, and zero-NXDOMAIN ordered", () => {
  const existingDns = [
    { id: "r1", type: "A", name: "example-meridian.test", content: "1.2.3.4", proxied: true },
    { id: "r2", type: "CNAME", name: "www.example-meridian.test", content: "dead.oke.test", proxied: true },
  ];
  const dnsPlan = planDnsReconciliation(existingDns, [
    "example-meridian.test",
    "www.example-meridian.test",
  ]);
  // For apex: create AAAA 100:: BEFORE deleting stale A r1
  assert.equal(dnsPlan[0].action, "create");
  assert.equal(dnsPlan[0].name, "example-meridian.test");
  assert.equal(dnsPlan[0].type, "AAAA");
  assert.equal(dnsPlan[0].proxied, true);
  assert.equal(dnsPlan[1].action, "delete");
  assert.equal(dnsPlan[1].id, "r1");
  // For www: delete CNAME r2 BEFORE creating AAAA 100::
  assert.equal(dnsPlan[2].action, "delete");
  assert.equal(dnsPlan[2].id, "r2");
  assert.equal(dnsPlan[3].action, "create");
  assert.equal(dnsPlan[3].name, "www.example-meridian.test");

  // Already-reconciled records produce zero actions (idempotent)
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
