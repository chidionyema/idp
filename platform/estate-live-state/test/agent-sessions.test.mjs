// Strict BDD Acceptance & Integration Tests for Cloud-Native Live Agent Sessions (#8705, #8061).
//
// AC-S1: Fail-closed auth on /sessions, /sessions/:id/steer, /sessions/:id/ws (401/503).
// AC-S2: POST /sessions admits live session in AgentSessionDO, indexes in EstateLiveStateDO, validates 422.
// AC-S3: Worker tool/evidence push arrives live on connected WS with zero polling.
// AC-S4: Mid-flight session.steer (HTTP & WS) broadcasts live AND delivers to worker on next event ack.
// AC-S5: session.interrupt halts worker execution (409) until session.resume restores RUNNING.
// AC-S6: Reconnecting from a second device replays full durable event history (session.snapshot).
// AC-S7: /pulse UI includes Start/Steer/Interrupt/Resume with zero 127.0.0.1/localhost/8799 & zero setInterval.
// AC-S8: wrangler.toml declares AgentSessionDO binding and v2 SQLite migration.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker, { WS_AUTH_PROTOCOL } from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import { AgentSessionDO } from "../src/agent-session-do.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeStorage() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async transaction(fn) { return fn(storage); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  return storage;
}

function makeRig({ read = "r-secret", ingest = "i-secret" } = {}) {
  const liveSockets = [];
  const liveDO = new EstateLiveStateDO(
    { storage: makeStorage(), getWebSockets: () => liveSockets, acceptWebSocket(s) { liveSockets.push(s); } },
    {},
  );
  const sessions = new Map();
  function getSessionDO(name) {
    if (!sessions.has(name)) {
      const socks = [];
      const inst = new AgentSessionDO(
        { storage: makeStorage(), getWebSockets: () => socks, acceptWebSocket(s, tags = []) { s.tags = tags; socks.push(s); }, getTags(s) { return s.tags ?? []; } },
        { LIVE_STATE: { idFromName: n=>n, get:()=>({fetch:req=>liveDO.fetch(req)}) } },
      );
      sessions.set(name, { inst, socks });
    }
    return sessions.get(name);
  }
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => liveDO.fetch(req) }) },
    AGENT_SESSIONS: { idFromName: (n) => n, get: (n) => ({ fetch: (req) => getSessionDO(n).inst.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: read,
    LIVE_STATE_INGEST_TOKEN: ingest,
    DEPLOYMENT_ZONE: "zone-b-cloudflare-edge",
    COMMIT_SHA: "sessions8705",
  };
  return { env, liveDO, getSessionDO };
}

async function liveSnapshot(env){
 return (await worker.fetch(new Request("https://live.meridianlabs.cloud/snapshot",{headers:{authorization:"Bearer r-secret"}}),env)).json();
}
function withMockWs(fn) {
  const origPair = globalThis.WebSocketPair;
  const origResponse = globalThis.Response;
  const allServerSockets = [];
  globalThis.WebSocketPair = function WebSocketPair() {
    const inbox = [];
    const server = {
      inbox,
      send(msg) { inbox.push(typeof msg === "string" && msg.startsWith("{") ? JSON.parse(msg) : msg); },
      close() {},
    };
    allServerSockets.push(server);
    return { 0: { _client: true, server }, 1: server };
  };
  globalThis.Response = class MockWorkersResponse extends origResponse {
    constructor(body, init) {
      if (init && init.status === 101) {
        super(null, { status: 200, headers: init.headers });
        Object.defineProperty(this, "status", { value: 101 });
        this.webSocket = init.webSocket;
      } else {
        super(body, init);
      }
    }
  };
  return Promise.resolve()
    .then(() => fn(allServerSockets))
    .finally(() => {
      globalThis.WebSocketPair = origPair;
      globalThis.Response = origResponse;
    });
}

test("AC-S1: /sessions and /sessions/:id/* fail closed on missing, wrong, or unprovisioned tokens", async () => {
  const { env } = makeRig();
  const r401 = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mission: "audit concierge" }),
    }),
    env,
  );
  assert.equal(r401.status, 401);

  const ws401 = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/sessions/sess-1/ws", { headers: { upgrade: "websocket" } }),
    env,
  );
  assert.equal(ws401.status, 401);

  const unprov = makeRig({ read: "", ingest: "" });
  const r503 = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/sessions", {
      method: "POST",
      headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
      body: JSON.stringify({ mission: "audit concierge" }),
    }),
    unprov.env,
  );
  assert.equal(r503.status, 503);
});

test("AC-S2..AC-S6: end-to-end live session admission, real-time WS push, mid-flight steer, interrupt/resume, and device reconnect", async () => {
  await withMockWs(async () => {
    const { env, getSessionDO } = makeRig();

    // AC-S2: reject missing mission (422) and admit valid session (201)
    const bad = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/sessions", {
        method: "POST",
        headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
        body: JSON.stringify({ session_id: "sess-alpha", mission: "" }),
      }),
      env,
    );
    assert.equal(bad.status, 422);

    const created = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/sessions", {
        method: "POST",
        headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
        body: JSON.stringify({
          session_id: "sess-alpha",
          agent: "concierge-audit",
          model: "pennyd/minimax-m2.7",
          authority: "supervised",
          mission: "Verify R1 concierge release",
        }),
      }),
      env,
    );
    assert.equal(created.status, 201);

    // Indexed inside EstateLiveStateDO snapshot immediately
    const snap = await (
      await worker.fetch(
        new Request("https://live.meridianlabs.cloud/snapshot", { headers: { authorization: "Bearer r-secret" } }),
        env,
      )
    ).json();
    assert.ok(snap.subjects["agent-session:sess-alpha"], "new session must appear in EstateLiveStateDO");
    assert.equal(snap.subjects["agent-session:sess-alpha"].value.event_seq,1);
    assert.equal(snap.subjects["agent-session:sess-alpha"].value.identity_verified,false);

    // AC-S3: phone connects via authenticated WS subprotocol and receives live worker tool event
    const ws1Res = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/sessions/sess-alpha/ws", {
        headers: { upgrade: "websocket", "sec-websocket-protocol": `${WS_AUTH_PROTOCOL}, r-secret` },
      }),
      env,
    );
    assert.equal(ws1Res.status, 101);
    const phone1 = ws1Res.webSocket.server;
    assert.equal(phone1.inbox[0].type, "session.snapshot");
    assert.equal(phone1.inbox[0].events.length, 1);

    const evRes = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/sessions/sess-alpha/event", {
        method: "POST",
        headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
        body: JSON.stringify({ kind: "tool.call", actor: "worker", payload: { tool: "pytest", target: "tests/" } }),
      }),
      env,
    );
    assert.equal(evRes.status, 200);
    assert.equal(phone1.inbox.at(-1).event.kind, "tool.call");

    // AC-S4: observers cannot steer, including when their frame claims founder identity.
    const doRef = getSessionDO("sess-alpha").inst;
    await doRef.webSocketMessage(phone1, JSON.stringify({ type: "session.steer", message: "unauthorized", actor: "founder" }));
    assert.equal(phone1.inbox.at(-1).error, "SESSION_CONTROL_AUTHORITY_REQUIRED");
    const controller = await worker.fetch(new Request("https://live.meridianlabs.cloud/sessions/sess-alpha/ws", {
      headers: { upgrade: "websocket", "sec-websocket-protocol": `${WS_AUTH_PROTOCOL}, i-secret` },
    }), env);
    assert.equal(controller.status, 101);
    await doRef.webSocketMessage(controller.webSocket.server, JSON.stringify({ type: "session.steer", message: "Check voice_endpoints.py next" }));
    assert.equal(phone1.inbox.at(-1).event.kind, "session.steer");

    const nextEv = await (
      await worker.fetch(
        new Request("https://live.meridianlabs.cloud/sessions/sess-alpha/event", {
          method: "POST",
          headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
          body: JSON.stringify({ kind: "tool.result", actor: "worker", payload: { ok: true }, ack_steering: true }),
        }),
        env,
      )
    ).json();
    assert.equal(nextEv.steering_directives.length, 1);
    assert.match(nextEv.steering_directives[0].message, /voice_endpoints\.py/);

    // AC-S5: interrupt blocks further worker events with 409 until resumed
    const intRes = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/sessions/sess-alpha/interrupt", {
        method: "POST",
        headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
        body: JSON.stringify({ reason: "founder hold" }),
      }),
      env,
    );
    assert.equal(intRes.status, 200);
    assert.equal((await liveSnapshot(env)).subjects["agent-session:sess-alpha"].value.status,"INTERRUPTED");

    const blockedEv = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/sessions/sess-alpha/event", {
        method: "POST",
        headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
        body: JSON.stringify({ kind: "tool.call", actor: "worker", payload: { tool: "edit" } }),
      }),
      env,
    );
    assert.equal(blockedEv.status, 409);

    const resRes = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/sessions/sess-alpha/resume", {
        method: "POST",
        headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
        body: "{}",
      }),
      env,
    );
    assert.equal(resRes.status, 200);
    assert.equal((await liveSnapshot(env)).subjects["agent-session:sess-alpha"].value.status,"RUNNING");

    // AC-S6: second device reconnects and gets complete durable history replay
    const ws2Res = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/sessions/sess-alpha/ws", {
        headers: { upgrade: "websocket", "sec-websocket-protocol": `${WS_AUTH_PROTOCOL}, r-secret` },
      }),
      env,
    );
    assert.equal(ws2Res.status, 101);
    const snap2 = ws2Res.webSocket.server.inbox[0];
    assert.equal(snap2.type, "session.snapshot");
    assert.equal(snap2.meta.status, "RUNNING");
    assert.ok(snap2.events.length >= 5, "reconnected device must receive complete durable event history");
    await doRef.webSocketMessage(ws2Res.webSocket.server, JSON.stringify({ type: "session.interrupt" }));
    assert.equal(ws2Res.webSocket.server.inbox.at(-1).error, "SESSION_CONTROL_AUTHORITY_REQUIRED");
  });
});

test("AC-S7 & AC-S8: /pulse serves interactive live session controls with zero localhost/polling and wrangler.toml binds AgentSessionDO", async () => {
  const { env } = makeRig();
  const html = await (await worker.fetch(new Request("https://live.meridianlabs.cloud/pulse"), env)).text();
  assert.match(html, /Start Live Session/);
  assert.match(html, /Steer agent mid-flight/);
  assert.doesNotMatch(html, /127\.0\.0\.1|localhost|8799/);
  assert.doesNotMatch(html, /setInterval\s*\(/);

  const wrangler = fs.readFileSync(path.resolve(__dirname, "../wrangler.toml"), "utf8");
  assert.match(wrangler, /class_name\s*=\s*"AgentSessionDO"/);
  assert.match(wrangler, /new_sqlite_classes\s*=\s*\["AgentSessionDO"\]/);

  const doSource = fs.readFileSync(path.resolve(__dirname, "../src/agent-session-do.mjs"), "utf8");
  assert.doesNotMatch(doSource, /Math\.random\s*\(/, "AgentSessionDO must use crypto.randomUUID, never Math.random (CodeQL #832)");
});

test("AC-Q1..AC-Q3 (#8336): AgentSessionDO binds admission and events to verified QUAD headers and refuses spoofing", async () => {
  const store = new Map();
  const state = {
    storage: {
      get: async (k) => store.get(k),
      put: async (k, v) => store.set(k, v),
      list: async ({ prefix = "" } = {}) => {
        const out = new Map();
        for (const [k, v] of store.entries()) if (k.startsWith(prefix)) out.set(k, v);
        return out;
      },
      transaction: async (fn) => fn(state.storage),
    },
    getWebSockets: () => [],
  };
  const doInst = new AgentSessionDO(state, { REQUIRE_VERIFIED_QUAD: "1" });

  // Unverified session creation must be refused fail-closed (403)
  const unverifiedRes = await doInst.fetch(
    new Request("https://agent-session/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-q1", mission: "m", agent: "spoofed", authority: "autonomous-bounded" }),
    }),
  );
  assert.equal(unverifiedRes.status, 403);

  // Spoofed body.agent mismatching verified QUAD header must be refused (403)
  const spoofRes = await doInst.fetch(
    new Request("https://agent-session/create", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quad-verified": "1",
        "x-quad-id": "quad-abc",
        "x-quad-agent": "real-agent",
        "x-quad-model": "gemini-pro",
      },
      body: JSON.stringify({ session_id: "sess-q1", mission: "m", agent: "other-agent", authority: "autonomous-bounded" }),
    }),
  );
  assert.equal(spoofRes.status, 403);

  // Matching verified QUAD identity succeeds and binds quad_id + identity_verified
  const okRes = await doInst.fetch(
    new Request("https://agent-session/create", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quad-verified": "1",
        "x-quad-id": "quad-abc",
        "x-quad-agent": "real-agent",
        "x-quad-model": "gemini-pro",
      },
      body: JSON.stringify({ session_id: "sess-q1", mission: "m", authority: "autonomous-bounded" }),
    }),
  );
  assert.equal(okRes.status, 201);
  const created = await okRes.json();
  assert.equal(created.session.agent, "real-agent");
  assert.equal(created.session.quad_id, "quad-abc");
  assert.equal(created.session.identity_verified, true);

  // Event with mismatched actor or missing QUAD headers is refused (403)
  const badActor = await doInst.fetch(
    new Request("https://agent-session/event", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quad-verified": "1",
        "x-quad-id": "quad-abc",
        "x-quad-agent": "real-agent",
      },
      body: JSON.stringify({ kind: "tool.call", actor: "impersonator" }),
    }),
  );
  assert.equal(badActor.status, 403);

  const okEvent = await doInst.fetch(
    new Request("https://agent-session/event", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-quad-verified": "1",
        "x-quad-id": "quad-abc",
        "x-quad-agent": "real-agent",
      },
      body: JSON.stringify({ kind: "tool.call", payload: { tool: "read" } }),
    }),
  );
  assert.equal(okEvent.status, 200);
  const evBody = await okEvent.json();
  assert.equal(evBody.event.actor, "real-agent");
  assert.equal(evBody.event.quad_id, "quad-abc");
  assert.equal(evBody.event.identity_verified, true);
});

test("session lifecycle projects completion, rejects forged overwrite and stale sequence",async()=>{
 const {env,liveDO}=makeRig();
 const post=(path,body)=>worker.fetch(new Request("https://live.meridianlabs.cloud"+path,{method:"POST",
  headers:{authorization:"Bearer i-secret","content-type":"application/json"},body:JSON.stringify(body)}),env);
 assert.equal((await post("/sessions",{session_id:"sess-life",mission:"test"})).status,201);
 const prior=(await liveSnapshot(env)).subjects["agent-session:sess-life"];
 assert.equal((await post("/sessions/sess-life/event",{kind:"session.completed",payload:{secret:"not exported"}})).status,200);
 const row=(await liveSnapshot(env)).subjects["agent-session:sess-life"];
 assert.equal(row.value.status,"COMPLETED");assert.equal(row.value.event_seq,2);
 assert.equal(JSON.stringify(row).includes("not exported"),false);
 const replay={...prior,kind:"agent-session",subject:"sess-life"};
 const stale=await liveDO.fetch(new Request("https://live-state/session-projection",{method:"POST",body:JSON.stringify(replay)}));
 assert.equal((await stale.json()).accepted,0);
 assert.equal((await post("/append",replay)).status,403);
 assert.equal((await post("/append",{...replay,value:{status:"RUNNING"}})).status,409);
 assert.equal((await liveSnapshot(env)).subjects["agent-session:sess-life"].value.status,"COMPLETED");
});

test("historical session evidence is exact, redacted and does not certify effects",async()=>{
 const {getSessionDO}=makeRig(),s=getSessionDO("sess-history").inst;
 const headers={"content-type":"application/json","x-quad-verified":"1","x-quad-id":"quad-history","x-quad-agent":"worker-a"};
 const post=(path,body,h=headers)=>s.fetch(new Request("https://agent-session"+path,{method:"POST",headers:h,body:JSON.stringify(body)}));
 assert.equal((await post("/create",{session_id:"sess-history",mission:"test"})).status,201);
 assert.equal((await post("/event",{kind:"tool.result",payload:{private:"not exported"}})).status,200);
 assert.equal((await post("/event",{kind:"tool.result"},{...headers,"x-quad-agent":"impostor"})).status,403);
 assert.equal((await post("/event",{kind:"session.completed"})).status,200);
 const r=await (await post("/evidence",{event_seqs:[1,2,3,999]})).json();
 assert.equal(r.events[0].state,"UNVERIFIED_OR_CONTROLLER_EVENT");
 assert.equal(r.events[1].state,"VERIFIED_WORKER_EVENT");
 assert.equal(r.events[2].state,"VERIFIED_WORKER_EVENT");
 assert.equal(r.events[3].state,"UNKNOWN_EVENT");
 assert.equal(r.operational_certified,false);
 assert.equal(JSON.stringify(r).includes("not exported"),false);
 assert.equal((await post("/evidence",{event_seqs:[2,2]})).status,422);
});
