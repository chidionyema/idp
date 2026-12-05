// ==UserScript==
// @name         genesis-mycelium
// @namespace    https://genesis-founder-surface.pages.dev
// @version      2.0.0
// @description  I-8096-REV2 channel 1: tee AI Studio and Gemini Web model turns to private custody
// @match        https://aistudio.google.com/*
// @match        https://gemini.google.com/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

// Zero human action after install. The token is the one secret the founder stores once, in
// this origin's localStorage: genesis.ingest.token. Everything after that is automatic: a
// finished model turn has its code blocks extracted, SHA-256'd in-page and POSTed to the
// worker, which is where the second channel (Drive) joins it and dedupes by (path, sha256).
//
// v2 (idp#9260): every finished model turn -- AI Studio or Gemini Web -- is sent whole as a
// MERIDIAN-TURN-V1 envelope with a deterministic idempotency key, and the edge keeps it in the
// PRIVATE gemini-sync custody before answering. A turn the edge could not keep stays queued in
// this origin's localStorage and is resent until it is kept: nothing is lost to a closed tab.

(function () {
  "use strict";

  const DEFAULT_ENDPOINT = "https://genesis-founder-surface.pages.dev";
  const TOKEN_KEY = "genesis.ingest.token";
  const URL_KEY = "genesis.ingest.url";
  const QUEUE_KEY = "genesis.ingest.queue";
  const QUEUE_MAX = 200;
  const PART_CHARS = 900000;
  const SURFACES = { "aistudio.google.com": "aistudio", "gemini.google.com": "gemini-web" };
  const PATH = /[A-Za-z0-9._/-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|css|scss|md|html|py|rb|go|rs|java|kt|swift|sh|yml|yaml|toml|sql|txt)$/;
  const FENCE = /```([^\n`]*)\n([\s\S]*?)```/g;

  function bytesToB64(bytes) {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  function pathFromHeader(header, body) {
    const named = header.match(PATH);
    if (named) return named[0];
    const comment = body.match(/^\s*(?:\/\/|#|\/\*)\s*([A-Za-z0-9._/-]+\.\w+)/);
    return comment ? comment[1] : null;
  }

  function extractArtifacts(text) {
    const files = new Map();
    let match;
    FENCE.lastIndex = 0;
    while ((match = FENCE.exec(text || ""))) {
      const header = (match[1] || "").trim();
      const body = match[2] || "";
      const path = pathFromHeader(header, body);
      if (!path) continue;
      files.set(path, body);
    }
    return [...files].map(([path, content]) => ({ path, content }));
  }

  function endpoint() {
    try {
      return localStorage.getItem(URL_KEY) || DEFAULT_ENDPOINT;
    } catch {
      return DEFAULT_ENDPOINT;
    }
  }

  function token() {
    try {
      return localStorage.getItem(TOKEN_KEY) || "";
    } catch {
      return "";
    }
  }

  function surfaceOf(host) {
    return SURFACES[host] || "";
  }

  function threadOf(pathname) {
    return String(pathname || "").replace(/^\/+/, "").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 96) || "unthreaded";
  }

  // The edge recomputes all three digests and refuses a turn whose keys disagree with its bytes.
  async function envelope({ surface, thread, turnIdx, text, files, part, parts, pageUrl }) {
    const payloadSha = await sha256Hex(JSON.stringify({ text, files: files.map((f) => [f.path, f.sha256]) }));
    const key = await sha256Hex(`${surface}|${thread}|${turnIdx}|${part}|${payloadSha}`);
    return {
      key,
      body: {
        source: "stream",
        files,
        turn: {
          thread_id: thread, turn_idx: turnIdx, part, parts, text, payload_sha: payloadSha,
          captured_at: new Date().toISOString(), page_url: pageUrl,
        },
      },
    };
  }

  async function encodeFiles(text) {
    return Promise.all(
      extractArtifacts(text).map(async (file) => {
        const bytes = new TextEncoder().encode(file.content);
        return { path: file.path, content_b64: bytesToB64(bytes), sha256: await sha256Hex(file.content), bytes: bytes.length };
      }),
    );
  }

  /** One finished turn -> one or more envelopes (a turn over PART_CHARS is split, files ride part 0). */
  async function envelopesFor(text, turnIdx, where) {
    const surface = surfaceOf(where.hostname);
    if (!surface || !text || !text.trim()) return [];
    const thread = threadOf(where.pathname);
    const parts = Math.max(1, Math.ceil(text.length / PART_CHARS));
    const files = await encodeFiles(text);
    const out = [];
    for (let part = 0; part < parts; part += 1) {
      out.push(await envelope({
        surface, thread, turnIdx, part, parts, pageUrl: where.href,
        text: text.slice(part * PART_CHARS, (part + 1) * PART_CHARS),
        files: part === 0 ? files : [],
      }));
    }
    return out.map((e) => ({ ...e, surface }));
  }

  function readQueue() {
    try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]"); } catch { return []; }
  }

  function writeQueue(q) {
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q.slice(-QUEUE_MAX))); } catch { /* full: newest kept next time */ }
  }

  async function send(env) {
    const bearer = token();
    if (!bearer) return { ok: false, retry: true, reason: "TOKEN_ABSENT" };
    try {
      const res = await fetch(`${endpoint()}/api/ingest/stream`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-genesis-ingest-token": bearer,
          "x-meridian-surface": env.surface,
          "x-meridian-idempotency-key": env.key,
        },
        body: JSON.stringify(env.body),
        keepalive: JSON.stringify(env.body).length < 60000,
      });
      const body = await res.json().catch(() => ({}));
      // 200 kept, 202 queued at the edge: both are custody. 4xx other than 401/429 will never pass.
      if (res.status === 200 || res.status === 202) return { ok: true, body };
      return { ok: false, retry: res.status >= 500 || res.status === 401 || res.status === 429, body };
    } catch {
      return { ok: false, retry: true, reason: "NETWORK" };
    }
  }

  async function flushQueue() {
    const q = readQueue();
    if (q.length === 0) return;
    const left = [];
    for (const env of q) {
      const r = await send(env);
      if (!r.ok && r.retry) left.push(env);
    }
    writeQueue(left);
  }

  async function submit(text, turnIdx = 0, where = location) {
    const envs = await envelopesFor(text, turnIdx, where);
    if (envs.length === 0) return { ok: false, reason: "NO_TURN" };
    const results = [];
    for (const env of envs) {
      const r = await send(env);
      if (!r.ok && r.retry) writeQueue([...readQueue().filter((e) => e.key !== env.key), env]);
      results.push(r);
    }
    return { ok: results.every((r) => r.ok), results };
  }

  function teeFetch() {
    const original = window.fetch;
    window.fetch = async function (...args) {
      const response = await original.apply(this, args);
      const url = String(args[0]?.url || args[0] || "");
      if (!/aistudio\.google\.com/.test(url)) return response;
      try {
        const clone = response.clone();
        const reader = clone.body?.getReader();
        if (!reader) return response;
        const decoder = new TextDecoder();
        let text = "";
        (async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
          }
          text += decoder.decode();
          if (extractArtifacts(text).length > 0) submit(text).catch(() => {});
        })();
      } catch {
        /* a tee that cannot read must never break the page */
      }
      return response;
    };
  }

  function observeTurns() {
    // A turn is finished when its text has not changed for one quiet period; it is then sent
    // whole, code or no code (AI Studio: ms-chat-turn; Gemini Web: model-response).
    let timer = null;
    let lastSent = "";
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const turns = document.querySelectorAll("ms-chat-turn, [data-turn-role='model'], model-response");
        if (turns.length === 0) return;
        const last = turns[turns.length - 1].innerText || "";
        const mark = `${location.pathname}#${turns.length}#${last.length}`;
        if (!last.trim() || mark === lastSent) return;
        lastSent = mark;
        submit(last, turns.length - 1).catch(() => {});
      }, 4000);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  if (typeof window !== "undefined" && typeof document !== "undefined") {
    teeFetch();
    observeTurns();
    flushQueue().catch(() => {});
    setInterval(() => flushQueue().catch(() => {}), 60000);
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { extractArtifacts, sha256Hex, pathFromHeader, envelopesFor, threadOf, surfaceOf };
  }
})();
