import { test } from "node:test";
import assert from "node:assert/strict";
import { proveCloudSession, proveSessionProjection, wsUrlFor } from "../scripts/prove-cloud-session.mjs";

test("wsUrlFor builds authenticated wss:// and ws:// session URLs", () => {
  assert.equal(wsUrlFor("https://live.meridianlabs.cloud/", "sess-1"), "wss://live.meridianlabs.cloud/sessions/sess-1/ws");
  assert.equal(wsUrlFor("http://127.0.0.1:8787", "sess-2"), "ws://127.0.0.1:8787/sessions/sess-2/ws");
});

test("proveCloudSession fails BLIND (exit 2) when LIVE_STATE_INGEST_TOKEN is unset", async () => {
  const res = await proveCloudSession({ base: "https://live.meridianlabs.cloud", token: "" });
  assert.equal(res.ok, false);
  assert.equal(res.code, 2);
  assert.match(res.error, /BLIND/);
});

test("proveCloudSession proves full admission, tool.call, mid-flight steer, interrupt, and resume over WS", async () => {
  const listeners = { open: [], message: [], error: [] };
  let closed = false;
  const emit = (type, ev) => {
    for (const fn of [...listeners[type]]) fn(ev);
  };

  class FakeWS {
    constructor(url, protocols) {
      assert.match(url, /^wss:\/\/live\.meridianlabs\.cloud\/sessions\/cloud-proof-test\/ws$/);
      assert.deepEqual(protocols, ["estate-bearer", "tok-live"]);
      queueMicrotask(() => {
        emit("open", {});
        emit("message", { data: JSON.stringify({ type: "session.snapshot", events: [{ seq: 1 }] }) });
      });
    }
    addEventListener(type, fn) { listeners[type].push(fn); }
    close() { closed = true; }
  }

  let seq = 1;
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.pathname === "/sessions" && opts.method === "POST") {
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    }
    if (u.pathname.endsWith("/event")) {
      const body = JSON.parse(opts.body);
      seq++;
      queueMicrotask(() => emit("message", { data: JSON.stringify({ type: "session.event", event: { seq, ...body } }) }));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.pathname.endsWith("/steer")) {
      const body = JSON.parse(opts.body);
      seq++;
      queueMicrotask(() => emit("message", { data: JSON.stringify({ type: "session.event", event: { seq, kind: "session.steer", payload: body } }) }));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.pathname.endsWith("/interrupt")) {
      seq++;
      queueMicrotask(() => emit("message", { data: JSON.stringify({ type: "session.event", event: { seq, kind: "session.interrupted", payload: { status: "INTERRUPTED" } } }) }));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.pathname.endsWith("/resume")) {
      seq++;
      queueMicrotask(() => emit("message", { data: JSON.stringify({ type: "session.event", event: { seq, kind: "session.resumed", payload: { status: "RUNNING" } } }) }));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.pathname === "/sessions/cloud-proof-test") {
      return new Response(JSON.stringify({ seq, meta: { status: "RUNNING" }, steering_queue: [{ seq: 3 }] }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const res = await proveCloudSession({
    base: "https://live.meridianlabs.cloud",
    token: "tok-live",
    runnerId: "test",
    fetchImpl,
    WebSocketImpl: FakeWS,
  });
  assert.equal(res.ok, true);
  assert.equal(res.code, 0);
  assert.equal(res.summary.final_status, "RUNNING");
  assert.equal(res.summary.steering_queue_len, 1);
  assert.equal(res.summary.ws_frames_received, 5);
  assert.equal(res.summary.receipt_sha256.length, 64);
  assert.equal(closed, true);
});

test("production projection proof refuses missing credentials and revision mismatch",async()=>{
 const x=await proveSessionProjection({token:"",readToken:"r",expectedSha:"a".repeat(40)});
 assert.equal(x.ok,false);
 const y=await proveSessionProjection({token:"i",readToken:"r",expectedSha:"a".repeat(40),fetchImpl:async()=>new Response(JSON.stringify({commit_sha:"b".repeat(40)}))});
 assert.equal(y.ok,false);assert.match(y.error,/exact deployed revision/);
});
