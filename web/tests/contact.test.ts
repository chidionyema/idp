import test from "node:test";
import assert from "node:assert/strict";
import {
  RateLimiter,
  clientKey,
  deliveryPayload,
  deliveryTarget,
  scrub,
  telegramPayload,
  telegramTarget,
  telegramReceipt,
  validateContact,
} from "../lib/contact.ts";

const valid = {
  name: "Dana Whitfield",
  email: "dana@example.com",
  company: "Northwind",
  message: "We run three retrieval pipelines and the p95 latency is drifting upward.",
};

test("accepts a well-formed submission and normalises it", () => {
  const result = validateContact({ ...valid, email: "  Dana@Example.COM  ", name: "  Dana   Whitfield " });
  assert.equal(result.ok, true);
  assert.equal(result.value?.email, "dana@example.com");
  assert.equal(result.value?.name, "Dana Whitfield");
});

test("company is optional", () => {
  const { company, ...withoutCompany } = valid;
  assert.equal(company, "Northwind");
  const result = validateContact(withoutCompany);
  assert.equal(result.ok, true);
  assert.equal(result.value?.company, "");
});

test("rejects an empty submission field by field", () => {
  const result = validateContact({ name: "", email: "", message: "" });
  assert.equal(result.ok, false);
  assert.deepEqual(Object.keys(result.errors).sort(), ["email", "message", "name"]);
});

test("rejects addresses that are not addresses", () => {
  for (const email of ["dana", "dana@", "@example.com", "dana@example", "dana @example.com", "dana@example.c"]) {
    const result = validateContact({ ...valid, email });
    assert.equal(result.ok, false, `expected ${JSON.stringify(email)} to be rejected`);
    assert.equal(result.errors.email, "That does not look like an email address");
  }
});

test("accepts plus-addressing and multi-label domains", () => {
  for (const email of ["dana+projects@example.co.uk", "d.whitfield@sub.example.com"]) {
    assert.equal(validateContact({ ...valid, email }).ok, true, `expected ${email} to be accepted`);
  }
});

test("enforces the message bounds", () => {
  assert.equal(validateContact({ ...valid, message: "too short" }).ok, false);
  assert.equal(validateContact({ ...valid, message: "x".repeat(5001) }).ok, false);
  assert.equal(validateContact({ ...valid, message: "x".repeat(20) }).ok, true);
});

test("enforces the name and company bounds", () => {
  assert.equal(validateContact({ ...valid, name: "x".repeat(121) }).ok, false);
  assert.equal(validateContact({ ...valid, company: "x".repeat(201) }).ok, false);
});

test("scrub removes control characters and surrounding whitespace", () => {
  assert.equal(scrub("  hi\u0000there\u001b  "), "hithere");
  assert.equal(scrub(undefined), "");
  assert.equal(scrub(42), "");
});

test("non-object input does not throw", () => {
  for (const bad of [null, undefined, "string", 42, []]) {
    const result = validateContact(bad);
    assert.equal(result.ok, false);
  }
});

test("rate limiter allows the limit then refuses, with a retry hint", () => {
  let now = 1_000_000;
  const limiter = new RateLimiter(3, 60_000, () => now);

  for (let i = 0; i < 3; i++) {
    const gate = limiter.check("1.2.3.4");
    assert.equal(gate.allowed, true, `attempt ${i + 1} should be allowed`);
  }

  const blocked = limiter.check("1.2.3.4");
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0 && blocked.retryAfterSeconds <= 60);

  // A different caller is unaffected.
  assert.equal(limiter.check("5.6.7.8").allowed, true);
});

test("rate limiter forgets callers once the window elapses", () => {
  let now = 1_000_000;
  const limiter = new RateLimiter(1, 60_000, () => now);
  assert.equal(limiter.check("k").allowed, true);
  assert.equal(limiter.check("k").allowed, false);
  now += 60_001;
  assert.equal(limiter.check("k").allowed, true);
});

test("rate limiter prune keeps live keys and drops expired ones", () => {
  let now = 1_000_000;
  const limiter = new RateLimiter(2, 60_000, () => now);
  limiter.check("old");
  now += 61_000;
  limiter.check("fresh");
  assert.equal(limiter.size, 2);
  limiter.prune();
  assert.equal(limiter.size, 1);
});

test("delivery target is absent until configured", () => {
  assert.equal(deliveryTarget({}), null);
  assert.equal(deliveryTarget({ CONTACT_WEBHOOK_URL: "   " }), null);
});

// The cluster mounting the Secret as files instead of env vars is a shape this site must be
// able to run in: kyverno's secrets-not-from-env-vars refuses the other one. If this read did
// not work, the deployed site would answer 503 forever while every test here stayed green.
test("delivery target reads the mounted files when the env is empty", () => {
  const files: Record<string, string> = {
    CONTACT_WEBHOOK_URL: " https://hooks.example.com/deploy\n",
    CONTACT_WEBHOOK_TOKEN: "s3cret\n",
  };
  const readSecret = (name: string) => files[name];
  const target = deliveryTarget({}, readSecret);
  assert.equal(target?.url, "https://hooks.example.com/deploy");
  assert.equal(target?.token, "s3cret");
});

test("an absent secret file is still an unconfigured deployment", () => {
  assert.equal(deliveryTarget({}, () => undefined), null);
});

test("the environment still wins over the files", () => {
  const readSecret = () => "https://from-file.example/hook";
  assert.equal(deliveryTarget({ CONTACT_WEBHOOK_URL: "https://from-env.example/hook" }, readSecret)?.url,
    "https://from-env.example/hook");
});

test("delivery target rejects anything that is not an https URL", () => {
  assert.equal(deliveryTarget({ CONTACT_WEBHOOK_URL: "http://insecure.example/hook" }), null);
  assert.equal(deliveryTarget({ CONTACT_WEBHOOK_URL: "not a url" }), null);
  assert.equal(deliveryTarget({ CONTACT_WEBHOOK_URL: "ftp://example.com/hook" }), null);
  assert.equal(deliveryTarget({ CONTACT_WEBHOOK_URL: "http://localhost:8080/hook" })?.url, "http://localhost:8080/hook");
});

test("delivery target carries the token when one is set", () => {
  const target = deliveryTarget({ CONTACT_WEBHOOK_URL: "https://hooks.example.com/x", CONTACT_WEBHOOK_TOKEN: "t" });
  assert.equal(target?.url, "https://hooks.example.com/x");
  assert.equal(target?.token, "t");
  assert.equal(deliveryTarget({ CONTACT_WEBHOOK_URL: "https://hooks.example.com/x" })?.token, undefined);
});

test("client key prefers the first forwarded address", () => {
  assert.equal(clientKey(new Headers({ "x-forwarded-for": "9.9.9.9, 10.0.0.1" })), "9.9.9.9");
  assert.equal(clientKey(new Headers({ "x-real-ip": "8.8.8.8" })), "8.8.8.8");
  assert.equal(clientKey(new Headers()), "unidentified");
});

test("delivery payload is the validated value plus provenance", () => {
  const payload = deliveryPayload({ name: "A", email: "a@b.co", company: "", message: "hello there friend" }, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(payload, {
    source: "merian-intelligence/contact",
    received_at: "2026-01-01T00:00:00.000Z",
    name: "A",
    email: "a@b.co",
    company: "",
    message: "hello there friend",
  });
});

// Telegram delivery. Fake token: right shape, not a credential.
const TOKEN = "123456789:AAFakeFakeFakeFakeFakeFakeFakeFake_x";

test("telegram target is absent unless both the token and the chat are set", () => {
  assert.equal(telegramTarget({}), null);
  assert.equal(telegramTarget({ TELEGRAM_BOT_TOKEN: TOKEN }), null);
  assert.equal(telegramTarget({ TELEGRAM_CHAT_ID: "42" }), null);
});

test("telegram target reads the mounted files and builds the sendMessage url", () => {
  const files: Record<string, string> = { TELEGRAM_BOT_TOKEN: ` ${TOKEN}\n`, TELEGRAM_CHAT_ID: "-1001234567890\n" };
  const target = telegramTarget({}, (n) => files[n]);
  assert.equal(target?.url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.equal(target?.chatId, "-1001234567890");
});

test("telegram target refuses a malformed token or chat id rather than building a url from it", () => {
  assert.equal(telegramTarget({ TELEGRAM_BOT_TOKEN: "x/../evil", TELEGRAM_CHAT_ID: "42" }), null);
  assert.equal(telegramTarget({ TELEGRAM_BOT_TOKEN: `${TOKEN}/../x`, TELEGRAM_CHAT_ID: "42" }), null);
  assert.equal(telegramTarget({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "42 OR 1" }), null);
});

test("telegram payload is plain text, carries the enquiry, and stays inside Telegram's limit", () => {
  const body = telegramPayload("42", { name: "Ada", email: "ada@example.com", company: "Acme", message: "*hi* <b>x</b>" },
    "2026-10-19T17:00:00.000Z");
  assert.equal(body.chat_id, "42");
  assert.ok(body.text.includes("ada@example.com") && body.text.includes("Acme") && body.text.includes("*hi* <b>x</b>"));
  assert.equal("parse_mode" in body, false);
  const long = telegramPayload("42", { name: "A", email: "a@b.co", message: "x".repeat(10_000) }, "t");
  assert.ok(long.text.length <= 4096);
});


test("Telegram acknowledgement binds exact chat, text and provider message id",()=>{
 const body={ok:true,result:{message_id:123,chat:{id:-42,username:"approved_channel"},text:"tagged enquiry"}};
 assert.equal(telegramReceipt(body,"-42","tagged enquiry"),123);
 assert.equal(telegramReceipt(body,"@Approved_Channel","tagged enquiry"),123);
 for(const bad of [null,{}, {...body,ok:false},{...body,result:{...body.result,message_id:0}},{...body,result:{...body.result,chat:{id:43}}},{...body,result:{...body.result,text:"different"}}]) assert.equal(telegramReceipt(bad,"-42","tagged enquiry"),null);
});
