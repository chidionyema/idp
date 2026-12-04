// Falsifiers for #8705 Cloud-Native Event-Driven Estate Pulse on Cloudflare Edge.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { WS_AUTH_PROTOCOL } from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";

function makeRig({ read = "r-secret", ingest = "i-secret" } = {}) {
  const m = new Map();
  const sockets = [];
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
  const state = {
    storage,
    getWebSockets: () => sockets,
    acceptWebSocket(s) { sockets.push(s); },
  };
  const obj = new EstateLiveStateDO(state, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: read,
    LIVE_STATE_INGEST_TOKEN: ingest,
    DEPLOYMENT_ZONE: "zone-b-cloudflare-edge",
    COMMIT_SHA: "pulse8705",
  };
  return { env, obj, sockets };
}

test("/pulse serves cloud-native AEI-2300 UI with zero localhost dependency and zero setInterval polling", async () => {
  const { env } = makeRig();
  const res = await worker.fetch(new Request("https://live.meridianlabs.cloud/pulse"), env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  const html = await res.text();
  assert.match(html, /MERIDIAN ESTATE PULSE/);
  assert.match(html, /new WebSocket/);
  assert.doesNotMatch(html, /127\.0\.0\.1|localhost|8799/, "Cloud Pulse must never reference laptop loopback");
  assert.doesNotMatch(html, /setInterval\s*\(/, "Cloud Pulse must be event-driven, never polling via setInterval");
});

test("/ws subprotocol auth fails closed on missing, malformed, wrong token, or unprovisioned secret", async () => {
  const { env } = makeRig();
  const noTok = await worker.fetch(new Request("https://live.meridianlabs.cloud/ws", { headers: { upgrade: "websocket" } }), env);
  assert.equal(noTok.status, 401);

  const wrongTok = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/ws", {
      headers: { upgrade: "websocket", "sec-websocket-protocol": `${WS_AUTH_PROTOCOL}, wrong-secret` },
    }),
    env,
  );
  assert.equal(wrongTok.status, 401);

  const wrongProto = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/ws", {
      headers: { upgrade: "websocket", "sec-websocket-protocol": "other-proto, r-secret" },
    }),
    env,
  );
  assert.equal(wrongProto.status, 401);

  const unprovisioned = makeRig({ read: "" });
  const r503 = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/ws", {
      headers: { upgrade: "websocket", "sec-websocket-protocol": `${WS_AUTH_PROTOCOL}, r-secret` },
    }),
    unprovisioned.env,
  );
  assert.equal(r503.status, 503);
});

test("/ws authenticated subprotocol receives initial snapshot and real-time /append push without polling", async () => {
  const { env } = makeRig();
  const received = [];
  const origPair = globalThis.WebSocketPair;
  const origResponse = globalThis.Response;

  // Minimal Workers WebSocketPair test double (Node's native Response rejects status 101)
  globalThis.WebSocketPair = function WebSocketPair() {
    const server = { send(msg) { received.push(JSON.parse(msg)); }, close() {} };
    const client = { _isClient: true };
    return { 0: client, 1: server };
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

  try {
    const up = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/ws", {
        headers: { upgrade: "websocket", "sec-websocket-protocol": `${WS_AUTH_PROTOCOL}, r-secret` },
      }),
      env,
    );
    assert.equal(up.status, 101);
    assert.equal(up.headers.get("sec-websocket-protocol"), WS_AUTH_PROTOCOL);
    assert.equal(received.length, 1);
    assert.equal(received[0].type, "snapshot");

    // Append an event -> Durable Object pushes immediately to connected WebSocket!
    const app = await worker.fetch(
      new Request("https://live.meridianlabs.cloud/append", {
        method: "POST",
        headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
        body: JSON.stringify({
          source: "nats-bridge",
          kind: "agent",
          subject: "solomon-cloud",
          status: "DIRECT",
          value: { state: "operating" },
          interval_s: 300,
        }),
      }),
      env,
    );
    assert.equal(app.status, 200);
    assert.equal(received.length, 2);
    assert.equal(received[1].type, "event");
    assert.equal(received[1].snapshot.seq, 1);
    assert.equal(received[1].snapshot.subjects["agent:solomon-cloud"].status, "DIRECT");
  } finally {
    globalThis.WebSocketPair = origPair;
    globalThis.Response = origResponse;
  }
});
