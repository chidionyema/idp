// Optimus measure for browser_plane.grant_path_failing (idp#9315): runs the gateway-grant and
// escrow-page acceptance (test/gateway-grant.test.ts) and prints 1 unless all of them hold.
// A run that cannot execute is 1.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const r = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "test/gateway-grant.test.ts"], { cwd: pkg, encoding: "utf8", timeout: 90_000 });
// Four tests in two suites: six "ok" lines when all hold. Anything else (red, missing, not run) is 1.
const out = r.stdout ?? "";
const green = (out.match(/^\s*ok \d+ - /gm) ?? []).length;
const red = (out.match(/^\s*not ok \d+ - /gm) ?? []).length;
console.log(`optimus.browser_plane.grant_path_failing=${r.error || red > 0 || green < 6 ? 1 : 0}`);
