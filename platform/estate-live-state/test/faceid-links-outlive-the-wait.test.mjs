// idp#9211: the founder's Face ID links outlive the wait. Six enrolment links sent on 2026-12-03
// (founder-faceid runs 21:14-22:55Z) expired at 10 minutes before he saw them; a seal link did the
// same; and a page left open past the 5-minute challenge burned its invite on the tap. Measured in a
// real browser (Chromium + virtual authenticator, /tmp rig over this worker): main 5/9 scenarios,
// this change 9/9. These are the server halves of those scenarios.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { BatchGrantDO, MANIFEST_VALID_MS } from "../../founder-passkey/batch-grant-do.mjs";
import { INVITE_TTL_MS } from "../src/passkey-auth.mjs";

function rig() {
  let offset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + offset;
  const mem = () => {
    const m = new Map();
    const s = {
      async get(k) { return m.get(k); }, async put(k, v) { m.set(k, structuredClone(v)); },
      async delete(k) { return m.delete(k); },
      async list({ prefix } = {}) { return new Map([...m].filter(([k]) => !prefix || k.startsWith(prefix))); },
      async transaction(fn) { return fn(s); }, async getAlarm() { return null; }, async setAlarm() {},
    };
    return s;
  };
  const obj = new EstateLiveStateDO({ storage: mem(), getWebSockets: () => [], acceptWebSocket() {} }, {});
  const grants = new BatchGrantDO({ storage: mem() }, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (r) => obj.fetch(r) }) },
    BATCH_GRANTS: { idFromName: (n) => n, get: () => ({ fetch: (r) => grants.fetch(r) }) },
    LIVE_STATE_READ_TOKEN: "r", LIVE_STATE_INGEST_TOKEN: "i",
  };
  const call = (p, { method = "GET", headers = {}, body } = {}) =>
    worker.fetch(new Request(`https://live.meridianlabs.cloud${p}`, {
      method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }), env);
  return { call, advance: (ms) => { offset += ms; }, restore: () => { Date.now = realNow; }, grants };
}

test("an enrolment link lives 24 hours: valid at 11 minutes and at 23 hours, refused at 25", async () => {
  assert.equal(INVITE_TTL_MS, 24 * 3600_000);
  for (const [late, ok] of [[11 * 60_000, true], [23 * 3600_000, true], [25 * 3600_000, false]]) {
    const r = rig();
    try {
      const inv = await (await r.call("/auth/passkey/invite", { method: "POST", headers: { authorization: "Bearer i" }, body: {} })).json();
      r.advance(late);
      const opt = await r.call("/auth/passkey/register/options", { method: "POST", body: { invite: inv.invite } });
      assert.equal(opt.status === 200, ok, `tapped ${late / 60_000} min later`);
    } finally { r.restore(); }
  }
});

test("a seal link lives 24 hours; the grant it mints still lives at most 10 minutes", async () => {
  assert.equal(MANIFEST_VALID_MS, 24 * 3600_000);
  const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("../../founder-passkey/batch-grant-do.mjs", import.meta.url), "utf8"));
  assert.match(src, /nowMs - requestedMs > MANIFEST_VALID_MS/, "the manifest window is the link's life");
  assert.match(src, /const MAX_TTL_SECONDS = 600;/, "the grant's own life is unchanged");
});

test("the login page renews its challenges before they lapse and when shown again", async () => {
  const r = rig();
  try {
    const html = await (await r.call("/login")).text();
    assert.match(html, /function armRenewal\(expiresAt, renew, skew\)/);
    assert.match(html, /armRenewal\(body\.expires_at, \(\) => prefetchRegisterChallenge\(invite\), serverSkew\(r\)\)/);
    assert.match(html, /armRenewal\(loginChallenge\.expires_at, prefetchLoginChallenge, serverSkew\(r\)\)/);
    assert.match(html, /r\.headers\.get\("date"\)/, "the wait is measured on the server's clock");
    assert.match(html, /visibilitychange/);
    assert.equal(/setInterval\s*\(/.test(html), false, "a timer per challenge, never polling");
  } finally { r.restore(); }
});

test("an expired link says what happened in plain words, never a raw server error", async () => {
  const r = rig();
  try {
    const html = await (await r.call("/login")).text();
    assert.match(html, /This one-time Face ID setup link has expired or was already used\./);
    assert.match(html, /Open the newest Face ID button in Telegram\./);
    assert.equal(/say\(prep\.error/.test(html), false, "the server's error word is never shown to the founder");
  } finally { r.restore(); }
});
