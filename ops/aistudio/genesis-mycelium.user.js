// ==UserScript==
// @name         genesis-mycelium
// @namespace    https://genesis-founder-surface.pages.dev
// @version      3.0.0
// @description  Universal Lossless Custody (idp#9260): WAL IndexedDB outbox, SHA-256 revision fingerprinting, quarantine-never-drop across AI Studio, Gemini Web, DeepSeek Web, ChatGPT Web, Claude Web, Kimi Web, Z.ai Web
// @match        https://aistudio.google.com/*
// @match        https://gemini.google.com/*
// @match        https://chat.deepseek.com/*
// @match        https://chatgpt.com/*
// @match        https://claude.ai/*
// @match        https://kimi.moonshot.cn/*
// @match        https://kimi.com/*
// @match        https://chat.z.ai/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

// v3 (idp#9260 lossless upgrade — closes all 6 source-level sync defects):
// 1. Universal surface contract: AI Studio, Gemini Web, DeepSeek Web, ChatGPT Web, Claude Web, Kimi Web, Z.ai Web.
// 2. Unbounded IndexedDB durable outbox (meridian_custody_outbox_v1: pending + quarantine) — replaces 200-entry localStorage cap.
// 3. Explicit storage error surfacing — never swallows persistence failures silently.
// 4. Quarantine-never-drop on non-retriable HTTP 4xx — never silently deletes queued work.
// 5. Write-Ahead Durable Persistence (WAL) — persists to outbox BEFORE transmitting over fetch.
// 6. SHA-256 revision fingerprinting — equal-length edits are never missed.

(function () {
  "use strict";

  const DEFAULT_ENDPOINT = "https://genesis-founder-surface.pages.dev";
  const TOKEN_KEY = "genesis.ingest.token";
  const URL_KEY = "genesis.ingest.url";
  const IDB_NAME = "meridian_custody_outbox_v1";
  const IDB_STORE_PENDING = "pending";
  const IDB_STORE_QUARANTINE = "quarantine";
  const PART_CHARS = 900000;

  const SURFACES = Object.freeze({
    "aistudio.google.com": "aistudio",
    "gemini.google.com": "gemini-web",
    "chat.deepseek.com": "deepseek-web",
    "chatgpt.com": "chatgpt-web",
    "claude.ai": "claude-web",
    "kimi.moonshot.cn": "kimi-web",
    "kimi.com": "kimi-web",
    "chat.z.ai": "zai-web",
  });

  const TURN_SELECTORS = [
    "ms-chat-turn",
    "[data-turn-role='model']",
    "model-response",
    ".ds-markdown",
    "[data-message-author-role='assistant']",
    "[data-testid='assistant-message']",
    ".chat-content-item-assistant",
  ].join(", ");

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
    return SURFACES[String(host || "").toLowerCase()] || "";
  }

  function threadOf(pathname) {
    return String(pathname || "").replace(/^\/+/, "").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 96) || "unthreaded";
  }

  async function revisionFingerprint(pathname, turnCount, text) {
    const digest = await sha256Hex(String(text || ""));
    return `${pathname}#${turnCount}#${digest}`;
  }

  // The edge recomputes all three digests and refuses a turn whose keys disagree with its bytes.
  async function envelope({ surface, thread, turnIdx, text, files, part, parts, pageUrl }) {
    const payloadSha = await sha256Hex(JSON.stringify({ text, files: files.map((f) => [f.path, f.sha256]) }));
    const key = await sha256Hex(`${surface}|${thread}|${turnIdx}|${part}|${payloadSha}`);
    return {
      key,
      surface,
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
    return out;
  }

  // Unbounded durable outbox: IndexedDB in browsers, explicit Map-backed store in tests/fallback.
  // NEVER truncates to 200 items, NEVER swallows storage errors silently.
  function createOutbox({ idb = typeof indexedDB !== "undefined" ? indexedDB : null, backend = null } = {}) {
    const telemetry = {
      storage_errors: 0,
      last_storage_error: null,
      captured_total: 0,
      acked_total: 0,
      quarantined_total: 0,
    };

    if (backend) {
      return {
        telemetry,
        async putPending(env) {
          try {
            await backend.put(IDB_STORE_PENDING, env.key, { ...env, queued_at: Date.now() });
            telemetry.captured_total += 1;
            return { ok: true };
          } catch (err) {
            telemetry.storage_errors += 1;
            telemetry.last_storage_error = String(err?.message || err);
            return { ok: false, error: "STORAGE_ERROR", detail: telemetry.last_storage_error };
          }
        },
        async deletePending(key) {
          await backend.delete(IDB_STORE_PENDING, key);
          telemetry.acked_total += 1;
        },
        async listPending() {
          return backend.list(IDB_STORE_PENDING);
        },
        async quarantine(env, reason) {
          await backend.put(IDB_STORE_QUARANTINE, env.key, { ...env, quarantined_at: Date.now(), reason });
          await backend.delete(IDB_STORE_PENDING, env.key);
          telemetry.quarantined_total += 1;
        },
        async listQuarantine() {
          return backend.list(IDB_STORE_QUARANTINE);
        },
      };
    }

    const memPending = new Map();
    const memQuarantine = new Map();
    let dbPromise = null;

    function openDb() {
      if (!idb) return Promise.resolve(null);
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve, reject) => {
        const req = idb.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE_PENDING)) db.createObjectStore(IDB_STORE_PENDING, { keyPath: "key" });
          if (!db.objectStoreNames.contains(IDB_STORE_QUARANTINE)) db.createObjectStore(IDB_STORE_QUARANTINE, { keyPath: "key" });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IDB_OPEN_FAILED"));
      });
      return dbPromise;
    }

    async function runTx(storeName, mode, fn) {
      const db = await openDb();
      if (!db) return null;
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = fn(store);
        tx.oncomplete = () => resolve(req ? req.result : undefined);
        tx.onerror = () => reject(tx.error || new Error("IDB_TX_FAILED"));
      });
    }

    return {
      telemetry,
      async putPending(env) {
        const rec = { ...env, queued_at: Date.now() };
        try {
          if (idb) await runTx(IDB_STORE_PENDING, "readwrite", (s) => s.put(rec));
          else memPending.set(env.key, rec);
          telemetry.captured_total += 1;
          return { ok: true };
        } catch (err) {
          telemetry.storage_errors += 1;
          telemetry.last_storage_error = String(err?.message || err);
          if (typeof console !== "undefined" && console.error) {
            console.error("[genesis-mycelium] STORAGE_ERROR:", telemetry.last_storage_error);
          }
          return { ok: false, error: "STORAGE_ERROR", detail: telemetry.last_storage_error };
        }
      },
      async deletePending(key) {
        if (idb) await runTx(IDB_STORE_PENDING, "readwrite", (s) => s.delete(key));
        else memPending.delete(key);
        telemetry.acked_total += 1;
      },
      async listPending() {
        if (idb) return (await runTx(IDB_STORE_PENDING, "readonly", (s) => s.getAll())) || [];
        return [...memPending.values()];
      },
      async quarantine(env, reason) {
        const rec = { ...env, quarantined_at: Date.now(), reason };
        if (idb) {
          await runTx(IDB_STORE_QUARANTINE, "readwrite", (s) => s.put(rec));
          await runTx(IDB_STORE_PENDING, "readwrite", (s) => s.delete(env.key));
        } else {
          memQuarantine.set(env.key, rec);
          memPending.delete(env.key);
        }
        telemetry.quarantined_total += 1;
      },
      async listQuarantine() {
        if (idb) return (await runTx(IDB_STORE_QUARANTINE, "readonly", (s) => s.getAll())) || [];
        return [...memQuarantine.values()];
      },
    };
  }

  async function sendEnvelope(env, { fetchImpl = typeof fetch === "function" ? fetch : null, getToken = token, getEndpoint = endpoint } = {}) {
    const bearer = getToken();
    if (!bearer) return { ok: false, action: "RETRY", reason: "TOKEN_ABSENT" };
    if (!fetchImpl) return { ok: false, action: "RETRY", reason: "FETCH_UNAVAILABLE" };
    try {
      const payloadText = JSON.stringify(env.body);
      const res = await fetchImpl(`${getEndpoint()}/api/ingest/stream`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-genesis-ingest-token": bearer,
          "x-meridian-surface": env.surface,
          "x-meridian-idempotency-key": env.key,
        },
        body: payloadText,
        keepalive: payloadText.length < 60000,
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 200 || res.status === 202) return { ok: true, action: "ACK", status: res.status, body };
      if (res.status >= 500 || res.status === 401 || res.status === 408 || res.status === 429) {
        return { ok: false, action: "RETRY", status: res.status, body };
      }
      // Non-retriable 4xx (400/422): NEVER drop silently; move to durable quarantine.
      return { ok: false, action: "QUARANTINE", status: res.status, body };
    } catch (err) {
      return { ok: false, action: "RETRY", reason: "NETWORK", detail: String(err?.message || err) };
    }
  }

  // Write-Ahead Log submission: durably persist EVERY envelope BEFORE transmitting.
  async function submitWithOutbox(outbox, text, turnIdx, where, sendOpts = {}) {
    const envs = await envelopesFor(text, turnIdx, where);
    if (envs.length === 0) return { ok: false, reason: "NO_TURN", results: [] };
    const results = [];
    for (const env of envs) {
      const wal = await outbox.putPending(env);
      if (!wal.ok) {
        results.push({ ok: false, action: "STORAGE_ERROR", error: wal.error, detail: wal.detail });
        continue;
      }
      const r = await sendEnvelope(env, sendOpts);
      if (r.action === "ACK") {
        await outbox.deletePending(env.key);
      } else if (r.action === "QUARANTINE") {
        await outbox.quarantine(env, { status: r.status, body: r.body });
      }
      // action === "RETRY": stays safely in pending outbox until next flush.
      results.push(r);
    }
    return { ok: results.every((r) => r.ok), results };
  }

  async function flushOutbox(outbox, sendOpts = {}) {
    const items = await outbox.listPending();
    let acked = 0;
    let quarantined = 0;
    let remaining = 0;
    for (const env of items) {
      const r = await sendEnvelope(env, sendOpts);
      if (r.action === "ACK") {
        await outbox.deletePending(env.key);
        acked += 1;
      } else if (r.action === "QUARANTINE") {
        await outbox.quarantine(env, { status: r.status, body: r.body });
        quarantined += 1;
      } else {
        remaining += 1;
      }
    }
    return { acked, quarantined, remaining };
  }

  const defaultOutbox = createOutbox();

  function teeFetch() {
    const original = window.fetch;
    window.fetch = async function (...args) {
      const response = await original.apply(this, args);
      const url = String(args[0]?.url || args[0] || "");
      if (!/(aistudio\.google\.com|chat\.deepseek\.com)/.test(url)) return response;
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
          if (extractArtifacts(text).length > 0) {
            submitWithOutbox(defaultOutbox, text, 0, location).catch(() => {});
          }
        })();
      } catch {
        /* a tee that cannot read must never break the page */
      }
      return response;
    };
  }

  function observeTurns() {
    let timer = null;
    let lastFingerprint = "";
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const turns = document.querySelectorAll(TURN_SELECTORS);
        if (turns.length === 0) return;
        const last = turns[turns.length - 1].innerText || "";
        if (!last.trim()) return;
        const fp = await revisionFingerprint(location.pathname, turns.length, last);
        if (fp === lastFingerprint) return;
        lastFingerprint = fp;
        await submitWithOutbox(defaultOutbox, last, turns.length - 1, location);
      }, 4000);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  if (typeof window !== "undefined" && typeof document !== "undefined") {
    teeFetch();
    observeTurns();
    flushOutbox(defaultOutbox).catch(() => {});
    window.addEventListener("online", () => flushOutbox(defaultOutbox).catch(() => {}));
    setInterval(() => flushOutbox(defaultOutbox).catch(() => {}), 60000);
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      SURFACES,
      extractArtifacts,
      sha256Hex,
      pathFromHeader,
      envelopesFor,
      threadOf,
      surfaceOf,
      revisionFingerprint,
      createOutbox,
      sendEnvelope,
      submitWithOutbox,
      flushOutbox,
    };
  }
})();
