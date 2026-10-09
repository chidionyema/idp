import { test } from '@playwright/test';

for (const [path, testid] of [
  ['/fleet', 'fleet-mic'],
  ['/face', 'face-mic'],
] as const) {
  test(`diag ${path}`, async ({ page }, info) => {
    const log: string[] = [];
    page.on('pageerror', e => log.push(`PAGEERROR ${e.name}: ${e.message}`));
    page.on('console', m => {
      if (m.type() === 'error' || m.type() === 'warning')
        log.push(`CONSOLE.${m.type()} ${m.text().slice(0, 300)}`);
    });
    page.on('requestfailed', r =>
      log.push(`REQFAIL ${r.url()} ${r.failure()?.errorText}`),
    );
    page.on('response', r => {
      if (r.status() >= 300)
        log.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`);
    });
    page.on('framenavigated', f => {
      if (f === page.mainFrame()) log.push(`NAV ${f.url()}`);
    });
    await page.goto(path, { waitUntil: 'load' });
    const body = async () =>
      page.evaluate(() =>
        (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 300),
      );
    log.push(`AFTER-LOAD body: ${await body()}`);
    const enter = page.getByRole('button', { name: /^Enter$/ });
    if (await enter.first().isVisible({ timeout: 20_000 }).catch(() => false)) {
      log.push('ENTER visible, clicking');
      await enter.first().click({ timeout: 15_000 }).catch(e => log.push(`ENTER click failed ${e}`));
    } else log.push('ENTER not visible');
    for (let i = 0; i < 12; i++) {
      await page.waitForTimeout(5_000);
      const n = await page.getByTestId(testid).count();
      log.push(`t+${(i + 1) * 5}s url=${page.url()} ${testid}=${n} body: ${await body()}`);
      if (n > 0) break;
    }
    await page.screenshot({ path: info.outputPath('final.png'), fullPage: true });
    console.log(`\n===== ${info.project.name} ${path} =====\n${log.join('\n')}\n=====`);
  });
}
