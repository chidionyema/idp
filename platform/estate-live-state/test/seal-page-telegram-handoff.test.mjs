// idp#9221: the founder's seal button opens in Telegram's in-app browser, which refuses WebAuthn.
// The seal page must hand off to Safari with the same manifest, not fail with "Not approved".
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { SEAL_PAGE } from "../src/seal-founder.mjs";

const OPEN = "<script>";
const START = SEAL_PAGE.indexOf(OPEN) + OPEN.length;
const SCRIPT = SEAL_PAGE.slice(START, SEAL_PAGE.indexOf("</" + "script>", START));

const MANIFEST = {
  version: "idp-founder-approval-v1",
  requestedAt: "2026-12-04T13:00:00Z",
  baseSha: "a".repeat(40),
  contentSha256: "b".repeat(64),
  change: "Workflow edits",
  targets: [{ pr: 9248, head: "8".repeat(40) }],
};
const HASH = "#" + Buffer.from(JSON.stringify({ manifest: MANIFEST, enrollment_commit: "a".repeat(40), ttl_seconds: 600 })).toString("base64url");

const TELEGRAM_IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const SAFARI_IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

async function run(ua) {
  const els = {};
  const el = (id) => (els[id] ??= {
    id, textContent: "", className: "", disabled: false, attrs: {}, hidden: new Set(id === "safari" ? ["hidden"] : []),
    classList: { add(c) { els[id].hidden.add(c); }, remove(c) { els[id].hidden.delete(c); } },
    setAttribute(k, v) { els[id].attrs[k] = v; },
    appendChild() {},
    addEventListener() {},
  });
  const sandbox = {
    document: { getElementById: el, createElement: () => el("li" + Math.random()) },
    location: { hash: HASH, origin: "https://live.meridianlabs.cloud", pathname: "/seal", hostname: "live.meridianlabs.cloud" },
    history: { replaceState() {} },
    navigator: { userAgent: ua, maxTouchPoints: 5 },
    window: {},
    fetch: async () => ({ json: async () => ({ enrolled: true, rp_id: "meridianlabs.cloud" }) }),
    TextDecoder, TextEncoder, atob, btoa, Uint8Array, crypto: globalThis.crypto, JSON, String, Promise,
  };
  vm.runInNewContext(SCRIPT, sandbox);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return (id) => el(id);
}

test("Telegram's in-app browser is handed to Safari with the same manifest", async () => {
  const el = await run(TELEGRAM_IOS);
  assert.equal(el("safari").attrs.href, `x-safari-https://live.meridianlabs.cloud/seal${HASH}`);
  assert.equal(el("safari").hidden.has("hidden"), false, "the Open in Safari button is shown");
  assert.equal(el("go").hidden.has("hidden"), true, "Approve is not offered where Face ID cannot run");
  assert.match(el("say").textContent, /Safari/);
});

test("Safari itself keeps the Approve button and shows no hand-off", async () => {
  const el = await run(SAFARI_IOS);
  assert.equal(el("safari").hidden.has("hidden"), true);
  assert.equal(el("go").disabled, false);
});
