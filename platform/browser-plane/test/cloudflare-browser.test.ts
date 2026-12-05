// The Cloudflare Browser Rendering adapter maps the puppeteer API onto the plane's page contract
// (idp#9315). Driven by a puppeteer-shaped fake, so the mapping is proven without Chrome; the live
// binding is proven by the release probe (/healthz browserOk from a real page).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { cloudflareBrowser, type PuppeteerBrowser, type PuppeteerElement, type PuppeteerPage } from "../src/cloudflare-browser.ts";
import { createBrowserPlaneWorker, isPageProvider } from "../src/index.ts";
import { sha256Hex } from "../src/webauthn.ts";

type Node = { textContent: string; form?: { method: string | null } };

function fakeBrowser(dom: Record<string, Node>, opts: { status?: number | null; body?: string } = {}) {
  const log: string[] = [];
  const el = (sel: string, n: Node): PuppeteerElement => ({
    async evaluate<T>(fn: (e: Element) => T) {
      const e = { textContent: n.textContent, closest: (s: string) => (s === "form" && n.form ? { getAttribute: () => n.form!.method } : null) };
      return fn(e as unknown as Element);
    },
    async click() { log.push(`click ${sel}`); },
    async type(t: string) { log.push(`type ${sel} ${t}`); },
  });
  const page: PuppeteerPage = {
    async goto(url) { log.push(`goto ${url}`); return opts.status === null ? null : { status: () => opts.status ?? 200 }; },
    async content() { return "<html>" + Object.keys(dom).join(",") + "</html>"; },
    async $(sel) { return dom[sel] ? el(sel, dom[sel]) : null; },
    async evaluate<T>(fn: () => T) {
      const g = globalThis as { document?: unknown };
      const prev = g.document;
      g.document = { body: { innerText: opts.body ?? "page text" } };
      try { return fn(); } finally { g.document = prev; }
    },
    mouse: { async click(x, y) { log.push(`mouse ${x},${y}`); } },
  };
  const browser: PuppeteerBrowser = { async newPage() { return page; }, async close() { log.push("close"); } };
  return { log, launch: async (binding: unknown) => { log.push(`launch ${String(binding)}`); return browser; } };
}

describe("Cloudflare Browser Rendering adapter (idp#9315)", () => {
  it("maps navigation, hashing, structured DOM, fill, click, pixel and close", async () => {
    const f = fakeBrowser({ "#pay": { textContent: "Pay now", form: { method: "post" } }, "#name": { textContent: "" }, "#t": { textContent: "Total 42" } });
    const page = await cloudflareBrowser("BINDING", f.launch).openPage();
    assert.deepEqual(await page.goto("https://x.example/"), { status: 200 });
    assert.equal(await page.computeDomHash(), await sha256Hex("<html>#pay,#name,#t</html>"));
    assert.deepEqual(await page.queryStructuredDom("#pay"), { selector: "#pay", text: "Pay now", formMethod: "POST" });
    assert.deepEqual(await page.queryStructuredDom("#t"), { selector: "#t", text: "Total 42" });
    assert.equal(await page.queryStructuredDom("#missing"), null);
    assert.deepEqual(await page.actStructuredDom("#name", "fill", "Ada"), { ok: true, extractedText: "page text" });
    assert.deepEqual(await page.actStructuredDom("#t", "read"), { ok: true, extractedText: "Total 42" });
    assert.deepEqual(await page.actStructuredDom("#missing", "click"), { ok: false, extractedText: "" });
    assert.deepEqual(await page.clickPixelFallback(3, 4), { ok: true, extractedText: "page text" });
    await page.close();
    assert.deepEqual(f.log, ["launch BINDING", "goto https://x.example/", "type #name Ada", "mouse 3,4", "close"]);
  });

  it("treats a response-less navigation (about:blank) as loaded and keeps a real status", async () => {
    assert.deepEqual(await (await cloudflareBrowser("B", fakeBrowser({}, { status: null }).launch).openPage()).goto("about:blank"), { status: 200 });
    assert.deepEqual(await (await cloudflareBrowser("B", fakeBrowser({}, { status: 404 }).launch).openPage()).goto("https://x/"), { status: 404 });
  });

  it("an RPC-stub binding that answers every property is routed to the adapter, never asked for openPage", async () => {
    // The production Fetcher answers any property with a callable (release run 47538402535:
    // "The RPC receiver does not implement the method openPage"). This stub does the same.
    class Fetcher {}
    let asked = 0;
    const stub = new Proxy(new Fetcher(), {
      get(_t, p) {
        if (p === "then") return undefined;
        return () => {
          asked += 1;
          throw new Error(`The RPC receiver does not implement the method "${String(p)}".`);
        };
      },
    });
    assert.equal(isPageProvider(stub), false);
    assert.equal(isPageProvider({ async openPage() { return {} as never; } }), true);
    const worker = createBrowserPlaneWorker(() => 1);
    const env = {
      DB: { prepare: () => ({ bind: () => ({ first: async () => ({ cnt: 1 }), all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }) }) }) },
      BROWSER: stub,
      RECEIPT_SIGNING_PRIVATE_JWK: "{}",
      EXPECTED_RP_ID: "meridianlabs.cloud",
      EXPECTED_ORIGIN: "https://live.meridianlabs.cloud",
    };
    const r = await worker.fetch(new Request("https://browser-plane.meridianlabs.cloud/healthz"), env);
    const body = (await r.json()) as { checks: { browserError?: string } };
    assert.doesNotMatch(String(body.checks.browserError ?? ""), /RPC receiver/, "the stub itself was never asked to open a page");
    assert.equal(asked, 0);
  });

  it("the worker drives a binding with no openPage() through the adapter, not by calling openPage on it", async () => {
    const worker = createBrowserPlaneWorker(() => 1);
    const binding = { fetch() { throw new Error("raw binding must not be called directly"); } };
    const env = {
      DB: { prepare: () => ({ bind: () => ({ first: async () => ({ cnt: 1 }), all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }) }) }) },
      BROWSER: binding,
      RECEIPT_SIGNING_PRIVATE_JWK: "{}",
      EXPECTED_RP_ID: "meridianlabs.cloud",
      EXPECTED_ORIGIN: "https://live.meridianlabs.cloud",
    };
    // No @cloudflare/puppeteer in this checkout: the adapter's import fails, so readiness is false
    // (503), proving the raw binding was routed to the adapter rather than treated as a page provider.
    const r = await worker.fetch(new Request("https://browser-plane.meridianlabs.cloud/healthz"), env);
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as { checks: { browserOk: boolean } }).checks.browserOk, false);
  });
});
