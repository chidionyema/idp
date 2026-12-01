// The founder's reply door (idp#8914). No network: fetch is a recorder.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import {
  NOTIFY_PATH,
  REPLIES_PATH,
  REPLY_KIND,
  founderMessage,
  handleNotify,
  handleReplies,
  readBearer,
  webhookSecret,
} from "../src/replies.js";

const BOT = "123:notify-bot-token";
const CHAT = 4242;

function env(over = {}) {
  return {
    NOTIFY_BOT_TOKEN: BOT,
    NOTIFY_CHAT_ID: String(CHAT),
    LIVE_STATE_INGEST_TOKEN: "ingest",
    LIVE_STATE_READ_TOKEN: "read",
    ...over,
  };
}

function recorder({ spine = 200, telegram = 200, throwSpine = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null, headers: init?.headers });
    if (String(url).includes("/append")) {
      if (throwSpine) throw new Error("spine down");
      return new Response("{}", { status: spine });
    }
    return new Response("{}", { status: telegram });
  };
  return { calls, fetchImpl };
}

const AGENT_MSG = { message_id: 7, from: { is_bot: true }, text: "FOUNDER ACTION: approve the seal?\n\nref: session-abc123" };

function update({ text = "yes, approve", chat = CHAT, parent = AGENT_MSG, id = 991 } = {}) {
  return { update_id: id, message: { message_id: 8, date: 1, chat: { id: chat }, text, ...(parent ? { reply_to_message: parent } : {}) } };
}

async function call(body, over = {}, rec = recorder(), secret) {
  const s = secret ?? (await webhookSecret(BOT));
  const req = new Request(`https://edge${NOTIFY_PATH}`, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": s },
    body: JSON.stringify(body),
  });
  const res = await handleNotify(req, env(over), JSON.stringify(body), rec.fetchImpl);
  return { res, json: await res.json(), rec };
}

test("a reply to an agent message is stored at the spine under its ref and acked", async () => {
  const { res, json, rec } = await call(update());
  assert.equal(res.status, 200);
  assert.deepEqual([json.stored, json.ref], [true, "session-abc123"]);
  const append = rec.calls.find((c) => c.url.endsWith("/append"));
  assert.equal(append.headers.authorization, "Bearer ingest");
  assert.equal(append.body.kind, REPLY_KIND);
  assert.equal(append.body.subject, "991");
  assert.equal(append.body.status, "DIRECT");
  assert.equal(append.body.value.text, "yes, approve");
  assert.ok(append.body.interval_s >= 30 * 24 * 3600, "a reply must not go BLIND in fifteen minutes");
  const tg = rec.calls.find((c) => c.url.includes("api.telegram.org"));
  assert.match(tg.url, /bot123:notify-bot-token\/sendMessage$/);
  assert.equal(tg.body.text, "✓ delivered to session-abc123");
  assert.equal(tg.body.reply_parameters.message_id, 8);
});

test("a wrong or missing secret is refused before the body is read", async () => {
  for (const s of ["nope", ""]) {
    const { res, rec } = await call(update(), {}, recorder(), s);
    assert.equal(res.status, 401);
    assert.equal(rec.calls.length, 0);
  }
});

test("a secret made from another bot's token is refused", async () => {
  const { res } = await call(update(), {}, recorder(), await webhookSecret("999:other-bot"));
  assert.equal(res.status, 401);
});

test("a stranger's chat is never stored and never answered", async () => {
  const { res, json, rec } = await call(update({ chat: 777 }));
  assert.equal(res.status, 200);
  assert.equal(json.stored, undefined);
  assert.equal(rec.calls.length, 0);
});

test("with no chat id configured every message is refused (fail closed)", async () => {
  const { rec } = await call(update(), { NOTIFY_CHAT_ID: "" });
  assert.equal(rec.calls.length, 0);
});

test("a spine that refuses or is down is told to the founder as NOT delivered, still 200", async () => {
  for (const rec of [recorder({ spine: 500 }), recorder({ throwSpine: true })]) {
    const { res, json } = await call(update(), {}, rec);
    assert.equal(res.status, 200);
    assert.equal(json.stored, false);
    const tg = rec.calls.find((c) => c.url.includes("api.telegram.org"));
    assert.match(tg.body.text, /^✗ NOT delivered to session-abc123/);
  }
});

test("a plain message with no ref lands in the inbox and says so", async () => {
  const { json, rec } = await call(update({ parent: null }));
  assert.equal(json.ref, null);
  assert.equal(json.stored, true);
  assert.match(rec.calls.at(-1).body.text, /^✓ delivered to the inbox/);
});

test("a reply to a human's message carries no ref, even if it quotes one", () => {
  const m = founderMessage(update({ parent: { message_id: 3, from: { is_bot: false }, text: "x\nref: forged-ref" } }));
  assert.equal(m.ref, null);
});

test("an update with no text is acknowledged and ignored", async () => {
  const { res, rec } = await call({ update_id: 5, message: { chat: { id: CHAT }, sticker: {} } });
  assert.equal(res.status, 200);
  assert.equal(rec.calls.length, 0);
});

test("the door is closed, not open, when the worker has no bot token", async () => {
  const { res } = await call(update(), { NOTIFY_BOT_TOKEN: "" });
  assert.equal(res.status, 503);
});

test("the worker routes the notify path to this door, not to Otto's", async () => {
  const req = new Request(`https://edge${NOTIFY_PATH}`, { method: "POST", body: "{}" });
  const res = await worker.fetch(req, env());
  assert.equal(res.status, 401);
});

test("health says whether the reply door is wired", async () => {
  const res = await worker.fetch(new Request("https://edge/health"), env());
  assert.equal((await res.json()).replies, true);
  const off = await worker.fetch(new Request("https://edge/health"), env({ LIVE_STATE_INGEST_TOKEN: "" }));
  assert.equal((await off.json()).replies, false);
});

function snapshotFetch(subjects, status = 200) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.authorization });
    return new Response(JSON.stringify({ seq: 9, subjects }), { status });
  };
  return { calls, fetchImpl };
}

const SUBJECTS = {
  "founder.reply:1": { status: "DIRECT", seq: 3, ts: 10, value: { ref: "a", text: "one" } },
  "founder.reply:2": { status: "DIRECT", seq: 7, ts: 20, value: { ref: "b", text: "two" } },
  "founder.reply:3": { status: "BLIND", seq: 8, ts: 30, value: null },
  "optimus.cost:x": { status: "DIRECT", seq: 5, ts: 15, value: 1 },
};

async function read(bearer, after = "", rec = snapshotFetch(SUBJECTS), over = {}) {
  const req = new Request(`https://edge${REPLIES_PATH}${after ? `?after=${after}` : ""}`, {
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  });
  const res = await handleReplies(req, env(over), rec.fetchImpl);
  return { res, json: await res.json(), rec };
}

test("the laptop reads only live founder replies after its cursor, oldest first", async () => {
  const { res, json, rec } = await read(await readBearer(BOT), "3");
  assert.equal(res.status, 200);
  assert.deepEqual(json.replies.map((r) => [r.seq, r.ref, r.text]), [[7, "b", "two"]]);
  assert.equal(rec.calls[0].auth, "Bearer read");
  const all = await read(await readBearer(BOT));
  assert.deepEqual(all.json.replies.map((r) => r.seq), [3, 7]);
});

test("the read door refuses the webhook secret, a wrong bearer and no bearer", async () => {
  for (const b of [await webhookSecret(BOT), "nope", ""]) {
    const { res, rec } = await read(b);
    assert.equal(res.status, 401);
    assert.equal(rec.calls.length, 0);
  }
});

test("a spine that fails is a 502, never an empty list", async () => {
  const { res, json } = await read(await readBearer(BOT), "", snapshotFetch({}, 500));
  assert.equal(res.status, 502);
  assert.equal(json.replies, undefined);
});
