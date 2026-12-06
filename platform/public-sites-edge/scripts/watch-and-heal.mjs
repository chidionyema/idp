#!/usr/bin/env node
// Continuous Public Websites Watch, Content-Truth Falsifier, Live-State Publisher & Telegram Alerter.
// Never grades a 525, 530, or "Store temporarily offline" holding page as healthy.

import fs from "node:fs";
import path from "node:path";
import { telegramMethodUrl } from "../../lifeboat/src/telegram.js";

export const FORBIDDEN_MARKERS = [
  "Store temporarily offline",
  "briefly offline while it moves to new infrastructure",
  "We're moving the store to new infrastructure",
  "error code: 525",
  "error code: 530",
  "SSL handshake failed",
];

export function readEstateZoneFromRepo(repoRoot) {
  if (process.env.ESTATE_ZONE && process.env.ESTATE_ZONE.trim()) {
    return process.env.ESTATE_ZONE.trim().toLowerCase();
  }
  const cfgPath = path.join(repoRoot, "clusters", "oke", "estate-config.yaml");
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`BLIND: ESTATE_ZONE not set and ${cfgPath} not found`);
  }
  const raw = fs.readFileSync(cfgPath, "utf8");
  const match = raw.match(/^\s*ESTATE_ZONE:\s*['"]?([A-Za-z0-9.-]+)['"]?\s*$/m);
  if (!match) {
    throw new Error(`BLIND: ESTATE_ZONE key missing in ${cfgPath}`);
  }
  return match[1].trim().toLowerCase();
}

export function buildSiteTargets(estateZone, brandZone = "mumchimp.com") {
  const ez = String(estateZone || "").trim().toLowerCase();
  const bz = String(brandZone || "mumchimp.com").trim().toLowerCase();
  if (!ez) throw new Error("estateZone is required");
  const targets = [
    {
      id: ez,
      name: "Meridian Website (apex)",
      url: `https://${ez}/`,
      expectStatus: 200,
      requireMarkers: ["Meridian Intelligence"],
      forbidMarkers: FORBIDDEN_MARKERS,
      healable: true,
    },
    {
      id: `www.${ez}`,
      name: "Meridian Website (www)",
      url: `https://www.${ez}/`,
      expectStatus: 200,
      requireMarkers: ["Meridian Intelligence"],
      forbidMarkers: FORBIDDEN_MARKERS,
      healable: true,
    },
    {
      id: `live.${ez}`,
      name: "Meridian Live State",
      url: `https://live.${ez}/health`,
      expectStatus: 200,
      requireMarkers: ['"ok":true'],
      forbidMarkers: FORBIDDEN_MARKERS,
      healable: false,
    },
    {
      id: `llm.${ez}`,
      name: "Meridian Router Edge",
      url: `https://llm.${ez}/health`,
      expectStatus: 200,
      requireMarkers: ['"status":"ok"'],
      forbidMarkers: FORBIDDEN_MARKERS,
      healable: false,
    },
    {
      id: `concierge.${bz}`,
      name: "Mumchimp Concierge",
      url: `https://concierge.${bz}/`,
      expectStatus: 200,
      requireMarkers: ["Mum's Concierge"],
      forbidMarkers: FORBIDDEN_MARKERS,
      healable: true,
    },
  ];
  // Public obligations do not disappear when the origin resolver is blind.
  targets.push(
      {
        id: bz,
        name: "Mumchimp Storefront (apex)",
        url: `https://${bz}/`,
        expectStatus: 200,
        requireMarkers: ["Mumchimp"],
        forbidMarkers: FORBIDDEN_MARKERS,
        healable: true,
      },
      {
        id: `www.${bz}`,
        name: "Mumchimp Storefront (www)",
        url: `https://www.${bz}/`,
        expectStatus: 200,
        requireMarkers: ["Mumchimp"],
        forbidMarkers: FORBIDDEN_MARKERS,
        healable: true,
      },
      {
        id: `api.${bz}:catalog`,
        name: "Mumchimp public catalogue",
        url: `https://api.${bz}/catalog`,
        expectStatus: 200,
        catalog: true,
        forbidMarkers: FORBIDDEN_MARKERS,
        healable: true,
      },
    );
  return targets;
}

// A 200/brand marker does not establish a working catalogue. Validate the public wire contract.
export function catalogEvidence(body) {
  let rows;
  try { rows=JSON.parse(body); } catch { return {ok:false,reason:"catalog_invalid_json"}; }
  if(!Array.isArray(rows)||rows.length===0)return {ok:false,reason:"catalog_empty_or_invalid"};
  const ids=new Set();
  for(const p of rows){
    if(!p||typeof p.id!=="string"||!p.id.trim()||ids.has(p.id)||typeof p.title!=="string"||!p.title.trim()||typeof p.price!=="string"||!p.price.trim())return {ok:false,reason:"catalog_invalid_or_duplicate_pack"};
    ids.add(p.id);
  }
  return {ok:true,count:ids.size};
}

export function evaluateProbeResult(target, status, body, latencyMs, networkError = null) {
  const reasons = [];
  let catalog = null;
  if (networkError) {
    reasons.push(`network:${networkError}`);
  } else {
    if (status !== target.expectStatus) {
      reasons.push(`http_${status}_expected_${target.expectStatus}`);
    }
    const text = String(body || "");
    for (const bad of target.forbidMarkers || []) {
      if (text.includes(bad)) {
        reasons.push(`forbidden_content:${bad}`);
      }
    }
    if(target.catalog && status===200){
      catalog=catalogEvidence(text);
      if(!catalog.ok)reasons.push(catalog.reason);
    }
    for (const req of target.requireMarkers || []) {
      if (!text.includes(req)) {
        reasons.push(`missing_marker:${req}`);
      }
    }
  }
  return {
    id: target.id,
    name: target.name,
    url: target.url,
    healable: Boolean(target.healable),
    ok: reasons.length === 0,
    status: networkError ? 0 : status,
    latency_ms: Math.round(latencyMs),
    reasons,
    ...(catalog?.ok?{catalog_count:catalog.count}:{}),
  };
}

export async function probeAllTargets(targets, fetchImpl = fetch, timeoutMs = 15000) {
  return Promise.all(
    targets.map(async (target) => {
      const start = Date.now();
      try {
        const res = await fetchImpl(target.url, {
          redirect: "follow",
          headers: {
            "user-agent": "Meridian-Public-Sites-Watch/1.0",
            accept: "text/html,application/json,*/*",
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const body = await res.text();
        return evaluateProbeResult(target, res.status, body, Date.now() - start, null);
      } catch (err) {
        return evaluateProbeResult(
          target,
          0,
          "",
          Date.now() - start,
          err instanceof Error ? err.message : String(err),
        );
      }
    }),
  );
}

export function buildLiveStateEvents(results, nowMs = Date.now(), evidence = "public-sites-edge") {
  return results.map((r) => {
    if (r.ok) {
      return {
        source: "public-sites-watch",
        kind: "site",
        subject: r.id,
        status: "DIRECT",
        ts: nowMs,
        interval_ms: 900000,
        value: {
          url: r.url,
          http_status: r.status,
          latency_ms: r.latency_ms,
          ok: true,
          ...(Number.isSafeInteger(r.catalog_count)?{catalog_count:r.catalog_count}:{}),
        },
        evidence,
      };
    }
    return {
      source: "public-sites-watch",
      kind: "site",
      subject: r.id,
      status: "BLIND",
      ts: nowMs,
      interval_ms: 900000,
      value: null,
      reason: r.reasons.join("; "),
      evidence,
    };
  });
}

export function formatTelegramAlert(mode, results, runUrl = "") {
  const failed = results.filter((r) => !r.ok);
  const up = results.filter((r) => r.ok);
  const header =
    mode === "HEALED"
      ? "PUBLIC SITES AUTO-HEALED (Cloudflare Edge)"
      : "P0 PUBLIC SITE DOWN (post-heal still failing)";
  const lines = [header, `Passing: ${up.length}/${results.length}`];
  for (const r of failed) {
    lines.push(`FAIL ${r.url} -> HTTP ${r.status} (${r.reasons.join(", ")})`);
  }
  if (mode === "HEALED") {
    for (const r of up) {
      lines.push(`OK ${r.url} -> HTTP ${r.status} (${r.latency_ms}ms)`);
    }
  }
  if (runUrl) lines.push(`Run: ${runUrl}`);
  return lines.join("\n");
}

async function publishLiveState(results, liveStateUrl, ingestToken, runUrl) {
  if (!liveStateUrl || !ingestToken) {
    console.log("skip    live-state publish (LIVE_STATE_URL or LIVE_STATE_INGEST_TOKEN unset)");
    return;
  }
  const events = buildLiveStateEvents(results, Date.now(), runUrl || "public-sites-watch");
  const res = await fetch(new URL("/append", liveStateUrl).toString(), {
    method: "POST",
    headers: {
      authorization: `Bearer ${ingestToken}`,
      "content-type": "application/json",
      "user-agent": "Meridian-Public-Sites-Watch/1.0",
    },
    body: JSON.stringify(events),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`live-state /append refused HTTP ${res.status}`);
  }
  const out = await res.json();
  console.log(`ok      live-state published ${events.length} site events (seq=${out.seq ?? "?"})`);
}

async function sendTelegramAlert(mode, results, botToken, chatId, runUrl) {
  if (!botToken || !chatId) {
    console.log("skip    telegram alert (NOTIFY_TELEGRAM_BOT_TOKEN or NOTIFY_TELEGRAM_CHAT_ID unset)");
    return;
  }
  const text = formatTelegramAlert(mode, results, runUrl);
  const res = await fetch(telegramMethodUrl(botToken, "sendMessage"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`telegram sendMessage refused HTTP ${res.status}`);
  }
  console.log(`ok      telegram alert sent (${mode})`);
}

async function main() {
  const args = process.argv.slice(2);
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..", "..");
  const estateZone = readEstateZoneFromRepo(repoRoot);
  const brandZone = process.env.BRAND_ZONE || "mumchimp.com";
  const targets = buildSiteTargets(estateZone, brandZone);
  const results = await probeAllTargets(targets);

  const outIdx = args.indexOf("--json-out");
  if (outIdx !== -1 && args[outIdx + 1]) {
    fs.writeFileSync(args[outIdx + 1], JSON.stringify({ estateZone, brandZone, results }, null, 2));
  }

  for (const r of results) {
    if (r.ok) {
      console.log(`ok      ${r.status}  ${r.latency_ms}ms  ${r.url}`);
    } else {
      console.log(`FAIL    ${r.status}  ${r.latency_ms}ms  ${r.url}  [${r.reasons.join("; ")}]`);
    }
  }

  const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : "";

  if (args.includes("--publish-live-state")) {
    await publishLiveState(
      results,
      process.env.LIVE_STATE_URL || `https://live.${estateZone}`,
      process.env.LIVE_STATE_INGEST_TOKEN || "",
      runUrl,
    );
  }

  const notifyIdx = args.indexOf("--notify-telegram");
  if (notifyIdx !== -1 && args[notifyIdx + 1]) {
    const mode = args[notifyIdx + 1];
    await sendTelegramAlert(
      mode,
      results,
      process.env.NOTIFY_TELEGRAM_BOT_TOKEN || "",
      process.env.NOTIFY_TELEGRAM_CHAT_ID || "",
      runUrl,
    );
  }

  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0 && !args.includes("--no-fail")) {
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`FAIL    watch-and-heal  ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
