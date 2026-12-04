// Founder 2026-12-04 12:20: the seal link from Telegram said "not allowed by the user agent or
// platform". Telegram's in-app browser refuses WebAuthn (idp#9156), so /seal must hand the exact
// approval to Safari instead of failing, and in Safari the tap must go straight to Face ID.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { SEAL_PAGE } from "../src/seal-founder.mjs";

const OPEN = "<script>";
const START = SEAL_PAGE.indexOf(OPEN) + OPEN.length;
const SCRIPT = SEAL_PAGE.slice(START, SEAL_PAGE.indexOf("</" + "script>", START));
const IDS = [...SEAL_PAGE.matchAll(/id="([A-Za-z]+)"/g)].map((m) => m[1]);

const TELEGRAM_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const SAFARI_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

const MANIFEST = {
  requestedAt: "2026-12-04T12:17:00Z",
  baseSha: "a".repeat(40),
  contentSha256: "b".repeat(64),
  change: "Face ID freeze check",
  targets: [{ pr: 9248, head: "c".repeat(40) }],
};
const HASH = "#" + Buffer.from(JSON.stringify({ manifest: MANIFEST, enrollment_commit: "d", ttl_seconds: 600 })).toString("base64url");

function el(id) {
  const classes = new Set(id === "safari" || id === "safariHint" ? ["hidden"] : []);
  const attrs = {};
  const handlers = {};
  return {
    id, textContent: "", className: "", disabled: id === "go",
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    setAttribute: (k, v) => { attrs[k] = String(v); },
    getAttribute: (k) => attrs[k],
    appendChild: () => {},
    addEventListener: (ev, fn) => { handlers[ev] = fn; },
    fire: (ev) => handlers[ev](),
  };
}

async function boot({ ua, telegram = false, get }) {
  const els = Object.fromEntries(IDS.map((i) => [i, el(i)]));
  const calls = [];
  const ctx = {
    document: { getElementById: (i) => els[i], createElement: () => ({}), addEventListener() {} },
    navigator: { userAgent: ua, maxTouchPoints: 5, credentials: { get: async (o) => { calls.push(o); return get(o); } } },
    location: { origin: "https://live.meridianlabs.cloud", pathname: "/seal", hash: HASH, hostname: "live.meridianlabs.cloud", reload() {} },
    history: { replaceState() {} },
    crypto: webcrypto,
    TextEncoder, TextDecoder, Uint8Array, String, Boolean, JSON, Error, Promise,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    setTimeout, clearTimeout, console,
    fetch: async (url) => ({ ok: true, status: 200, json: async () => (url === "/auth/passkey/status" ? { enrolled: true, rp_id: "meridianlabs.cloud" } : url === "/auth/passkey/challenge" ? { rp_id: "live.meridianlabs.cloud", allow_credentials: ["AQID"] } : { ok: true }) }),
  };
  if (telegram) ctx.TelegramWebviewProxy = { postEvent() {} };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SCRIPT, ctx);
  await new Promise((r) => setTimeout(r, 30));
  return { els, calls };
}

test("Telegram's in-app browser gets one tap to Safari carrying the exact approval", async () => {
  const { els, calls } = await boot({ ua: TELEGRAM_IOS, telegram: true, get: async () => null });
  assert.equal(els.safari.classList.contains("hidden"), false);
  assert.equal(els.go.classList.contains("hidden"), true);
  assert.equal(els.safari.getAttribute("href"), "x-safari-https://live.meridianlabs.cloud/seal" + HASH);
  assert.equal(calls.length, 0, "never asks a webview for Face ID");
});

test("in Safari the tap goes straight to Face ID with the challenge already computed", async () => {
  const { els, calls } = await boot({
    ua: SAFARI_IOS,
    get: async () => ({ rawId: new Uint8Array([1]), response: { authenticatorData: new Uint8Array([2]), clientDataJSON: new Uint8Array([3]), signature: new Uint8Array([4]) } }),
  });
  assert.equal(els.go.disabled, false);
  assert.equal(els.safari.classList.contains("hidden"), true);
  await els.go.fire("click");
  assert.equal(calls.length, 1);
  // the passkey is asked for exactly as /login asks: its own relying party and its own ids
  assert.equal(calls[0].publicKey.rpId, "live.meridianlabs.cloud");
  assert.equal(calls[0].publicKey.allowCredentials.length, 1);
  assert.deepEqual([...calls[0].publicKey.allowCredentials[0].id], [1, 2, 3]);
  assert.equal(els.say.textContent, "Approved for exactly these commits.");
});

test("a NotAllowedError in a webview hands off to Safari, never shows the raw DOMException", async () => {
  const { els } = await boot({
    ua: SAFARI_IOS.replace(" Safari/604.1", ""),
    get: async () => { throw Object.assign(new Error("The request is not allowed by the user agent or the platform in the current context."), { name: "NotAllowedError" }); },
  });
  assert.equal(els.safari.classList.contains("hidden"), false);
  assert.doesNotMatch(els.say.textContent, /not allowed by the user agent/);
});

test("a cancelled Face ID in Safari says so plainly and lets the founder tap again", async () => {
  const { els } = await boot({
    ua: SAFARI_IOS,
    get: async () => { throw Object.assign(new Error("The request is not allowed by the user agent or the platform in the current context."), { name: "NotAllowedError" }); },
  });
  await els.go.fire("click");
  assert.equal(els.say.textContent, "Face ID was cancelled or timed out. Tap Approve to try again.");
  assert.equal(els.go.disabled, false);
});
