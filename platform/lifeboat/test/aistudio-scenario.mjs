import { readFileSync } from "node:fs";
import { IngestError, ingest, prepare } from "../src/aistudio.js";
import { makeFetch } from "./aistudio-fakes.mjs";

function arg(name, fallback) {
  const at = process.argv.indexOf(name);
  return at === -1 ? fallback : process.argv[at + 1];
}

const mode = arg("--mode", "stream");
const payloadPath = arg("--payload");
if (!payloadPath) {
  process.stderr.write("--payload is required\n");
  process.exit(64);
}

const payload = JSON.parse(readFileSync(payloadPath, "utf8"));
// The same trusted configuration aistudio.test.mjs builds (idp#9130). Since #8436-#8444 the ingest
// refuses any source without a server-held public-release manifest and takes its GitHub token from
// the broker; this harness still passed the retired OMNIFLOW_GH_TOKEN and no manifest, so every
// scenario stopped at PUBLIC_SOURCE_RELEASE_HELD and tests/test_aistudio_zero_click_ingest.py had
// been red since 2026-11-22 with nothing running it on the landing path.
const prepared = await prepare(payload.files);
const env = {
  AI_STUDIO_GH_BROKER_URL: "https://broker.example/v1/github/installation-token",
  AI_STUDIO_GH_BROKER_AUTH: "test-broker-auth",
  AI_STUDIO_INGEST_SECRET: "test-secret",
  GENESIS_REALTIME_URL: "https://genesis-founder-surface.pages.dev/realtime",
  AI_STUDIO_PUBLIC_RELEASE_MANIFEST_JSON: JSON.stringify({
    schema: "MERIDIAN-PUBLIC-RELEASE-V1",
    repo: "chidionyema/idp",
    source_sha: "a".repeat(40),
    issue: 7760,
    agent: "chatgpt-web",
    instruction_id: "FIR-07",
    files: prepared.accepted.map((f) => ({ path: f.path, sha256: f.sha, bytes: f.bytes })),
  }),
};

let existing = [];
if (mode === "dedup") {
  existing = prepared.accepted.map((file) => ({ path: file.path, sha: file.git_blob_sha }));
}

const { fetchImpl, journal } = makeFetch(existing);

try {
  const receipt = await ingest(payload, env, fetchImpl);
  process.stdout.write(JSON.stringify({ receipt, journal }));
} catch (error) {
  process.stdout.write(
    JSON.stringify({
      ok: false,
      error: error instanceof IngestError ? error.code : "INTERNAL",
      detail: error instanceof IngestError ? error.detail : String(error?.message || error),
      journal,
    }),
  );
  process.exitCode = 2;
}
