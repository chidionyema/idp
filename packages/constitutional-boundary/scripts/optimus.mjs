// Optimus measure for constitutional_boundary.certification_failures (idp#7760).
// Runs the node certification matrix and the Rust admission kernel and prints how many are red.
// A suite that cannot run (tool missing, timeout) counts as red: nothing is skipped.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const crate = join(pkg, "..", "..", "crates", "constitutional-kernel");

const runs = [
  spawnSync(process.execPath, ["--test", "test/commercial_and_constitutional.test.mjs"], { cwd: pkg, encoding: "utf8", timeout: 90_000 }),
  spawnSync("cargo", ["test", "--quiet", "--offline", "--manifest-path", join(crate, "Cargo.toml")], { cwd: crate, encoding: "utf8", timeout: 95_000 }),
];
const failing = runs.filter((r) => r.error || r.status !== 0).length;
console.log(`optimus.constitutional_boundary.certification_failures=${failing}`);
