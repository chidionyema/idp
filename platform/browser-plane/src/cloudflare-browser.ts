// The real Cloudflare Browser Rendering binding behind the plane's BrowserPageSession contract
// (idp#9315). env.BROWSER in production is the Browser Rendering binding, which has no openPage():
// it is driven through @cloudflare/puppeteer. Before this adapter every /v1/act on the deployed
// worker would have thrown "env.BROWSER.openPage is not a function".
import { sha256Hex } from "./webauthn.ts";
import type { BrowserPageSession } from "./index.ts";

/** The slice of @cloudflare/puppeteer this adapter uses, so tests can drive it without Chrome. */
export interface PuppeteerElement {
  evaluate<T>(fn: (el: Element) => T): Promise<T>;
  click(): Promise<void>;
  type(text: string): Promise<void>;
}
export interface PuppeteerPage {
  goto(url: string, opts: { waitUntil: "domcontentloaded"; timeout: number }): Promise<{ status(): number } | null>;
  content(): Promise<string>;
  $(selector: string): Promise<PuppeteerElement | null>;
  evaluate<T>(fn: () => T): Promise<T>;
  mouse: { click(x: number, y: number): Promise<void> };
}
export interface PuppeteerBrowser {
  newPage(): Promise<PuppeteerPage>;
  close(): Promise<void>;
}
export type Launch = (binding: unknown) => Promise<PuppeteerBrowser>;

const NAV_TIMEOUT_MS = 20_000;
const TEXT_CAP = 4_000;

async function launchCloudflare(binding: unknown): Promise<PuppeteerBrowser> {
  // @ts-ignore -- resolved by wrangler's bundler from the package's dependency at deploy time
  const mod = await import("@cloudflare/puppeteer");
  return (mod.default ?? mod).launch(binding) as Promise<PuppeteerBrowser>;
}

export function cloudflareBrowser(binding: unknown, launch: Launch = launchCloudflare): { openPage(): Promise<BrowserPageSession> } {
  return {
    async openPage(): Promise<BrowserPageSession> {
      const browser = await launch(binding);
      let page: PuppeteerPage;
      try {
        page = await browser.newPage();
      } catch (e) {
        await browser.close();
        throw e;
      }
      const pageText = () => page.evaluate(() => (document.body?.innerText ?? "").slice(0, 4_000));
      return {
        async goto(url: string) {
          const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
          // about:blank and same-document navigations have no response: the load itself succeeded.
          return { status: res ? res.status() : 200 };
        },
        async computeDomHash() {
          return sha256Hex(await page.content());
        },
        async queryStructuredDom(selector: string) {
          const el = await page.$(selector);
          if (!el) return null;
          const text = (await el.evaluate((n) => n.textContent ?? "")).slice(0, TEXT_CAP);
          const formMethod = await el.evaluate((n) => {
            const form = n.closest("form");
            return form ? (form.getAttribute("method") ?? "GET").toUpperCase() : "";
          });
          return formMethod ? { selector, text, formMethod } : { selector, text };
        },
        async actStructuredDom(selector: string, action: "click" | "fill" | "read", value?: string) {
          const el = await page.$(selector);
          if (!el) return { ok: false, extractedText: "" };
          if (action === "click") await el.click();
          else if (action === "fill") await el.type(value ?? "");
          const extractedText = action === "read"
            ? (await el.evaluate((n) => n.textContent ?? "")).slice(0, TEXT_CAP)
            : await pageText();
          return { ok: true, extractedText };
        },
        async clickPixelFallback(x: number, y: number) {
          await page.mouse.click(x, y);
          return { ok: true, extractedText: await pageText() };
        },
        async close() {
          await browser.close();
        },
      };
    },
  };
}
