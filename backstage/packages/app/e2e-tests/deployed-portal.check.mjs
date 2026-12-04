// The falsifier of deployed-portal.ts (idp#9231), run by tests/estate/test_estate_resources_contract.py:
// Playwright loads that file as CommonJS (it has __dirname); this gives the ESM loader the same.
//   node --experimental-strip-types deployed-portal.check.mjs [--optimus]
import fs from 'node:fs';
import path from 'node:path';
const here = path.dirname(new URL(import.meta.url).pathname);
const mod = path.join(here, 'deployed-portal.ts');
const root = path.resolve(here, '..', '..', '..', '..');
globalThis.__dirname = path.dirname(mod);
const { retiredPortal } = await import(mod);
const live = 'https://catalogue.meridianlabs.cloud';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('ok   ' + m); } else { fail++; console.log('FAIL ' + m); } };
const real = retiredPortal(live);
if (process.argv.includes('--optimus')) {
  // 1 while the suite would drive the retired origin, 0 once it skips with the ledger's reason.
  console.log(`optimus.portal.phone_runs_against_a_retired_origin ${real ? 0 : 1}`);
  process.exit(0);
}
ok(real && real.includes('RETIRED'), 'the retired host skips, naming the ledger');
ok(retiredPortal('https://portal.example.test') === null, 'another host runs');
ok(retiredPortal(undefined) === null, 'no base runs');
const ledger = JSON.parse(fs.readFileSync(path.join(root, 'catalog/estate-resources.json'), 'utf8'));
ledger.resources.find(r => r.id === 'backstage-portal').status = 'OPERATIONAL';
ok(retiredPortal(live, () => JSON.stringify(ledger)) === null, 're-homed (OPERATIONAL) runs again');
ok(retiredPortal(live, () => { throw new Error('gone'); }) === null, 'an unreadable ledger never skips');
ok(retiredPortal(live, () => '{"resources":[]}') === null, 'no backstage-portal entry runs');
console.log(`# pass ${pass}\n# fail ${fail}`);
process.exitCode = fail ? 1 : 0;
