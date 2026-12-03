// RED + GREEN falsifiers for scripts/remote-lane-autosync.mjs (Kimi #8881, #8415).
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildStrandedEvent,
  buildSyncPrSpec,
  parseTrailers,
  planAutoSync,
} from "../scripts/remote-lane-autosync.mjs";

test("parseTrailers extracts Claim and Agent trailers cleanly", () => {
  const msg = "feat(pulse): v4 topology\n\nClaim: chidionyema/idp#8898\nAgent: kimi\n";
  assert.deepEqual(parseTrailers(msg), { claim: "chidionyema/idp#8898", agent: "kimi" });
  assert.deepEqual(parseTrailers("no trailers"), { claim: null, agent: null });
});

test("planAutoSync flags stranded Kimi branches with no open PR, skips open and up-to-date branches", () => {
  const branches = [
    {
      name: "lane/kimi-estate-pulse-20261130",
      sha: "649c1ebdc6d30f1e4dcf2ed6dc7de383b308caa8",
      ahead_by: 12,
      files_changed: 3,
      subject: "tests: v4 topology + journey falsifiers (62 total)",
      claim: "chidionyema/idp#8898",
      agent: "kimi",
    },
    {
      name: "lane/kimi-handover-recovery-8881-v2",
      sha: "906b69c32280",
      ahead_by: 1,
      files_changed: 5,
      subject: "docs(fleet): recover Kimi 5-doc handover",
      claim: "chidionyema/idp#8881",
      agent: "antigravity-gemini",
    },
    {
      name: "lane/already-merged-zero-ahead",
      sha: "111111111111",
      ahead_by: 0,
      files_changed: 0,
      subject: "done",
    },
    {
      name: "feat/not-a-lane-branch",
      sha: "222222222222",
      ahead_by: 4,
      files_changed: 2,
      subject: "ignored non-lane",
    },
  ];
  const openPrHeadRefs = ["lane/kimi-handover-recovery-8881-v2"];

  const plan = planAutoSync(branches, openPrHeadRefs, { maxPrsPerRun: 5 });
  assert.equal(plan.total_scanned, 3);
  assert.equal(plan.already_open.length, 1);
  assert.equal(plan.up_to_date.length, 1);
  assert.equal(plan.needs_sync_pr.length, 1);
  assert.equal(plan.selected_for_pr[0].name, "lane/kimi-estate-pulse-20261130");
  assert.equal(plan.deferred_count, 0);

  const prSpec = buildSyncPrSpec(plan.selected_for_pr[0]);
  assert.ok(prSpec.title.startsWith("[autosync:kimi]"));
  assert.ok(prSpec.body.includes("Claim: chidionyema/idp#8898"));
  assert.ok(prSpec.body.includes("Agent: kimi"));

  const ev = buildStrandedEvent(plan, 1700000000000);
  assert.equal(ev.kind, "control");
  assert.equal(ev.subject, "stranded-lanes");
  assert.equal(ev.status, "DIRECT");
  assert.deepEqual(ev.value.selected_for_pr, ["lane/kimi-estate-pulse-20261130"]);
});

test("planAutoSync enforces maxPrsPerRun cap and fails closed on non-array input", () => {
  assert.throws(() => planAutoSync(null, []), /BLIND/);
  const many = [1, 2, 3].map((i) => ({
    name: `lane/kimi-feature-${i}`,
    sha: `${i}`.repeat(40),
    ahead_by: 2,
    files_changed: 1,
    subject: `feature ${i}`,
  }));
  const capped = planAutoSync(many, [], { maxPrsPerRun: 2 });
  assert.equal(capped.selected_for_pr.length, 2);
  assert.equal(capped.deferred_count, 1);

  // Claim deduplication: superseded branch whose Claim already has an open PR is skipped.
  const dedup = planAutoSync(
    [{ name: "lane/kimi-old", sha: "a".repeat(40), ahead_by: 3, claim: "chidionyema/idp#8881" }],
    ["lane/kimi-handover-recovery-8881-v2"],
    { openClaims: ["chidionyema/idp#8881"] },
  );
  assert.equal(dedup.needs_sync_pr.length, 0);
  assert.equal(dedup.already_open.length, 1);
});
