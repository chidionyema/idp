import net from "node:net";
import test from "node:test";
import assert from "node:assert/strict";
import {
  natsMessageToLiveEvent,
  bridgeBatch,
  parseNatsFrames,
  extractJetStreamSeq,
  runPersistentNatsBridge,
} from "../scripts/nats-bridge-lib.mjs";
import { fold, findCoercions, snapshotHash } from "../src/fold.mjs";

const NOW = 1_795_880_000_000;

test("valid JetStream envelope bridges into a DIRECT estate-live-state.v1 event with provenance", () => {
  const ev = natsMessageToLiveEvent(
    {
      subject: "estate.fleet.presence.v1",
      seq: 119,
      data: JSON.stringify({
        id: "env-42",
        from: "carbon-antigravity",
        kind: "presence",
        subject: "carbon-antigravity",
        state: "working",
        spiffe_id: "spiffe://estate.internal/ns/agents/sa/carbon",
        ts: 1_795_879_990,
      }),
    },
    { now: () => NOW },
  );
  assert.equal(ev.status, "DIRECT");
  assert.equal(ev.source, "carbon-antigravity");
  assert.equal(ev.kind, "presence");
  assert.equal(ev.subject, "carbon-antigravity");
  assert.equal(ev.value, "working");
  assert.equal(ev.ts, 1_795_879_990_000);
  assert.equal(ev.evidence.transport, "nats-jetstream");
  assert.equal(ev.evidence.nats_seq, 119);
  assert.equal(ev.evidence.spiffe_id, "spiffe://estate.internal/ns/agents/sa/carbon");
});

test("falsifier: malformed or missing-value NATS payload becomes explicit BLIND, never 0", () => {
  const badJson = natsMessageToLiveEvent({ subject: "estate.fleet.x", seq: 7, data: "{not-json" }, { now: () => NOW });
  assert.equal(badJson.status, "BLIND");
  assert.match(badJson.reason, /not valid JSON/);
  assert.equal(badJson.value, undefined);

  const missingVal = natsMessageToLiveEvent(
    { subject: "estate.fleet.y", seq: 8, data: { from: "kimi", kind: "metric", subject: "yield" } },
    { now: () => NOW },
  );
  assert.equal(missingVal.status, "BLIND");
  assert.match(missingVal.reason, /value missing/);

  const snap = fold(
    [
      { ...badJson, seq: 1 },
      { ...missingVal, seq: 2 },
    ],
    NOW,
  );
  assert.deepEqual(findCoercions([{ ...badJson, seq: 1 }, { ...missingVal, seq: 2 }], snap), []);
  assert.equal(snap.blind.length, 2);
});

test("falsifier: unreachable NATS broker records BLIND event on target and exits 2 (never silent green)", async () => {
  let posted = null;
  const res = await bridgeBatch({
    brokerError: "127.0.0.1:4222: ECONNREFUSED",
    base: "https://live.meridianlabs.cloud",
    token: "secret-ingest",
    now: () => NOW,
    fetchImpl: async (url, init) => {
      posted = { url, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ accepted: 1, seq: 12 }), { status: 200 });
    },
  });
  assert.equal(res.code, 2);
  assert.equal(posted.url, "https://live.meridianlabs.cloud/append");
  assert.equal(posted.body.length, 1);
  assert.equal(posted.body[0].status, "BLIND");
  assert.match(posted.body[0].reason, /ECONNREFUSED/);
});

test("falsifier: missing ingest token returns BLIND code 2 without network call", async () => {
  let called = false;
  const res = await bridgeBatch({
    messages: [{ subject: "a", data: { value: 1 } }],
    base: "https://live.meridianlabs.cloud",
    token: "",
    fetchImpl: async () => {
      called = true;
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(res.code, 2);
  assert.equal(called, false);
  assert.match(res.out[0], /BLIND/);
});

test("falsifier: refusing target fails closed with code 1; accepted batch yields deterministic fold parity", async () => {
  const denied = await bridgeBatch({
    messages: [{ subject: "estate.fleet.ok", data: { value: "ready" } }],
    base: "https://live.meridianlabs.cloud",
    token: "wrong",
    now: () => NOW,
    fetchImpl: async () => new Response('{"error":"unauthorized"}', { status: 401 }),
  });
  assert.equal(denied.code, 1);
  assert.match(denied.err[0], /HTTP 401/);

  let forwarded = [];
  const ok = await bridgeBatch({
    messages: [
      { subject: "estate.fleet.ok", seq: 1, data: { from: "carbon", kind: "presence", subject: "carbon", value: "ready" } },
    ],
    base: "https://live.meridianlabs.cloud",
    token: "good",
    now: () => NOW,
    fetchImpl: async (_url, init) => {
      forwarded = JSON.parse(init.body);
      return new Response(JSON.stringify({ accepted: forwarded.length, seq: 5 }), { status: 200 });
    },
  });
  assert.equal(ok.code, 0);
  const snapA = fold([{ ...forwarded[0], seq: 5 }], NOW);
  const snapB = fold([{ ...forwarded[0], seq: 5 }], NOW);
  assert.equal(await snapshotHash(snapA), await snapshotHash(snapB));
});

test("persistent NATS JetStream bridge: CONNECT/SUB/PING-PONG, -NAK on 500, reconnect-and-replay, and +ACK only after 200", async () => {
  const parsed = parseNatsFrames('INFO {"server_id":"S1"}\r\nPING\r\nMSG a.b 1 $JS.ACK.ESTATE.DUR.1.42.1.1700.0 13\r\n{"value":"x"}\r\n');
  assert.equal(parsed.frames.length, 3);
  assert.equal(extractJetStreamSeq(parsed.frames[2].replyTo), 42);

  let connCount = 0;
  const receivedControl = [];
  const ackedSubjects = [];
  const nakedSubjects = [];

  const server = net.createServer((sock) => {
    connCount += 1;
    const myConn = connCount;
    sock.write('INFO {"server_id":"test-js","jetstream":true}\r\n');
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\r\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        receivedControl.push(line);
        if (line.startsWith("SUB ")) {
          sock.write("PING\r\n");
          if (myConn === 1) {
            // Connection 1: send message 1 (target fails with 500 -> expect -NAK), then drop TCP mid-stream.
            const p1 = JSON.stringify({ from: "carbon", kind: "presence", subject: "carbon", value: "booting" });
            sock.write(
              `MSG estate.fleet.presence.v1 1 $JS.ACK.ESTATE_FLEET.LIVE.1.101.1.1700.0 ${Buffer.byteLength(p1)}\r\n${p1}\r\n`,
            );
          } else if (myConn === 2) {
            // Connection 2: replay unacknowledged message 101 -> target answers 200 -> expect +ACK.
            const p1 = JSON.stringify({ from: "carbon", kind: "presence", subject: "carbon", value: "ready" });
            sock.write(
              `MSG estate.fleet.presence.v1 1 $JS.ACK.ESTATE_FLEET.LIVE.2.101.1.1701.0 ${Buffer.byteLength(p1)}\r\n${p1}\r\n`,
            );
          }
        } else if (line.startsWith("PUB $JS.ACK.")) {
          const replySubj = line.split(/\s+/)[1];
          // Next line in buf or future chunk carries +ACK or -NAK
          sock._pendingAckSubject = replySubj;
        } else if (line === "+ACK" && sock._pendingAckSubject) {
          ackedSubjects.push(sock._pendingAckSubject);
          sock._pendingAckSubject = null;
          sock.end();
        } else if (line === "-NAK" && sock._pendingAckSubject) {
          nakedSubjects.push(sock._pendingAckSubject);
          sock._pendingAckSubject = null;
          // Simulate abrupt broker disconnect immediately after NAK to force reconnect + replay.
          sock.destroy();
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  let postAttempts = 0;
  const postedBatches = [];
  try {
    const stats = await runPersistentNatsBridge({
      hostPort: `127.0.0.1:${port}`,
      subject: "estate.fleet.>",
      base: "https://live.meridianlabs.cloud",
      token: "ingest-tok",
      now: () => NOW,
      minBackoffMs: 25,
      maxBackoffMs: 50,
      maxReconnects: 3,
      maxMessages: 1,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        postedBatches.push(body);
        if (body[0]?.status === "BLIND") {
          return new Response(JSON.stringify({ accepted: 1, seq: 90 }), { status: 200 });
        }
        postAttempts += 1;
        if (postAttempts === 1) {
          return new Response(JSON.stringify({ error: "transient_500" }), { status: 500 });
        }
        return new Response(JSON.stringify({ accepted: 1, seq: 91 }), { status: 200 });
      },
    });

    assert.equal(stats.code, 0);
    assert.equal(stats.naked, 1);
    assert.equal(stats.acked, 1);
    assert.equal(stats.reconnects, 1);
    assert.equal(stats.blindEmitted, 1);
    assert.equal(nakedSubjects.length, 1);
    assert.equal(ackedSubjects.length, 1);
    assert.ok(receivedControl.some((l) => l.startsWith("CONNECT ")));
    assert.ok(receivedControl.includes("PONG"));
    assert.ok(postedBatches.some((b) => b[0]?.status === "BLIND"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
