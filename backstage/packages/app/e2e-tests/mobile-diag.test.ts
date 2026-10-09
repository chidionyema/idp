import { test } from '@playwright/test';

for (const grant of [false, true]) {
  for (const [path, testid] of [
    ['/fleet', 'fleet-mic'],
    ['/face', 'face-mic'],
  ] as const) {
    test(`diag ${path} grant=${grant}`, async ({ page, context }, info) => {
      const log: string[] = [];
      if (grant)
        await context.grantPermissions(['microphone'], {
          origin: 'https://catalogue.mumchimp.com',
        });
      page.on('pageerror', e => log.push(`PAGEERROR ${e.name}: ${e.message}`));
      page.on('console', m => {
        if (m.type() === 'error' || (m.type() === 'warning' && !/GL Driver/.test(m.text())))
          log.push(`CONSOLE.${m.type()} ${m.text().slice(0, 300)}`);
      });
      page.on('requestfailed', r =>
        log.push(`REQFAIL ${r.url()} ${r.failure()?.errorText}`),
      );
      page.on('response', r => {
        if (r.status() >= 400)
          log.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`);
      });
      await page.addInitScript(() => {
        const w = window as any;
        w.__mic = { calls: [] as any[] };
        const md = navigator.mediaDevices;
        w.__mic.hasMD = !!md;
        w.__mic.secure = window.isSecureContext;
        if (md && md.getUserMedia) {
          const orig = md.getUserMedia.bind(md);
          md.getUserMedia = async (c: MediaStreamConstraints) => {
            const rec: any = { c: JSON.stringify(c) };
            w.__mic.calls.push(rec);
            try {
              const s = await orig(c);
              rec.ok = true;
              rec.tracks = s.getAudioTracks().map(t => `${t.label}:${t.readyState}`);
              return s;
            } catch (e: any) {
              rec.ok = false;
              rec.err = `${e?.name}: ${e?.message}`;
              throw e;
            }
          };
        }
      });
      await page.goto(path, { waitUntil: 'load' });
      const body = async () =>
        page.evaluate(() =>
          (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 400),
        );
      const enter = page.getByRole('button', { name: /^Enter$/ });
      const mic = page.getByTestId(testid);
      await enter.or(mic).first().waitFor({ state: 'visible', timeout: 60_000 }).catch(() => {});
      if (await enter.count()) {
        log.push('ENTER clicking');
        await enter.first().click({ timeout: 15_000 }).catch(e => log.push(`ENTER click failed ${e}`));
      }
      await mic.first().waitFor({ state: 'visible', timeout: 60_000 }).catch(() => {});
      log.push(`mic control count=${await mic.count()} body: ${await body()}`);
      if (await mic.count()) {
        await mic.first().click({ timeout: 15_000 }).catch(e => log.push(`MIC click failed ${e}`));
        for (let i = 0; i < 25; i++) {
          await page.waitForTimeout(1_000);
          const m = await page.evaluate(() => (window as any).__mic);
          if (i === 24 || m.calls.some((c: any) => c.ok !== undefined)) {
            log.push(`t+${i + 1}s __mic=${JSON.stringify(m)}`);
            break;
          }
        }
        await page.waitForTimeout(3_000);
        const title = await mic.first().getAttribute('title').catch(() => null);
        log.push(`mic title=${title}`);
        log.push(`AFTER-TAP body: ${await body()}`);
      }
      await page.screenshot({ path: info.outputPath('final.png'), fullPage: true });
      console.log(`\n===== ${info.project.name} ${path} grant=${grant} =====\n${log.join('\n')}\n=====`);
    });
  }
}
