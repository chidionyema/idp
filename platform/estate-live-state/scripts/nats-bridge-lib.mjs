// Vendor-neutral NATS JetStream <-> estate-live-state.v1 bridge library (ADR 0012 + live-state spine).
//
// Keeps NATS JetStream (local leaf node, Synadia NGS, OCI ARM A1, or k3s) and the edge live-state
// projector (live.meridianlabs.cloud or any compatible HTTP endpoint) decoupled behind one open
// contract. Neither transport owns the estate exclusively (R43 provider independence).
//
// Invariants:
// - A malformed, missing-value, or BLIND NATS message maps to an explicit BLIND event (never 0/green).
// - An unreachable NATS broker emits a BLIND event and exits 2 (BLIND, never an empty quiet pass).
// - An unreachable or refusing live-state target fails closed with exit 1.

import net from "node:net";
import { eventProblem, STATUSES } from "../src/fold.mjs";

export const BRIDGE_SOURCE = "nats-jetstream-bridge";
export const DEFAULT_INTERVAL_S = 300;

/**
 * Convert one NATS JetStream envelope (ADR 0012 CloudEvents / ESTATE_FLEET JSON) into an
 * `estate-live-state.v1` event ready for POST /append.
 *
 * Never coerces a missing or malformed value to 0 or false: emits explicit BLIND with reason.
 */
export function natsMessageToLiveEvent(msg, { now = Date.now, defaultIntervalS = DEFAULT_INTERVAL_S } = {}) {
  const tsNow = typeof now === "function" ? now() : now;
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
    return {
      source: BRIDGE_SOURCE,
      kind: "nats",
      subject: "malformed",
      ts: tsNow,
      interval_s: defaultIntervalS,
      status: "BLIND",
      reason: "nats message is not an object",
    };
  }

  const rawSubject = typeof msg.subject === "string" && msg.subject.trim() ? msg.subject.trim() : "unknown";
  const seq = Number.isInteger(msg.seq) && msg.seq > 0 ? msg.seq : null;

  let payload = msg.data;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return {
        source: BRIDGE_SOURCE,
        kind: "nats",
        subject: rawSubject,
        ts: tsNow,
        interval_s: defaultIntervalS,
        status: "BLIND",
        reason: "nats payload is not valid JSON",
        evidence: seq !== null ? { nats_seq: seq, nats_subject: rawSubject } : { nats_subject: rawSubject },
      };
    }
  }

  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      source: BRIDGE_SOURCE,
      kind: "nats",
      subject: rawSubject,
      ts: tsNow,
      interval_s: defaultIntervalS,
      status: "BLIND",
      reason: "nats payload is not a JSON object",
      evidence: seq !== null ? { nats_seq: seq, nats_subject: rawSubject } : { nats_subject: rawSubject },
    };
  }

  const source =
    typeof payload.source === "string" && payload.source.trim()
      ? payload.source.trim()
      : typeof payload.from === "string" && payload.from.trim()
        ? payload.from.trim()
        : BRIDGE_SOURCE;
  const kind =
    typeof payload.kind === "string" && payload.kind.trim()
      ? payload.kind.trim()
      : "fleet";
  const subject =
    typeof payload.subject === "string" && payload.subject.trim()
      ? payload.subject.trim()
      : rawSubject;
  const ts =
    typeof payload.ts === "number" && Number.isFinite(payload.ts)
      ? payload.ts > 1e12
        ? payload.ts
        : Math.round(payload.ts * 1000)
      : tsNow;
  const intervalS =
    typeof payload.interval_s === "number" && Number.isFinite(payload.interval_s) && payload.interval_s > 0
      ? payload.interval_s
      : defaultIntervalS;

  const evidence = {
    transport: "nats-jetstream",
    nats_subject: rawSubject,
    ...(seq !== null ? { nats_seq: seq } : {}),
    ...(payload.id ? { envelope_id: String(payload.id) } : {}),
    ...(payload.spiffe_id ? { spiffe_id: String(payload.spiffe_id) } : {}),
  };

  if (payload.status === "BLIND") {
    return {
      source,
      kind,
      subject,
      ts,
      interval_s: intervalS,
      status: "BLIND",
      reason: typeof payload.reason === "string" && payload.reason.trim() ? payload.reason.trim() : "upstream BLIND without reason",
      evidence,
    };
  }

  const status = STATUSES.includes(payload.status) ? payload.status : "DIRECT";
  const value = payload.value !== undefined ? payload.value : payload.text !== undefined ? payload.text : payload.state;

  const candidate = {
    source,
    kind,
    subject,
    ts,
    interval_s: intervalS,
    status,
    value,
    evidence,
  };

  const problem = eventProblem(candidate);
  if (problem !== null) {
    return {
      source,
      kind,
      subject,
      ts,
      interval_s: intervalS,
      status: "BLIND",
      reason: `bridged malformed event: ${problem}`,
      evidence,
    };
  }
  return candidate;
}

/**
 * Push a batch of bridged NATS JetStream messages to any `estate-live-state.v1` HTTP endpoint.
 *
 * Returns {code, accepted, seq, events, out, err}:
 * - 0: bridged and accepted by target (or broker explicitly reported BLIND and target recorded it)
 * - 1: target refused, unreachable, or returned malformed response (fail closed)
 * - 2: BLIND (missing ingest token or unreachable NATS broker when no fallback target accepted BLIND)
 */
export async function bridgeBatch({
  messages,
  brokerError = null,
  base,
  token,
  fetchImpl = fetch,
  now = Date.now,
}) {
  const out = [];
  const err = [];
  if (typeof token !== "string" || token.length === 0) {
    out.push("BLIND  nats-bridge  LIVE_STATE_INGEST_TOKEN is not set; nothing forwarded");
    return { code: 2, accepted: 0, seq: null, events: [], out, err };
  }

  let events;
  if (brokerError) {
    events = [
      {
        source: BRIDGE_SOURCE,
        kind: "transport",
        subject: "nats-jetstream",
        ts: now(),
        interval_s: DEFAULT_INTERVAL_S,
        status: "BLIND",
        reason: `nats broker unreachable: ${brokerError}`,
        evidence: { transport: "nats-jetstream" },
      },
    ];
  } else {
    const list = Array.isArray(messages) ? messages : [];
    if (list.length === 0) {
      out.push("BRIDGE OK  0 messages to forward");
      return { code: 0, accepted: 0, seq: null, events: [], out, err };
    }
    events = list.map((m) => natsMessageToLiveEvent(m, { now }));
  }

  let res;
  try {
    res = await fetchImpl(`${base}/append`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(events),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    err.push(`BRIDGE FAIL  ${base}/append  unreachable: ${e.message}`);
    return { code: 1, accepted: 0, seq: null, events, out, err };
  }

  if (!res.ok) {
    err.push(`BRIDGE FAIL  ${base}/append  HTTP ${res.status}`);
    return { code: 1, accepted: 0, seq: null, events, out, err };
  }

  let body;
  try {
    body = await res.json();
  } catch {
    err.push(`BRIDGE FAIL  ${base}/append  response is not JSON`);
    return { code: 1, accepted: 0, seq: null, events, out, err };
  }

  if (typeof body?.accepted !== "number" || typeof body?.seq !== "number") {
    err.push(`BRIDGE FAIL  ${base}/append  response missing accepted/seq`);
    return { code: 1, accepted: 0, seq: null, events, out, err };
  }

  if (brokerError) {
    out.push(`BLIND  nats-jetstream  recorded on ${base} seq=${body.seq}`);
    return { code: 2, accepted: body.accepted, seq: body.seq, events, out, err };
  }
  out.push(`BRIDGE OK  forwarded=${body.accepted}  seq=${body.seq}`);
  return { code: 0, accepted: body.accepted, seq: body.seq, events, out, err };
}

/**
 * Extract the JetStream stream sequence from a `$JS.ACK.<stream>.<consumer>.<delivered>.<stream_seq>...`
 * reply subject, or null if not a JetStream ack subject.
 */
export function extractJetStreamSeq(replyTo) {
  if (typeof replyTo !== "string" || !replyTo.startsWith("$JS.ACK.")) return null;
  const parts = replyTo.split(".");
  // Standard format: $JS.ACK.<stream>.<consumer>.<num_delivered>.<stream_seq>.<consumer_seq>.<ts>.<pending>
  // Domain/v2 format may carry 2 extra prefix tokens before stream; find the 6th token from the right
  // or fall back to parts[5].
  const seqCandidate = parts.length >= 9 ? parts[parts.length - 4] : parts[5];
  const n = Number(seqCandidate);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Incremental NATS wire-protocol frame parser (handles INFO, PING, PONG, +OK, -ERR, MSG, HMSG
 * across arbitrary TCP chunk boundaries). Returns { frames, rest }.
 */
export function parseNatsFrames(buf) {
  let cursor = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8");
  const frames = [];

  while (cursor.length > 0) {
    const crlf = cursor.indexOf("\r\n");
    if (crlf === -1) break;
    const line = cursor.subarray(0, crlf).toString("utf8");
    const afterLine = crlf + 2;

    if (line.startsWith("INFO ")) {
      let info = {};
      try {
        info = JSON.parse(line.slice(5));
      } catch {
        info = { raw: line.slice(5) };
      }
      frames.push({ type: "INFO", info });
      cursor = cursor.subarray(afterLine);
      continue;
    }
    if (line === "PING") {
      frames.push({ type: "PING" });
      cursor = cursor.subarray(afterLine);
      continue;
    }
    if (line === "PONG") {
      frames.push({ type: "PONG" });
      cursor = cursor.subarray(afterLine);
      continue;
    }
    if (line === "+OK") {
      frames.push({ type: "OK" });
      cursor = cursor.subarray(afterLine);
      continue;
    }
    if (line.startsWith("-ERR")) {
      frames.push({ type: "ERR", detail: line.slice(4).trim() });
      cursor = cursor.subarray(afterLine);
      continue;
    }
    if (line.startsWith("MSG ")) {
      const parts = line.split(/\s+/);
      // MSG <subject> <sid> [reply-to] <#bytes>
      const subject = parts[1] || "";
      const sid = parts[2] || "";
      const replyTo = parts.length >= 5 ? parts[3] : null;
      const byteLen = Number(parts[parts.length - 1]);
      if (!Number.isInteger(byteLen) || byteLen < 0) {
        frames.push({ type: "ERR", detail: `malformed MSG header: ${line}` });
        cursor = cursor.subarray(afterLine);
        continue;
      }
      const totalNeeded = afterLine + byteLen + 2;
      if (cursor.length < totalNeeded) break;
      const payload = cursor.subarray(afterLine, afterLine + byteLen).toString("utf8");
      frames.push({ type: "MSG", subject, sid, replyTo, payload });
      cursor = cursor.subarray(totalNeeded);
      continue;
    }
    if (line.startsWith("HMSG ")) {
      const parts = line.split(/\s+/);
      // HMSG <subject> <sid> [reply-to] <#header-bytes> <#total-bytes>
      const subject = parts[1] || "";
      const sid = parts[2] || "";
      const replyTo = parts.length >= 6 ? parts[3] : null;
      const hdrLen = Number(parts[parts.length - 2]);
      const totalLen = Number(parts[parts.length - 1]);
      if (!Number.isInteger(hdrLen) || !Number.isInteger(totalLen) || hdrLen < 0 || totalLen < hdrLen) {
        frames.push({ type: "ERR", detail: `malformed HMSG header: ${line}` });
        cursor = cursor.subarray(afterLine);
        continue;
      }
      const totalNeeded = afterLine + totalLen + 2;
      if (cursor.length < totalNeeded) break;
      const headers = cursor.subarray(afterLine, afterLine + hdrLen).toString("utf8");
      const payload = cursor.subarray(afterLine + hdrLen, afterLine + totalLen).toString("utf8");
      frames.push({ type: "MSG", subject, sid, replyTo, headers, payload });
      cursor = cursor.subarray(totalNeeded);
      continue;
    }
    // Unknown control line: advance safely so parser never stalls.
    frames.push({ type: "UNKNOWN", line });
    cursor = cursor.subarray(afterLine);
  }

  return { frames, rest: cursor };
}

/**
 * Persistent NATS / JetStream consumer bridge with:
 *   - Real NATS protocol handshake (INFO -> CONNECT -> SUB [queue] + PING/PONG keepalive)
 *   - Durable JetStream pull-fetch support when `stream` + `durable` are configured
 *   - Strict at-least-once acknowledgement: writes `+ACK` to `replyTo` ONLY AFTER `POST /append`
 *     returns HTTP 200 (code === 0); writes `-NAK` on delivery failure so broker replays
 *   - Exponential-backoff reconnect-and-replay loop with explicit BLIND emission on disconnect
 */
export async function runPersistentNatsBridge({
  hostPort,
  subject,
  queueGroup = "",
  stream = "",
  durable = "",
  pullBatch = 10,
  pullExpiresNs = 5_000_000_000,
  base,
  token,
  fetchImpl = fetch,
  now = Date.now,
  minBackoffMs = 200,
  maxBackoffMs = 5_000,
  maxReconnects = Infinity,
  maxMessages = Infinity,
  signal = null,
  onEvent = null,
}) {
  if (!token) {
    return { code: 2, acked: 0, naked: 0, reconnects: 0, reason: "LIVE_STATE_INGEST_TOKEN missing" };
  }
  const [host, portStr] = String(hostPort || "127.0.0.1:4222").split(":");
  const port = Number(portStr || "4222");
  const stats = { code: 0, acked: 0, naked: 0, reconnects: 0, blindEmitted: 0 };
  let attempt = 0;

  const isStopped = () => Boolean(signal?.aborted) || stats.acked >= maxMessages;

  const requestPullBatch = (sock, inbox) => {
    if (!stream || !durable || sock.destroyed) return;
    const reqPayload = JSON.stringify({ batch: pullBatch, expires: pullExpiresNs });
    const bytes = Buffer.byteLength(reqPayload, "utf8");
    sock.write(
      `PUB $JS.API.CONSUMER.MSG.NEXT.${stream}.${durable} ${inbox} ${bytes}\r\n${reqPayload}\r\n`,
    );
  };

  while (!isStopped()) {
    const connectOutcome = await new Promise((resolve) => {
      const sock = net.createConnection({ host, port });
      let buffer = Buffer.alloc(0);
      let connected = false;
      let closed = false;
      let chain = Promise.resolve();
      const inbox = `_INBOX.estate.${durable || "sub"}.1`;

      const finish = (reason, graceful = false) => {
        if (closed) return;
        closed = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        const closeSocket = () => {
          if (graceful && !sock.destroyed) {
            return new Promise((r) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                r();
              };
              sock.once("close", done);
              sock.end();
              setTimeout(() => {
                if (!sock.destroyed) sock.destroy();
                done();
              }, 250).unref();
            });
          }
          sock.destroy();
          return Promise.resolve();
        };
        chain.finally(() => closeSocket().finally(() => resolve({ connected, reason })));
      };

      const onAbort = () => finish("aborted");
      if (signal) {
        if (signal.aborted) {
          finish("aborted");
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const handleFrame = async (frame) => {
        if (frame.type === "INFO" && !connected) {
          connected = true;
          attempt = 0;
          const connectJson = JSON.stringify({
            verbose: false,
            pedantic: false,
            lang: "node",
            version: "1.0.0",
            name: durable ? `estate-nats-bridge-${durable}` : "estate-nats-bridge",
            headers: true,
          });
          sock.write(`CONNECT ${connectJson}\r\n`);
          if (stream && durable) {
            sock.write(`SUB ${inbox} 1\r\n`);
            requestPullBatch(sock, inbox);
          } else {
            const subLine = queueGroup ? `SUB ${subject} ${queueGroup} 1\r\n` : `SUB ${subject} 1\r\n`;
            sock.write(subLine);
          }
          if (onEvent) onEvent({ kind: "connected", hostPort, subject, stream, durable });
          return;
        }

        if (frame.type === "PING") {
          if (!sock.destroyed) sock.write("PONG\r\n");
          return;
        }

        if (frame.type === "MSG") {
          const seq = extractJetStreamSeq(frame.replyTo);
          const res = await bridgeBatch({
            messages: [{ subject: frame.subject, seq, data: frame.payload }],
            base,
            token,
            fetchImpl,
            now,
          });
          if (res.code === 0) {
            stats.acked += 1;
            if (frame.replyTo && !sock.destroyed) {
              sock.write(`PUB ${frame.replyTo} 4\r\n+ACK\r\n`);
            }
            if (onEvent) onEvent({ kind: "acked", subject: frame.subject, seq, acked: stats.acked });
          } else {
            stats.naked += 1;
            if (frame.replyTo && !sock.destroyed) {
              sock.write(`PUB ${frame.replyTo} 4\r\n-NAK\r\n`);
            }
            if (onEvent) onEvent({ kind: "naked", subject: frame.subject, seq, code: res.code });
          }
          if (stats.acked >= maxMessages) {
            finish("max_messages_reached", true);
            return;
          }
          if (stream && durable && !sock.destroyed) {
            requestPullBatch(sock, inbox);
          }
        }
      };

      sock.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const { frames, rest } = parseNatsFrames(buffer);
        buffer = rest;
        for (const frame of frames) {
          chain = chain.then(() => handleFrame(frame));
        }
      });

      sock.on("error", (err) => finish(`socket error: ${err.message}`));
      sock.on("close", () => finish("socket closed"));
    });

    if (isStopped()) break;
    if (stats.reconnects >= maxReconnects) {
      stats.code = 2;
      break;
    }

    // Emit explicit BLIND transport status on disconnect before reconnecting.
    stats.blindEmitted += 1;
    await bridgeBatch({
      brokerError: `${hostPort}: ${connectOutcome.reason}`,
      base,
      token,
      fetchImpl,
      now,
    });
    if (onEvent) onEvent({ kind: "disconnected", reason: connectOutcome.reason, reconnect: stats.reconnects + 1 });

    stats.reconnects += 1;
    const delay = Math.min(maxBackoffMs, minBackoffMs * 2 ** Math.min(attempt, 10));
    attempt += 1;
    await new Promise((r) => setTimeout(r, delay));
  }

  return stats;
}
