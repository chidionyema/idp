// /aistudio is a function of live state (idp#9260). The console it replaces wrote "ES256 enforced",
// "4/4 bundles recovered", "Optimus 3/3" and "production live" from button clicks with no source.
// These tests drive the page's own script against reports and hold three properties: every value
// comes from /api/heartbeats, nothing unobserved reads as healthy, and no verdict is hard-coded.
import test from "node:test";
import assert from "node:assert/strict";
import { AISTUDIO_PAGE, UNSOURCED, AISTUDIO_SYNC } from "../src/aistudio-page.mjs";
import { SYNC_ENTITY_IDS } from "../src/sync-entities.mjs";
import worker from "../src/index.mjs";

const SCRIPT = AISTUDIO_PAGE.split("<script>")[1].split("</script>")[0];

// A minimal DOM: enough for el/textContent/replaceChildren, and a text dump to assert on.
function dom() {
  const node = (tag) => ({
    tag, className: "", children: [], _text: "",
    set textContent(v) { this._text = String(v); }, get textContent() { return this._text; },
    appendChild(c) { this.children.push(c); return c; },
    replaceChildren(...c) { this.children = c; },
  });
  const ids = Object.fromEntries(["banner", "tiles", "custody", "unsourced", "itemtiles", "items"].map((i) => [i, node("div")]));
  const text = (n) => [n._text, ...n.children.map(text)].filter(Boolean).join(" | ");
  return { ids, text, document: { getElementById: (i) => ids[i], createElement: node } };
}

async function run(report, { status = 200 } = {}) {
  const d = dom();
  const fetch = async (url) => {
    assert.equal(url, "/api/heartbeats", "the page reads only the live heartbeat report");
    return { ok: status === 200, status, json: async () => report };
  };
  const WebSocket = function () {};
  new Function("document", "fetch", "WebSocket", "location", SCRIPT)(d.document, fetch, WebSocket, { protocol: "https:", host: "x" });
  await new Promise((r) => setTimeout(r, 0));
  return d;
}

const sync = (id, illumination, extra = {}) => ({ entity_id: "sync:" + id, kind: "sync", illumination, age_ms: illumination === "BLIND" ? null : 60000, sync: { from: "a", to: "b" }, metrics: {}, ...extra });

test("the page script parses", () => {
  assert.doesNotThrow(() => new Function(SCRIPT));
});

test("every AI Studio sync the estate declares is shown, and nothing else", () => {
  const ai = SYNC_ENTITY_IDS.filter((i) => /aistudio/.test(i));
  assert.ok(ai.length >= 3, "the AI Studio custody syncs are declared");
  for (const id of ai) assert.ok(AISTUDIO_SYNC.test(id.startsWith("sync:") ? id : "sync:" + id), id + " would be invisible");
  assert.ok(!AISTUDIO_SYNC.test("sync:drive-backup"));
});

test("a blind or failing sync is never counted healthy", async () => {
  const d = await run({ entities: [sync("aistudio-app-custody", "BLIND"), sync("aistudio-drive-custody", "ANOMALY"), sync("other", "ILLUMINATED")] });
  const banner = d.ids.banner.textContent;
  assert.match(banner, /^0 of 2 AI Studio syncs observed healthy, 1 failing, 1 blind\./);
  assert.equal(d.ids.banner.className, "bad");
  assert.equal(d.ids.custody.children.length, 2, "only AI Studio syncs, and every one of them");
});

test("a healthy sync shows its real delivery, read from the report", async () => {
  const d = await run({ entities: [sync("aistudio-app-custody", "ILLUMINATED", { metrics: { last_delivery_at: "2026-12-04T18:00:00Z" } })] });
  assert.match(d.ids.banner.textContent, /^1 of 1 AI Studio syncs observed healthy/);
  assert.match(d.text(d.ids.tiles), /2026-12-04T18:00:00Z \| last delivery/);
});

test("no AI Studio sync at all is a defect, said plainly", async () => {
  const d = await run({ entities: [] });
  assert.match(d.ids.banner.textContent, /No AI Studio sync is registered. That is a defect/);
});

test("an unreadable report says so and invents nothing", async () => {
  const d = await run({}, { status: 401 });
  assert.match(d.ids.banner.textContent, /Sign in at \/ with Face ID/);
  assert.equal(d.ids.custody.children.length, 0);
});

test("every part with no source is BLIND and names the source that would light it", async () => {
  const d = await run({ entities: [] });
  assert.equal(d.ids.unsourced.children.length, UNSOURCED.length);
  for (const u of UNSOURCED) assert.ok(u.why && u.lights_when, u.part);
  assert.match(d.text(d.ids.unsourced), /BLIND/);
});

test("no verdict is hard-coded: the invented console's claims cannot reappear", () => {
  for (const s of ["RECOVERED", "VERIFIED", "CERTIFIED", "3/3", "LIVE_VERIFIED", "geaistudio-pe-v1", "msg 3327", "Merkle", "HTTP 401", "HTTP 403", "onclick"]) {
    assert.ok(!AISTUDIO_PAGE.includes(s), "the page must not carry " + JSON.stringify(s));
  }
  assert.ok(!/innerHTML/.test(SCRIPT), "values are written with textContent only");
});

test("GET /aistudio serves the page with hardened headers", async () => {
  const res = await worker.fetch(new Request("https://live.meridianlabs.cloud/aistudio"), { LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("{}") }) } }, { waitUntil() {} });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(await res.text(), /Google AI Studio/);
});

test("an item not on main turns the banner red and is listed before merged items", async () => {
  const d = await run({ entities: [
    { entity_id: "item:aistudio:bundle:x", verdict: "MERGED", metrics: { stage: "MERGED", name: "X.zip", item_kind: "bundle", merged_where: "intake/aistudio/x/X.zip" } },
    { entity_id: "item:aistudio:app:5d491435", verdict: "UNCAPTURED", metrics: { stage: "UNCAPTURED", name: "Founder Surface", item_kind: "app", next: "its source exists only inside AI Studio" } },
  ] });
  assert.equal(d.ids.banner.className, "bad");
  assert.match(d.ids.banner.textContent, /^1 item\(s\) of AI Studio work are not on main\./);
  const order = d.ids.items.children.map((c) => d.text(c));
  assert.match(order[0], /Founder Surface/);
  assert.match(order[1], /X\.zip/);
});
