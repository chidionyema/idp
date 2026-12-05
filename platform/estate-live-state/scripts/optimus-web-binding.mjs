// Optimus measure for tool_gateway.web_binding_failing (idp#8302): runs the web-agent binding
// acceptance (test/mcp-oauth.test.mjs, AC-W1..AC-W5) and prints how many of the five are red or
// missing. A run that cannot execute counts all five as red: nothing is skipped.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const r = spawnSync(process.execPath, ["--test", "test/mcp-oauth.test.mjs"], { cwd: pkg, encoding: "utf8", timeout: 90_000 });
const out = r.stdout ?? "";
const green = new Set([...out.matchAll(/^ok \d+ - (AC-W\d)\b/gm)].map((m) => m[1]));
const failing = r.error ? 5 : ["AC-W1", "AC-W2", "AC-W3", "AC-W4", "AC-W5"].filter((id) => !green.has(id)).length;
console.log(`optimus.tool_gateway.web_binding_failing=${failing}`);
