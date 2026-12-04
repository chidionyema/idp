// idp#9156: Face ID from Telegram's in-app browser. The webview exposes PublicKeyCredential but
// refuses WebAuthn with NotAllowedError, so /login must hand off to Safari with the invite intact
// and must never render a raw DOMException.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { PASSKEY_PAGE } from "../src/passkey-page.mjs";

// Slice the page's one inline script by its exact markers (the page is our own constant, not
// untrusted HTML), so no HTML-matching regular expression is involved.
const OPEN = "<script>";
const START = PASSKEY_PAGE.indexOf(OPEN) + OPEN.length;
const SCRIPT = PASSKEY_PAGE.slice(START, PASSKEY_PAGE.indexOf("</" + "script>", START));
const IDS = [...PASSKEY_PAGE.matchAll(/id="([A-Za-z]+)"/g)].map((m) => m[1]);

const TELEGRAM_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const SAFARI_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

function el(id) {
  const classes = new Set(id === "safariBtn" || id === "safariHint" || id === "inviteEnrollBtn" || id === "faceIdBtn" ? ["hidden"] : []);
  const attrs = {};
  const handlers = {};
  return {
    id, textContent: "", className: "", disabled: false, open: false, value: "",
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    setAttribute: (k, v) => { attrs[k] = String(v); },
    getAttribute: (k) => attrs[k],
    addEventListener: (ev, fn) => { handlers[ev] = fn; },
    fire: (ev) => handlers[ev](),
  };
}

async function boot({ ua, hash = "#invite=abcDEF123_-abcDEF123_-abcDEF1234", telegram = false, create }) {
  const els = Object.fromEntries(IDS.map((i) => [i, el(i)]));
  const fetches = [];
  const ctx = {
    document: { getElementById: (i) => els[i], addEventListener() {}, visibilityState: "visible" },
    navigator: {
      userAgent: ua, maxTouchPoints: 5,
      credentials: { create: create || (async () => { throw Object.assign(new Error("raw"), { name: "NotAllowedError" }); }), get: async () => null },
    },
    location: { origin: "https://live.meridianlabs.cloud", pathname: "/login", search: "", hash, replace() {} },
    history: { replaceState() {} },
    PublicKeyCredential: function () {},
    URLSearchParams, URL, encodeURIComponent, Uint8Array, String, Boolean, JSON, Error,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    setTimeout, clearTimeout, console,
    fetch: async (url) => {
      fetches.push(url);
      return { ok: true, status: 200, json: async () => ({ ok: true, rp: { name: "Meridian", id: "meridianlabs.cloud" }, user: { id: "dQ", name: "f", displayName: "F" }, challenge: "Y2g", registered: false }) };
    },
  };
  if (telegram) ctx.TelegramWebviewProxy = { postEvent() {} };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SCRIPT, ctx);
  await new Promise((r) => setTimeout(r, 20));
  return { els, fetches };
}

test("Telegram in-app browser on iPhone: Safari handoff, invite preserved, no dead Face ID button", async () => {
  const { els, fetches } = await boot({ ua: TELEGRAM_IOS, telegram: true });
  assert.equal(els.safariBtn.classList.contains("hidden"), false, "Open in Safari must show");
  assert.equal(els.inviteEnrollBtn.classList.contains("hidden"), true, "Face ID button must stay hidden");
  assert.equal(
    els.safariBtn.getAttribute("href"),
    "x-safari-https://live.meridianlabs.cloud/login#invite=abcDEF123_-abcDEF123_-abcDEF1234",
  );
  assert.equal(fetches.length, 0, "no challenge is spent inside a browser that cannot use it");
});

test("detection works from the user agent alone (no Telegram proxy object)", async () => {
  const { els } = await boot({ ua: TELEGRAM_IOS, telegram: false });
  assert.equal(els.safariBtn.classList.contains("hidden"), false);
});

test("real Safari keeps the one-tap Face ID path", async () => {
  const { els } = await boot({ ua: SAFARI_IOS });
  assert.equal(els.safariBtn.classList.contains("hidden"), true);
  assert.equal(els.inviteEnrollBtn.classList.contains("hidden"), false);
});

test("NotAllowedError in Safari renders a plain sentence, never the raw DOMException text", async () => {
  const { els } = await boot({ ua: SAFARI_IOS });
  await els.inviteEnrollBtn.fire("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.match(els.status.textContent, /cancelled or timed out/);
  assert.doesNotMatch(els.status.textContent, /raw|user agent or the platform/);
  assert.equal(els.inviteEnrollBtn.disabled, false, "the button comes back for a retry");
});
