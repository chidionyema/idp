// The link the founder taps carries a manifest the worker accepts, unchanged (idp#9141).
import test from "node:test";
import assert from "node:assert/strict";
import { buildManifest, sealLink } from "../../../bin/idp-founder-seal-link.mjs";
import { validateBatchManifest } from "../../founder-passkey/batch-grant-do.mjs";
import { sealChallenge } from "../src/seal-founder.mjs";

const targets = [
  { pr: 9136, head: "6".repeat(40) },
  { pr: 9119, head: "9".repeat(40) },
];

test("the manifest is canonical: targets in PR order, a valid grant manifest, second-precision time", () => {
  const m = buildManifest({ change: "Approve two fixes", targets, baseSha: "a".repeat(40), now: new Date("2026-12-03T20:00:00.123Z") });
  assert.deepEqual(m.targets.map((t) => t.pr), [9119, 9136]);
  assert.equal(m.requestedAt, "2026-12-03T20:00:00Z");
  assert.match(m.contentSha256, /^[0-9a-f]{64}$/);
  validateBatchManifest(m);
});

test("the fragment round-trips to the same challenge the founder signs", async () => {
  const m = buildManifest({ change: "Approve two fixes", targets, baseSha: "a".repeat(40) });
  const url = sealLink(m, "c".repeat(40));
  assert.ok(url.startsWith("https://live.meridianlabs.cloud/seal#"));
  const back = JSON.parse(Buffer.from(url.split("#")[1], "base64url").toString());
  assert.equal(back.ttl_seconds, 600);
  assert.equal(await sealChallenge(back.manifest), await sealChallenge(m));
});
