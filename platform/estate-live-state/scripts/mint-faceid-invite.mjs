#!/usr/bin/env node
/**
 * Mint a single-use 24-hour VIP Face ID setup link for Meridian (*.meridianlabs.cloud)
 * and optionally deliver it as a one-tap Telegram button.
 *
 * Reads credentials strictly from environment or ~/.config/estate/estate.env
 * (never prints secret values; in --telegram mode never prints the invite nonce):
 *   LIVE_STATE_URL                default https://live.meridianlabs.cloud
 *   LIVE_STATE_INGEST_TOKEN       or LIVE_STATE_READ_TOKEN, or derived via R52 from SEED_CLOUDFLARE_ROOT_TOKEN
 *   TELEGRAM_BOT_TOKEN            required with --telegram
 *   TELEGRAM_CHAT_ID              or TELEGRAM_HOME_CHANNEL, required with --telegram
 */
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { telegramMethodUrl } from "../../lifeboat/src/telegram.js";

function loadEstateEnv() {
  const out = {};
  const p = join(homedir(), ".config", "estate", "estate.env");
  if (!existsSync(p)) return out;
  for (const raw of readFileSync(p, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    const k = line.slice(0, eq).replace(/^export\s+/, "").trim();
    const v = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
    if (k && v) out[k] = v;
  }
  return out;
}

const fileEnv = loadEstateEnv();
const cfg = (k) => process.env[k] || fileEnv[k] || "";

const base = (cfg("LIVE_STATE_URL") || "https://live.meridianlabs.cloud").replace(/\/+$/, "");
const cfRoot = cfg("SEED_CLOUDFLARE_ROOT_TOKEN") || cfg("CLOUDFLARE_ROOT_TOKEN");
const derivedIngest = cfRoot
  ? createHmac("sha256", cfRoot).update("estate-live-state:ingest:v1").digest("hex")
  : "";
const token = cfg("LIVE_STATE_INGEST_TOKEN") || cfg("LIVE_STATE_READ_TOKEN") || derivedIngest;
const sendTelegram = process.argv.includes("--telegram");

if (!token) {
  console.error("REFUSED: set LIVE_STATE_INGEST_TOKEN, LIVE_STATE_READ_TOKEN, or SEED_CLOUDFLARE_ROOT_TOKEN");
  process.exit(2);
}

const res = await fetch(`${base}/auth/passkey/invite`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({ label: "Founder Apple Passkey" }),
});
const data = await res.json().catch(() => ({}));
if (!res.ok || !data.url) {
  console.error(`REFUSED: HTTP ${res.status} ${JSON.stringify(data)}`);
  process.exit(1);
}

if (sendTelegram) {
  const bot = cfg("TELEGRAM_BOT_TOKEN");
  const chatId = cfg("TELEGRAM_CHAT_ID") || cfg("TELEGRAM_HOME_CHANNEL");
  if (!bot || !chatId) {
    console.error("REFUSED: --telegram requires TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID (or TELEGRAM_HOME_CHANNEL)");
    process.exit(2);
  }
  const tgRes = await fetch(telegramMethodUrl(bot, "sendMessage"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: "Meridian Face ID setup is ready.\nTap once to enable Face ID across all meridianlabs.cloud surfaces for 30 days (link valid for 24 hours, once).",
      reply_markup: {
        inline_keyboard: [[{ text: "Enable Face ID", url: data.url }]],
      },
    }),
  });
  const tgBody = await tgRes.json().catch(() => ({}));
  if (!tgRes.ok || !tgBody.ok) {
    console.error(`REFUSED: Telegram API HTTP ${tgRes.status}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, delivered: "telegram", message_id: tgBody.result?.message_id ?? null, expires_at: data.expires_at }));
} else {
  console.log(JSON.stringify({ ok: true, url: data.url, expires_at: data.expires_at }));
}
