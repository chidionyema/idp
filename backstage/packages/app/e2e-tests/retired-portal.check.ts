/*
 * The phone suite's run while the deployed portal is RETIRED (idp#9231; playwright.mobile.config.ts
 * selects this file instead of mobile-*.test.ts). The ledger says catalog/estate-resources.json
 * backstage-portal has no origin; this proves it from a phone: /face and /fleet answer a Cloudflare
 * origin error (520-530), never the app and never a login page. The day the host answers again,
 * this fails, the ledger is corrected, and the real phone suite runs.
 */
import { test, expect } from '@playwright/test';
import { retiredPortal } from './deployed-portal';

for (const path of ['/fleet', '/face']) {
  test(`the retired portal has no origin behind ${path}`, async ({ request, baseURL }) => {
    expect(retiredPortal(baseURL), 'the ledger declares this host RETIRED').not.toBeNull();
    const res = await request.get(path, { maxRedirects: 0, failOnStatusCode: false });
    expect(
      res.status(),
      `${path} answered ${res.status()}: the portal is serving again, so catalog/estate-resources.json backstage-portal is no longer RETIRED`,
    ).toBeGreaterThanOrEqual(520);
    expect(res.status()).toBeLessThanOrEqual(530);
  });
}
