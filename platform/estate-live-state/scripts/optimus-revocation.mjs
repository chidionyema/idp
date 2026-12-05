// Optimus measure for tool_gateway.grant_revocation_failing (idp#8302): runs the gateway's
// revocation falsifier (AC-G14) and prints how many of its tests are red. A run that cannot
// execute, or that matches no test, counts as red: nothing is skipped.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const r = spawnSync(process.execPath, ["--test", "--test-name-pattern=AC-G14", "test/tool-gateway.test.mjs"], { cwd: pkg, encoding: "utf8", timeout: 90_000 });
// The named test itself must report: node counts a file whose pattern matched nothing as one pass.
const out = r.stdout ?? "";
const ran = /^ok \d+ - AC-G14 /m.test(out);
const red = /^not ok \d+ - AC-G14 /m.test(out);
const failing = r.error || red || !ran ? 1 : 0;
console.log(`optimus.tool_gateway.grant_revocation_failing=${failing}`);
