// The Drive direct inbox (src/drive-direct-inbox.mjs, idp#9260 #8430) against a fake Drive and a fake gateway.
import test from "node:test";
import assert from "node:assert/strict";
import { drainDirectInbox, parseMakersuitePromptMedia, sha256Hex, DIRECT_INBOX_FOLDER_NAME, AISTUDIO_FOLDER_NAME, MAKERSUITE_PROMPT_MIME } from "../src/drive-direct-inbox.mjs";

const OWNER = "founder@example.com";
const mine = [{ emailAddress: OWNER }];

function fakeDrive({ inbox = [], studio = [], files = {}, noInbox = false }) {
  const written = {};
  return {
    written,
    findFolderByName: async (n) => (n === DIRECT_INBOX_FOLDER_NAME ? (noInbox ? null : "INBOX") : n === AISTUDIO_FOLDER_NAME ? "STUDIO" : null),
    listFolderItems: async (id) => (id === "INBOX" ? [...inbox, ...Object.keys(written).map((name) => ({ id: `r-${name}`, name, mimeType: "application/json", owners: mine }))] : studio),
    downloadText: async (id) => id.startsWith("r-") ? JSON.stringify(written[id.slice(2)]) : files[id],
    writeJsonFile: async (_f, name, data) => { written[name] = data; },
  };
}
function fakeNet({ allow = true, introspectStatus = 200, submitStatus = 202, custodyStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, auth: init.headers.authorization });
    if (url.includes("/grants/introspect")) return { status: introspectStatus, ok: introspectStatus === 200, json: async () => ({ active: true, principal: "grant:x", solomon: { allow } }) };
    if (url.endsWith("/v1/submissions")) return { status: submitStatus, ok: submitStatus < 300, json: async () => ({}) };
    return { status: custodyStatus, ok: custodyStatus < 300, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}
const packet = (o = {}) => JSON.stringify({ schema: "MERIDIAN-TASK-V1", task_id: "t1", repo: "chidionyema/idp", tool: "lightspeed.submit", grant: "mtg1_abc.def", payload: { target_branch: "main", actor_role: "coder" }, ...o });
const run = (drive, net, extra = {}) => drainDirectInbox({ drive, ownerEmail: OWNER, introspectUrl: "https://live/v1/mcp/grants/introspect", submissionsUrl: "https://ls/v1/submissions", custodyUrl: "https://ls/v1/custody/prompt", fetchImpl: net.fetchImpl, now: () => 0, ...extra });
const item = (name, owners = mine, extra = {}) => ({ id: name, name, mimeType: "application/json", owners, ...extra });

test("a founder-owned packet that Solomon allows is submitted once, receipted, and not re-run", async () => {
  const drive = fakeDrive({ inbox: [item("t1.meridian-task.json")], files: { "t1.meridian-task.json": packet() } });
  const net = fakeNet();
  const r = await run(drive, net);
  assert.equal(r.tasks[0].status, "SUBMITTED");
  assert.equal(drive.written["t1.receipt.json"].schema, "MERIDIAN-TASK-RECEIPT-V1");
  const intro = net.calls[0];
  assert.match(intro.url, /tool=lightspeed\.submit&target=chidionyema%2Fidp/);
  assert.equal(intro.auth, "Bearer mtg1_abc.def");
  assert.equal((await run(drive, net)).tasks.length, 0, "a settled packet is skipped");
  assert.equal(net.calls.filter((c) => c.url.endsWith("/v1/submissions")).length, 1);
});

test("the payload cannot overwrite the repository, task or digest Solomon judged", async () => {
  const drive = fakeDrive({ inbox: [item("t1.meridian-task.json")], files: { "t1.meridian-task.json": packet({ payload: { repo: "evil/x", task_id: "other", packet_sha256: "forged" } }) } });
  const net = fakeNet();
  await run(drive, net);
  const sent = net.calls.find((c) => c.url.endsWith("/v1/submissions")).body;
  assert.equal(sent.repo, "chidionyema/idp");
  assert.equal(sent.task_id, "t1");
  assert.notEqual(sent.packet_sha256, "forged");
});

test("every way in that should be shut is shut, and each refusal is a receipt", async () => {
  const cases = [
    ["stranger-owned", item("a.meridian-task.json", [{ emailAddress: "x@evil.com" }]), packet({ task_id: "a" }), {}, "ERR_UNTRUSTED_DRIVE_OWNER"],
    ["malformed", item("b.meridian-task.json"), "{not json", {}, "ERR_MALFORMED_TASK_JSON"],
    ["json null", item("c.meridian-task.json"), "null", {}, "ERR_MALFORMED_TASK_JSON"],
    ["id differs from file", item("d.meridian-task.json"), packet({ task_id: "zzz" }), {}, "ERR_INVALID_ENVELOPE_OR_GRANT"],
    ["foreign repo", item("e.meridian-task.json"), packet({ task_id: "e", repo: "evil/x" }), {}, "ERR_INVALID_ENVELOPE_OR_GRANT"],
    ["static token, not a grant", item("f.meridian-task.json"), packet({ task_id: "f", grant: "static-token" }), {}, "ERR_INVALID_ENVELOPE_OR_GRANT"],
    ["other tool", item("g.meridian-task.json"), packet({ task_id: "g", tool: "github.repo.write" }), {}, "ERR_INVALID_ENVELOPE_OR_GRANT"],
    ["solomon says no", item("h.meridian-task.json"), packet({ task_id: "h" }), { allow: false }, "ERR_SOLOMON_REFUSED_DRIVE_PACKET"],
    ["grant revoked", item("i.meridian-task.json"), packet({ task_id: "i" }), { introspectStatus: 401 }, "ERR_SOLOMON_REFUSED_DRIVE_PACKET"],
  ];
  for (const [label, it, body, netOpts, detail] of cases) {
    const drive = fakeDrive({ inbox: [it], files: { [it.id]: body } });
    const net = fakeNet(netOpts);
    const r = await run(drive, net);
    assert.equal(r.tasks[0]?.status, "DENIED", label);
    assert.equal(r.tasks[0].detail, detail, label);
    assert.equal(net.calls.some((c) => c.url.endsWith("/v1/submissions")), false, `${label}: nothing may be submitted`);
  }
});

test("a task id that is not a safe file stem is never used as a file name", async () => {
  const drive = fakeDrive({ inbox: [item("..%2Fx.meridian-task.json"), item("a b.meridian-task.json")], files: {} });
  assert.deepEqual((await run(drive, fakeNet())).tasks, []);
});

test("a missing inbox is INBOX_NOT_VISIBLE and nothing is created", async () => {
  const drive = fakeDrive({ noInbox: true });
  assert.equal((await run(drive, fakeNet())).verdict, "INBOX_NOT_VISIBLE");
  assert.deepEqual(drive.written, {});
});

test("AI Studio prompts go to verbatim custody once, as the custody door reads them", async () => {
  const raw = JSON.stringify({ systemInstruction: { parts: [{ text: "Be exact." }] }, chunkedPrompt: { chunks: [{ role: "user", text: "Build the thing properly" }, { role: "model", text: "ignored" }] } });
  const studio = [{ id: "p1", name: "Untitled prompt", mimeType: MAKERSUITE_PROMPT_MIME, owners: mine }, { id: "p2", name: "x.prompt", mimeType: MAKERSUITE_PROMPT_MIME, owners: [{ emailAddress: "x@evil.com" }] }];
  const drive = fakeDrive({ studio, files: { p1: raw, p2: raw } });
  const net = fakeNet();
  const r = await run(drive, net, { custodyGrant: "mtg1_cust.ody" });
  assert.equal(r.prompts.length, 1, "a stranger-owned prompt is not read");
  const c = net.calls.find((x) => x.url.endsWith("/custody/prompt"));
  assert.equal(c.body.prompt_verbatim, "Be exact.\n\nBuild the thing properly");
  assert.equal(c.body.surface, "aistudio-drive");
  assert.match(c.body.instruction_id, /^I-aistudio-[0-9a-f]{16}$/);
  assert.equal(c.auth, "Bearer mtg1_cust.ody");
  assert.equal((await run(drive, net, { custodyGrant: "mtg1_cust.ody" })).prompts.length, 0, "the same prompt is not sent twice");
  const noGrant = await run(fakeDrive({ studio, files: { p1: raw } }), fakeNet());
  assert.equal(noGrant.prompts.length, 0, "without a custody grant prompts wait");
});

test("prompt parsing: untitled builds get a title from their first line, bad JSON is kept verbatim", async () => {
  const x = await parseMakersuitePromptMedia("Untitled prompt", JSON.stringify({ chunkedPrompt: { chunks: [{ text: "Summarise the quarterly numbers" }] } }));
  assert.equal(x.inferred_title, "Summarise the quarterly numbers");
  assert.equal(x.prompt_sha256, await sha256Hex(JSON.stringify({ chunkedPrompt: { chunks: [{ text: "Summarise the quarterly numbers" }] } })));
  assert.equal((await parseMakersuitePromptMedia("n.prompt", "plain words")).extracted_text, "plain words");
});

test("changed packet cannot hide behind a previous receipt or execute under reused task id", async () => {
  const files = { "t1.meridian-task.json": packet() };
  const drive = fakeDrive({ inbox: [item("t1.meridian-task.json")], files });
  const net = fakeNet();
  await run(drive, net);
  const old = drive.written["t1.receipt.json"].packet_sha256;
  files["t1.meridian-task.json"] = packet({ payload: { target_branch: "different" } });
  const r = await run(drive, net);
  assert.equal(r.verdict, "RECOVERY_REQUIRED");
  assert.equal(r.tasks[0].detail, "ERR_RECEIPT_REVISION_CONFLICT");
  assert.equal(drive.written["t1.receipt.json"].packet_sha256, old);
  assert.notEqual(r.tasks[0].packet_sha256, old);
  assert.equal(net.calls.filter(c => c.url.endsWith("/v1/submissions")).length, 1);
});
test("duplicate Drive entries in one drain execute once", async () => {
  const drive = fakeDrive({ inbox: [item("t1.meridian-task.json"), item("t1.meridian-task.json")], files: { "t1.meridian-task.json": packet() } });
  const net = fakeNet();
  await run(drive, net);
  assert.equal(net.calls.filter(c => c.url.endsWith("/v1/submissions")).length, 1);
});
test("a malformed prior receipt does not establish settlement or permit duplicate dispatch", async () => {
  const drive = fakeDrive({ inbox: [item("t1.meridian-task.json"), item("t1.receipt.json")], files: { "t1.meridian-task.json": packet(), "t1.receipt.json": "{}" } });
  const net = fakeNet();
  const r = await run(drive, net);
  assert.equal(r.verdict, "RECOVERY_REQUIRED");
  assert.equal(r.tasks[0].detail, "ERR_RECEIPT_REVISION_CONFLICT");
  assert.equal(net.calls.length, 0);
});
test("prior denied attempt is visible as unresolved, not silently settled", async () => {
  const drive = fakeDrive({ inbox: [item("t1.meridian-task.json")], files: { "t1.meridian-task.json": packet() } });
  await run(drive, fakeNet({ allow: false }));
  const net = fakeNet();
  const r = await run(drive, net);
  assert.equal(r.verdict, "RECOVERY_REQUIRED");
  assert.equal(r.tasks[0].detail, "ERR_PRIOR_ATTEMPT_REQUIRES_RECONCILIATION");
  assert.equal(net.calls.length, 0);
});


test("packet digest is the real SHA-256 of exact source bytes", async () => {
  const { createHash } = await import("node:crypto");
  const raw = packet({ payload: { text: "revision caf\u00e9" } });
  assert.equal(await sha256Hex(raw), createHash("sha256").update(raw, "utf8").digest("hex"));
});

test("an unrelated owner's receipt cannot establish settlement", async () => {
  const raw = packet();
  const drive = fakeDrive({ inbox: [item("t1.meridian-task.json"), item("t1.receipt.json", [{ emailAddress: "unrelated@example.com" }])], files: { "t1.meridian-task.json": raw, "t1.receipt.json": JSON.stringify({ schema: "MERIDIAN-TASK-RECEIPT-V1", task_id: "t1", packet_sha256: await sha256Hex(raw), status: "SUBMITTED" }) } });
  const net = fakeNet();
  const r = await run(drive, net);
  assert.equal(r.verdict, "RECOVERY_REQUIRED");
  assert.equal(r.tasks[0].packet_sha256, await sha256Hex(raw));
  assert.equal(net.calls.length, 0);
});
