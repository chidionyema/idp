// Optimus measure for browser_plane.certification_failures (idp#9315): runs the plane's
// certification and integration suites and prints how many tests are red. A suite that cannot
// run (node missing, timeout) counts every test as red: nothing is skipped.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const r = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "test/browser-plane.certification.test.ts"], { cwd: pkg, encoding: "utf8", timeout: 90_000 });
const fail = /^# fail (\d+)$/m.exec(r.stdout ?? "");
const pass = /^# pass (\d+)$/m.exec(r.stdout ?? "");
const failing = r.error || !fail || !pass || Number(pass[1]) === 0 ? 99 : Number(fail[1]);
console.log(`optimus.browser_plane.certification_failures=${failing}`);
