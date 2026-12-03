#!/usr/bin/env node
// Remote-Lane Auto-Sync -- closes the stranded-branch conservation breach (idp#8881, #8415).
//
// Root cause (measured 2026-12-02/03):
//   Kimi pushed real executable features to `lane/*` branches and opened PRs (#8882, #8899,
//   #8983). Greenlane v1 closed those PRs unmerged upon "adoption", then retired under
//   LightSpeed (#9012). Because `bin/estate-stranded` only scans local laptop commits and
//   `gemini-outbox-ingest.yml` only pulls Gemini Drive, remote `lane/*` branches with commits
//   ahead of `main` and zero open PRs sat invisible and unmerged.
//
// Contract (fail-closed, idempotent, zero laptop dependency):
//   - Scans target `lane/*` branches (or a single pushed `lane/*` ref).
//   - Computes exact commits ahead of `main` and checks open PRs.
//   - For any `lane/*` branch with `ahead > 0` and NO open PR (and not excluded):
//     1) Opens a tracked sync PR onto `main` carrying commit SHA, file count, agent/claim
//        trailers, and reference to any prior closed Greenlane-adopted PR.
//     2) Emits a `control:stranded-lanes` event to `live.meridianlabs.cloud/append` (when
//        configured) so the Whole-Estate Control Theory engine observes every stranded lane.
//   - Never force-pushes, never auto-merges bypassing CI, never opens duplicate PRs.

import { execFileSync } from "node:child_process";

export const SCHEMA = "remote-lane-autosync.v1";

/** Parse `Claim:` and `Agent:` trailers from a commit message. */
export function parseTrailers(message) {
  const text = String(message || "");
  const claimMatch = text.match(/^Claim:\s*(\S+#\d+)\s*$/m);
  const agentMatch = text.match(/^Agent:\s*(\S+)\s*$/m);
  return {
    claim: claimMatch ? claimMatch[1] : null,
    agent: agentMatch ? agentMatch[1] : null,
  };
}

/**
 * Pure planner: given remote `lane/*` branch summaries and open PR head branch names,
 * classify every branch deterministically into `ALREADY_OPEN`, `UP_TO_DATE`, or `NEEDS_SYNC_PR`.
 */
export function planAutoSync(
  branches,
  openPrHeadRefs,
  { maxPrsPerRun = 10, openClaims = [] } = {},
) {
  if (!Array.isArray(branches) || !Array.isArray(openPrHeadRefs)) {
    throw new Error("BLIND: branches and openPrHeadRefs must be arrays");
  }
  const openSet = new Set(openPrHeadRefs.map((s) => String(s)));
  const openClaimSet = new Set(openClaims.map((s) => String(s)));
  const alreadyOpen = [];
  const upToDate = [];
  const needsSyncPr = [];

  for (const b of branches) {
    const name = String(b?.name || "");
    if (!name.startsWith("lane/")) continue;
    const ahead = Number(b?.ahead_by ?? 0);
    if (!Number.isFinite(ahead) || ahead <= 0) {
      upToDate.push({ name, sha: b?.sha || null, ahead_by: 0 });
      continue;
    }
    if (openSet.has(name) || (b?.claim && openClaimSet.has(String(b.claim)))) {
      alreadyOpen.push({ name, sha: b?.sha || null, ahead_by: ahead });
      continue;
    }
    needsSyncPr.push({
      name,
      sha: String(b?.sha || ""),
      ahead_by: ahead,
      subject: String(b?.subject || name),
      claim: b?.claim || null,
      agent: b?.agent || null,
      files_changed: Number(b?.files_changed ?? 0),
    });
  }

  needsSyncPr.sort((a, b) => a.name.localeCompare(b.name));
  const selected = needsSyncPr.slice(0, Math.max(0, maxPrsPerRun));
  return {
    schema: SCHEMA,
    total_scanned: branches.filter((b) => String(b?.name || "").startsWith("lane/")).length,
    already_open: alreadyOpen,
    up_to_date: upToDate,
    needs_sync_pr: needsSyncPr,
    selected_for_pr: selected,
    deferred_count: Math.max(0, needsSyncPr.length - selected.length),
  };
}

/** Build deterministic sync PR title and body preserving obligation conservation provenance. */
export function buildSyncPrSpec(entry) {
  const titlePrefix = entry.agent ? `[autosync:${entry.agent}]` : "[autosync]";
  const cleanSubj = String(entry.subject || entry.name).replace(/\s+/g, " ").trim().slice(0, 110);
  const title = `${titlePrefix} ${cleanSubj}`;
  const lines = [
    `Automated remote-lane sync for \`${entry.name}\` (\`${entry.sha.slice(0, 12)}\`, ${entry.ahead_by} commit(s) ahead of \`main\`, ${entry.files_changed} file(s) changed).`,
    "",
    "Opened automatically by `.github/workflows/remote-lane-autosync.yml` under the Obligation Conservation Law (`U_{t+1} = U_t + N_t - S_t - C_t`, `#8415`, `#8881`) so agent work pushed to `lane/*` never strands unmerged without an active PR.",
    "",
    `- Branch: \`${entry.name}\``,
    `- Head SHA: \`${entry.sha}\``,
    `- Detected Agent: \`${entry.agent || "UNKNOWN"}\``,
    `- Detected Claim: \`${entry.claim || "UNKNOWN"}\``,
    "",
    ...(entry.claim ? [`Claim: ${entry.claim}`] : []),
    ...(entry.agent ? [`Agent: ${entry.agent}`] : []),
  ];
  return { title, body: lines.join("\n") };
}

/** Build a live-state control telemetry event for `live.meridianlabs.cloud/append`. */
export function buildStrandedEvent(plan, nowMs = Date.now()) {
  return {
    source: "remote-lane-autosync",
    kind: "control",
    subject: "stranded-lanes",
    ts: nowMs,
    status: "DIRECT",
    interval_s: 900,
    value: {
      total_scanned: plan.total_scanned,
      already_open: plan.already_open.length,
      needs_sync_pr: plan.needs_sync_pr.length,
      selected_for_pr: plan.selected_for_pr.map((e) => e.name),
      deferred_count: plan.deferred_count,
    },
    evidence: "github-actions:remote-lane-autosync",
  };
}

function ghJson(args) {
  const out = execFileSync("gh", args, { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  return JSON.parse(out);
}

async function runCli(argv) {
  const repo = argv.includes("--repo")
    ? argv[argv.indexOf("--repo") + 1]
    : process.env.GITHUB_REPOSITORY || "chidionyema/idp";
  const onlyBranch = argv.includes("--branch") ? argv[argv.indexOf("--branch") + 1] : "";
  const prefix = argv.includes("--prefix") ? argv[argv.indexOf("--prefix") + 1] : "lane/";
  const maxPrs = argv.includes("--max-prs") ? Number(argv[argv.indexOf("--max-prs") + 1]) : 5;
  const dryRun = argv.includes("--dry-run") || process.env.AUTOSYNC_DRY_RUN === "1";

  const refs = onlyBranch
    ? [ghJson(["api", `repos/${repo}/git/ref/heads/${onlyBranch}`])]
    : ghJson(["api", `repos/${repo}/git/matching-refs/heads/${prefix}`]);

  const openPrs = ghJson([
    "pr",
    "list",
    "-R",
    repo,
    "--state",
    "open",
    "--limit",
    "200",
    "--json",
    "headRefName,body",
  ]);
  const openHeadRefs = openPrs.map((p) => p.headRefName);
  const openClaims = openPrs
    .map((p) => parseTrailers(p.body).claim)
    .filter(Boolean);

  const branches = [];
  for (const r of refs) {
    const name = String(r.ref || "").replace(/^refs\/heads\//, "");
    if (!name.startsWith("lane/")) continue;
    if (openHeadRefs.includes(name)) {
      branches.push({ name, sha: r.object?.sha || "", ahead_by: 1 });
      continue;
    }
    let cmp;
    try {
      cmp = ghJson(["api", `repos/${repo}/compare/main...${encodeURIComponent(name)}`]);
    } catch {
      continue;
    }
    const lastCommit = Array.isArray(cmp.commits) && cmp.commits.length > 0
      ? cmp.commits[cmp.commits.length - 1]
      : null;
    const msg = lastCommit?.commit?.message || "";
    const trailers = parseTrailers(msg);
    branches.push({
      name,
      sha: r.object?.sha || "",
      ahead_by: Number(cmp.ahead_by || 0),
      files_changed: Array.isArray(cmp.files) ? cmp.files.length : 0,
      subject: msg.split("\n", 1)[0] || name,
      claim: trailers.claim,
      agent: trailers.agent,
    });
  }

  const plan = planAutoSync(branches, openHeadRefs, { maxPrsPerRun: maxPrs, openClaims });
  const created = [];
  if (!dryRun) {
    for (const entry of plan.selected_for_pr) {
      const spec = buildSyncPrSpec(entry);
      const url = execFileSync(
        "gh",
        [
          "pr",
          "create",
          "-R",
          repo,
          "--base",
          "main",
          "--head",
          entry.name,
          "--title",
          spec.title,
          "--body",
          spec.body,
        ],
        { encoding: "utf8" },
      ).trim();
      created.push({ branch: entry.name, url });
    }
    const liveUrl = process.env.ESTATE_LIVE_STATE_URL || "";
    const ingestToken = process.env.LIVE_STATE_INGEST_TOKEN || "";
    if (liveUrl && ingestToken) {
      const event = buildStrandedEvent(plan);
      await fetch(`${liveUrl.replace(/\/$/, "")}/append`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ingestToken}`,
        },
        body: JSON.stringify(event),
      });
    }
  }

  console.log(JSON.stringify({ dry_run: dryRun, plan, created }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`BLIND remote-lane-autosync: ${err.message}`);
    process.exit(2);
  });
}
