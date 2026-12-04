// The founder face speaks through presence core (src/presence.mjs), idp#9312.
//
// AC-F1 every final utterance is a voice.turn for Otto over /v1/mcp on the founder's own session, and an
//       answer that is not a command comes from grounded memory before the generic brief.
// AC-F2 speaking over a reply sends voice.barge_in, only while a reply is playing.
// AC-F3 the exact JSON-RPC the page builds is accepted by the worker on the founder session and returns
//       FOUNDER_SIGNED authority and a live speech token; without the session it is refused.

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.mjs";
import { AEI_PAGE } from "../src/aei-page.mjs";
import { ToolGatewayDO } from "../src/tool-gateway.mjs";
import { PresenceDO, INHABITANTS } from "../src/presence.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";

const READ = "r-secret";
const script = [...AEI_PAGE.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");

test("AC-F1 the face turns every utterance into a voice.turn for Otto and answers from memory first", () => {
  assert.match(script, /fetch\('\/v1\/mcp', \{ method: 'POST', credentials: 'same-origin'/);
  assert.match(script, /presenceCall\('voice\.turn', \{ inhabitant_id: 'otto'/);
  assert.ok(INHABITANTS.some((i) => i.id === "otto" && i.ns === "sanctum:founder"), "Otto is in the presence roster");
  const exec = script.slice(script.indexOf("async function execCmd"), script.indexOf("function startVoice"));
  assert.ok(exec.indexOf("const turn = presenceTurn(") < exec.indexOf("if (t.includes('brief')"), "the turn is recorded before any command branch returns");
  assert.ok(exec.indexOf("L3_CANONICAL_WIKI") < exec.lastIndexOf("speak(briefText())"), "memory answers before the generic brief");
});

test("AC-F2 speaking over a reply fences it, and only then", () => {
  const start = script.slice(script.indexOf("function startVoice"), script.indexOf("function startVoice") + 600);
  assert.match(start, /if \(S\.voiceState === 'speaking'\) presenceBargeIn\(\);\s*stopSpeaking\(\);/);
  assert.match(script, /presenceCall\('voice\.barge_in', \{ inhabitant_id: 'otto'/);
});

function kv() {
  const m = new Map();
  return { async get(k) { return structuredClone(m.get(k)); }, async put(k, v) { m.set(k, structuredClone(v)); }, async delete(k) { return m.delete(k); }, async list({ prefix }) { return new Map([...m].filter(([k]) => k.startsWith(prefix))); }, async transaction(f) { return f(this); }, async getAlarm() { return null; }, async setAlarm() {} };
}
function sql() {
  const db = new DatabaseSync(":memory:");
  return { sql: { exec: (q, ...b) => { const rows = db.prepare(q).all(...b); return { toArray: () => rows }; } }, transactionSync(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } } };
}

test("AC-F3 the page's own request is accepted on the founder session and refused without it", async () => {
  const p = new PresenceDO({ storage: sql() });
  const gw = new ToolGatewayDO({ storage: kv() }, {});
  const live = new EstateLiveStateDO({ storage: kv(), getWebSockets: () => [], acceptWebSocket() {} }, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (r) => live.fetch(r) }) },
    TOOL_GATEWAY: { idFromName: (n) => n, get: () => ({ fetch: (r) => gw.fetch(r) }) },
    PRESENCE: { idFromName: (n) => n, get: () => ({ fetch: (r) => p.fetch(r) }) },
    LIVE_STATE_READ_TOKEN: READ,
    LIVE_STATE_INGEST_TOKEN: "i-secret",
  };
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(READ), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const cookie = `aei_session=${Buffer.from(await crypto.subtle.sign("HMAC", key, enc.encode("estate-live-state:aei-session:v1"))).toString("hex")}`;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "voice.turn", arguments: { inhabitant_id: "otto", session_id: "face-ab12cd34", surface: "WEB_PWA", modality: "VOICE", utterance: "What is the zero spend law?", idempotency_key: "face-ab12cd34-t1" } } });
  const send = (h) => worker.fetch(new Request("https://live.meridianlabs.cloud/v1/mcp", { method: "POST", headers: { "content-type": "application/json", ...h }, body }), env);
  assert.equal((await send({})).status, 401);
  const r = await send({ cookie });
  assert.equal(r.status, 200);
  const out = (await r.json()).result.structuredContent.receipt;
  assert.equal(out.status, "VERIFIED");
  assert.equal(out.output.authority, "FOUNDER_SIGNED");
  assert.match(out.output.speech_token, /^spk_/);
});
