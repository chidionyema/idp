// The founder's reply door (idp#8914). No network: fetch is a recorder.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { TELEGRAM_HOST } from "../src/telegram.js";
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
  const tg = rec.calls.find((c) => c.url.includes(TELEGRAM_HOST));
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
    const tg = rec.calls.find((c) => c.url.includes(TELEGRAM_HOST));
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


test("1-tap Telegram callback_query stores founder.approval + steers & resumes cloud AgentSessionDO + answers callback", async () => {
  const rec = recorder();
  const cqUpdate = {
    update_id: 2042,
    callback_query: {
      id: "cq-9052-approve",
      from: { id: CHAT },
      data: "dec:dec-742178d2:approve",
      message: {
        message_id: 6832,
        date: 1796280000,
        chat: { id: CHAT },
        text: "Approve PR #9052?\n\nsession: sess-8415-cloud\nref: dec-742178d2",
      },
    },
  };
  const { res, json } = await call(cqUpdate, { LIVE_STATE_URL: "https://spine.test///" }, rec);
  assert.equal(res.status, 200);
  assert.equal(json.kind, "callback");
  assert.equal(json.stored, true);
  assert.equal(json.steered, true);
  assert.equal(json.resumed, true);
  assert.equal(json.decision_id, "dec-742178d2");
  assert.equal(json.option, "approve");
  assert.equal(json.session_id, "sess-8415-cloud");

  // Durable spine receives BOTH founder.reply and founder.approval (trailing slashes trimmed linearly)
  const append = rec.calls.find((c) => c.url === "https://spine.test/append");
  assert.ok(append, "expected /append call with normalized base URL");
  assert.ok(Array.isArray(append.body) && append.body.length === 2);
  assert.equal(append.body[0].kind, REPLY_KIND);
  assert.equal(append.body[1].kind, "founder.approval");
  assert.equal(append.body[1].subject, "dec-742178d2");
  assert.equal(append.body[1].value.option, "approve");

  // Model- and harness-agnostic cloud AgentSessionDO /steer matches real schema { message, actor }
  const steer = rec.calls.find((c) => c.url === "https://spine.test/sessions/sess-8415-cloud/steer");
  assert.ok(steer, "expected AgentSessionDO /steer call");
  assert.equal(steer.headers.authorization, "Bearer ingest");
  assert.equal(steer.body.actor, "founder");
  assert.match(steer.body.message, /FOUNDER_DECISION option=approve decision_id=dec-742178d2/);
  assert.equal(steer.body.source, "telegram-one-tap");

  // Cloud AgentSessionDO /resume immediately wakes an INTERRUPTED session
  const resume = rec.calls.find((c) => c.url === "https://spine.test/sessions/sess-8415-cloud/resume");
  assert.ok(resume, "expected AgentSessionDO /resume call");
  assert.equal(resume.headers.authorization, "Bearer ingest");
  assert.equal(resume.body.reason, "founder-approval:approve");

  // Instant Telegram answerCallbackQuery stops button spinner
  const ans = rec.calls.find((c) => c.url.endsWith("/answerCallbackQuery"));
  assert.ok(ans, "expected Telegram answerCallbackQuery");
  assert.equal(ans.body.callback_query_id, "cq-9052-approve");
  assert.match(ans.body.text, /resumed sess-8415-cloud/);
});

test("falsifier: stranger or mismatched-group callback_query is refused fail-closed (zero spine write, zero steer)", async () => {
  for (const [fromId, chatId] of [
    [999999, 999999],
    [999999, CHAT],
    [CHAT, 999999],
  ]) {
    const rec = recorder();
    const cq = {
      update_id: 2043,
      callback_query: {
        id: "cq-stranger",
        from: { id: fromId },
        data: "dec:dec-742178d2:approve",
        message: {
          message_id: 6832,
          date: 1796280000,
          chat: { id: chatId },
          text: "session: sess-8415-cloud\nref: dec-742178d2",
        },
      },
    };
    const { res, json } = await call(cq, {}, rec);
    assert.equal(res.status, 200);
    assert.match(json.note, /not the founder/);
    assert.equal(rec.calls.length, 0);
  }
});

test("1-tap callback_query for local-only session (no cloud AgentSessionDO) still persists durable approval for any local harness", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).includes("/sessions/")) return new Response("{}", { status: 404 });
    return new Response("{}", { status: 200 });
  };
  const cqUpdate = {
    update_id: 2044,
    callback_query: {
      id: "cq-local",
      from: { id: CHAT },
      data: "approve:sess-local-pi",
      message: { message_id: 99, date: 1796280001, chat: { id: CHAT }, text: "ref: sess-local-pi" },
    },
  };
  const { res, json } = await call(cqUpdate, {}, { calls, fetchImpl });
  assert.equal(res.status, 200);
  assert.equal(json.stored, true);
  assert.equal(json.steered, false);
  assert.equal(json.resumed, false);
  assert.equal(json.session_id, "sess-local-pi");
  const ans = calls.find((c) => c.url.endsWith("/answerCallbackQuery"));
  assert.match(ans.body.text, /recorded for sess-local-pi/);
});

test("reply to a sovereign/otto decision message extracts dec-<hex> even without ref: line", async () => {
  const decMsg = {
    message_id: 6832,
    from: { is_bot: true },
    text: "dec-742178d2\nApprove PR #9052?\n\noptions:\n1. approve: Approve",
  };
  const { res, json } = await call(update({ text: "approve", parent: decMsg, id: 2045 }));
  assert.equal(res.status, 200);
  assert.equal(json.stored, true);
  assert.equal(json.ref, "dec-742178d2");
});
