// Every estate sync, as a canonical heartbeat entity (idp#8165, founder 2026-12-04: "I need to see
// all the sync in the estate on the founder surface, also Bitwarden sync, anything that syncs data
// in the estate needs to be visible").
//
// One layer, not a second tracker: a sync is a heartbeat entity of kind "sync", so the existing
// fold (alive / stale / anomaly / dormant), illumination and the Heartbeats lens apply to it, and an
// entity nobody has observed renders BLIND, never green. What a sync adds is the `sync` descriptor:
// what moves, from where to where, by what, and where it runs.
//
// `home_status` is the infrastructure-strategy verdict on where the sync runs (AGENTS.md: no device
// is a home; a host is a home only while its probe answers 200):
//   github-actions  runs with every laptop off
//   edge            Cloudflare edge
//   laptop-client   a launchd job or script on a device: a client, never where the function lives
//   cluster-unverified  a Kubernetes object whose cluster is not verified operational (OKE retired)
//
// `probe` says how the sweep observes it. `none` is a statement, not a gap to hide: the sync stays
// BLIND until its producer beats, and `reason` says why nothing observes it yet.
// `sources` lists the repo paths that implement or check it; test/sync-visibility.test.mjs refuses
// any sync-shaped mechanism in the repo that no entity (or explicit exclusion) accounts for.

const OWNER = "@chidionyema";
const REPO = "https://github.com/chidionyema/idp/blob/main/";

function sync({ id, interval_s, from, to, data, mechanism, trigger, home_status, probe, sources, source_url }) {
  return {
    entity_id: `sync:${id}`,
    kind: "sync",
    owner: OWNER,
    interval_s,
    authority_granted: "U1",
    capability_id: `cap:sync/${id}`,
    source_url: source_url ?? REPO + sources[0],
    sync: { from, to, data, mechanism, trigger, home_status, probe, sources },
  };
}

const edge = (label, path, require, delivery) => ({ kind: "edge_health", label, path, require, delivery });
const workflow = (repo, file, max_age_s, unconfigured_job) => ({ kind: "github_workflow", repo, workflow: file, max_age_s, ...(unconfigured_job ? { unconfigured_job } : {}) });
const none = (reason) => ({ kind: "none", reason });

export const SYNC_ENTITIES = Object.freeze(
  [
    sync({
      id: "bitwarden-secrets",
      interval_s: 600,
      from: "Bitwarden Secrets Manager (the human vault)",
      to: "the Mac's encrypted secret mirror (~/.estate/secrets/bws, SOPS + age)",
      data: "secret values, by name; never displayed",
      mechanism: "bin/estate-bws-sync, a launchd daemon polling every 10 s",
      trigger: "interval 10 s on the device",
      home_status: "laptop-client",
      probe: none("the daemon runs on a device and emits no beat; a device is a client, so nothing observes it until it reports"),
      sources: ["bin/estate-bws-sync", "bin/estate-bws-adopt", "bin/estate-bws-check", "bin/idp-human-vault-probe"],
    }),
    sync({
      id: "human-vault-bridge",
      interval_s: 3600,
      from: "Bitwarden Secrets Manager",
      to: "cluster Secrets (ExternalSecret, and PushSecret back)",
      data: "secret values, by name; never displayed",
      mechanism: "platform/human-vault-bridge Flux HelmRelease rendered from platform/vendors/consoles.yaml",
      trigger: "Flux revision plus the external-secrets refresh interval",
      home_status: "cluster-unverified",
      probe: none("the cluster that runs the bridge is not verified operational (OKE retired, ARM k3s not yet probed)"),
      sources: ["platform/human-vault-bridge/helmrelease.yaml"],
    }),
    sync({
      id: "aistudio-custody",
      interval_s: 86400,
      from: "Google AI Studio apps",
      to: "private GitHub source custody (chidionyema/gemini-sync)",
      data: "app source bundles",
      mechanism: "recover-aistudio-bundle.yml, a push-triggered bundle recovery",
      trigger: "push (event driven; judged on its last result, not its age)",
      home_status: "github-actions",
      probe: workflow("chidionyema/gemini-sync", "recover-aistudio-bundle.yml", null),
      sources: [],
      source_url: "https://github.com/chidionyema/gemini-sync/blob/main/.github/workflows/recover-aistudio-bundle.yml",
    }),
    sync({
      id: "aistudio-edge-intake",
      interval_s: 3600,
      from: "Google AI Studio (browser stream tee, Drive push)",
      to: "the trusted submit lane, through the Cloudflare edge intake",
      data: "AI Studio turns and Drive revisions",
      mechanism: "estate-lifeboat /api/ingest/stream and /api/ingest/drive-webhook (ADR 2026-11-16)",
      trigger: "event driven; green needs the door armed AND a delivery committed within 7 days, so an open door with no bytes is red",
      home_status: "edge",
      probe: edge("lifeboat-llm", "/health", { status: "afloat", ingest: true }, {
        repo: "chidionyema/idp",
        refs: ["submit/aistudio-auto-intake", "lane/aistudio-auto-intake"],
        max_age_s: 604_800,
      }),
      sources: ["platform/lifeboat/src/aistudio.js"],
      source_url: REPO + "platform/lifeboat/src/aistudio.js",
    }),
    sync({
      id: "aistudio-app-custody",
      interval_s: 3600,
      from: "Google AI Studio apps (private ais-* GitHub repos written by AI Studio)",
      to: "private custody (refs aistudio/<id> of the custody repo), never the public repo",
      data: "app source, one mirrored head per app",
      mechanism: "aistudio-apps-sync workflow: the estate App mirrors each app head, then grades custody",
      trigger: "every 15 minutes, no human step; an app is ingested when its custody ref equals its head",
      home_status: "github-actions",
      probe: { kind: "none", self_beating: true, reason: "the aistudio-apps-sync workflow posts this beat itself (scripts/aistudio-apps.mjs); BLIND until it has run" },
      sources: ["platform/estate-live-state/scripts/aistudio-apps.mjs", ".github/workflows/aistudio-apps-sync.yml"],
      source_url: REPO + "platform/estate-live-state/scripts/aistudio-apps.mjs",
    }),
    sync({
      id: "aistudio-drive-custody",
      interval_s: 3600,
      from: "the founder's Google AI Studio folder in Google Drive (where AI Studio keeps every app)",
      to: "private custody (branch aistudio/drive of the custody repo), never the public repo",
      data: "every AI Studio app and prompt file, plus a manifest with Drive ids and modified times",
      mechanism: "aistudio-drive-sync workflow: keyless workload identity reads Drive, commits on change",
      trigger: "every 15 minutes, no human step and no export button",
      home_status: "github-actions",
      probe: { kind: "none", self_beating: true, reason: "the aistudio-drive-sync workflow posts this beat itself (scripts/aistudio-drive.mjs); BLIND until it has run" },
      sources: ["platform/estate-live-state/scripts/aistudio-drive.mjs", ".github/workflows/aistudio-drive-sync.yml"],
      source_url: REPO + "platform/estate-live-state/scripts/aistudio-drive.mjs",
    }),
    sync({
      id: "aistudio-drive-operate",
      interval_s: 900,
      from: "private custody (drive-custody/ in the custody repo: what the Drive sync landed)",
      to: "one measured verdict per artifact (candidate, needs a decision, failing, unproven, unpackable, reference)",
      data: "a status and its evidence for every landed bundle and document; nothing is applied to the repo",
      mechanism: "drive-custody-operate workflow: fetch custody, judge it with no secret in the job, beat the verdict",
      trigger: "every 15 minutes, no human step",
      home_status: "github-actions",
      probe: { kind: "none", self_beating: true, reason: "the drive-custody-operate workflow posts this beat itself (scripts/drive-custody.mjs); BLIND until it has run" },
      sources: ["platform/estate-live-state/scripts/drive-custody.mjs", ".github/workflows/drive-custody-operate.yml", "bin/drive-custody-operate", "platform/estate-live-state/apps-script/drive-custody-sync.gs"],
      source_url: REPO + "platform/estate-live-state/scripts/drive-custody.mjs",
    }),
    sync({
      id: "aistudio-argon-intake",
      interval_s: 1800,
      from: "private custody (every AI Studio app's latest captured version)",
      to: "argon (private): src/aistudio/<app id>/",
      data: "each AI Studio app whose captured head moved, verified byte for byte before it merges",
      mechanism: "GitHub Actions: bin/aistudio-argon-intake.mjs writes, verifies, opens and merges one argon pull request",
      trigger: "every 30 minutes and after each app sync; no agent, no human step",
      home_status: "github-actions",
      probe: { kind: "none", self_beating: true, reason: "the aistudio-argon-intake workflow beats this verdict itself after every run; BLIND until it has run" },
      sources: ["bin/aistudio-argon-intake.mjs", ".github/workflows/aistudio-argon-intake.yml"],
      source_url: REPO + "bin/aistudio-argon-intake.mjs",
    }),
    sync({
      id: "aistudio-drive-sync",
      interval_s: 900,
      from: "your Google Drive (every file you own, except junk folders)",
      to: "private custody (drive-custody/ in the custody repo)",
      data: "every owned file since 19 Nov 2026, oldest first, with a ledger of how far behind now the cursor still is",
      mechanism: "Apps Script in your Google account, a 5-minute trigger, Drive REST scan, one git commit per run; graded from its own ledger (_sync-state.json) by the drive-custody-operate workflow",
      trigger: "every 5 minutes inside Google; graded every 15 minutes, no human step",
      home_status: "github-actions",
      probe: { kind: "none", self_beating: true, reason: "the drive-custody-operate workflow posts this verdict from the ledger the sync commits (scripts/drive-custody.mjs gradeSync); BLIND until it has run" },
      sources: ["platform/estate-live-state/scripts/drive-custody.mjs", "platform/estate-live-state/apps-script/drive-custody-sync.gs", ".github/workflows/drive-custody-operate.yml"],
      source_url: REPO + "platform/estate-live-state/apps-script/drive-custody-sync.gs",
    }),
    sync({
      id: "geaistudio-3day-verify",
      interval_s: 86400,
      from: "AI Studio fleet source (chidionyema/geaistudio)",
      to: "the sealed git bundle and its verified digest",
      data: "source bundle, canonical manifest",
      mechanism: "fleet-3day-sync-verify.yml: clean install, suites, build, bundle verify",
      trigger: "push (event driven; judged on its last result, not its age)",
      home_status: "github-actions",
      probe: workflow("chidionyema/geaistudio", "fleet-3day-sync-verify.yml", null),
      sources: [],
      source_url: "https://github.com/chidionyema/geaistudio/blob/main/.github/workflows/fleet-3day-sync-verify.yml",
    }),
    sync({
      id: "geaistudio-phoenix-recovery",
      interval_s: 86400,
      from: "AI Studio fleet source (chidionyema/geaistudio)",
      to: "a clean-room rebuild that must boot",
      data: "source, rebuilt from nothing",
      mechanism: "phoenix-daily-boot.yml, a daily cold-boot drill",
      trigger: "schedule daily 06:00 UTC",
      home_status: "github-actions",
      probe: workflow("chidionyema/geaistudio", "phoenix-daily-boot.yml", 129_600),
      sources: [],
      source_url: "https://github.com/chidionyema/geaistudio/blob/main/.github/workflows/phoenix-daily-boot.yml",
    }),
    sync({
      id: "gemini-outbox-ingest",
      interval_s: 900,
      from: "Gemini web outbox packets",
      to: "idp (governed ingest)",
      data: "work packets",
      mechanism: "gemini-outbox-ingest.yml",
      trigger: "dispatch plus a 5-minute safety-net schedule",
      home_status: "github-actions",
      probe: workflow("chidionyema/idp", "gemini-outbox-ingest.yml", 3_600, "unconfigured"),
      sources: [".github/workflows/gemini-outbox-ingest.yml"],
    }),
    sync({
      id: "argon-guardian-relay",
      interval_s: 600,
      from: "argon",
      to: "idp issues",
      data: "guardian relay messages",
      mechanism: "argon-guardian-relay.yml",
      trigger: "schedule every 10 minutes",
      home_status: "github-actions",
      probe: workflow("chidionyema/idp", "argon-guardian-relay.yml", 3_600),
      sources: [".github/workflows/argon-guardian-relay.yml", "bin/argon-guardian-relay"],
    }),
    sync({
      id: "estate-live-state-sweep",
      interval_s: 900,
      from: "catalog (Optimus metrics, capability registry, instruction custody)",
      to: "the live-state worker (live.meridianlabs.cloud)",
      data: "metric readings, registry records",
      mechanism: "estate-live-state-release.yml deploys main then runs scripts/sweep.mjs",
      trigger: "push to main plus every 15 minutes",
      home_status: "github-actions",
      probe: workflow("chidionyema/idp", "estate-live-state-release.yml", 3_600),
      sources: [".github/workflows/estate-live-state-release.yml", ".github/workflows/registry-snapshot.yml"],
    }),
    sync({
      id: "bytesync-web-deploy",
      interval_s: 21600,
      from: "ByteSync web source",
      to: "its deployed site",
      data: "built site",
      mechanism: "bytesync-web-deploy.yml",
      trigger: "dispatch plus schedule every 6 hours",
      home_status: "github-actions",
      probe: workflow("chidionyema/idp", "bytesync-web-deploy.yml", 43_200),
      sources: [".github/workflows/bytesync-web-deploy.yml"],
    }),
    sync({
      id: "estate-db-backup",
      interval_s: 86400,
      from: "the estate database",
      to: "object storage backup (estate-db/latest.json written last)",
      data: "database dump",
      mechanism: "platform/estate-db/backup CronJob writes; estate-db-backup.yml grades the copy's age",
      trigger: "schedule daily 03:23 UTC (the grading run)",
      home_status: "github-actions",
      probe: workflow("chidionyema/idp", "estate-db-backup.yml", 129_600),
      sources: [
        ".github/workflows/estate-db-backup.yml",
        ".github/workflows/estate-db-backup-preflight.yml",
        "bin/idp-estate-db-backup",
        "platform/estate-db/backup/cronjob.yaml",
      ],
    }),
    sync({
      id: "shop-db-backup",
      interval_s: 86400,
      from: "the shop (prospector store) database",
      to: "object storage backup (shop/latest.json written last)",
      data: "database dump",
      mechanism: "platform/prospector/store-db-backup.yaml CronJob; bin/idp-shop-backup grades it",
      trigger: "schedule daily 03:17",
      home_status: "cluster-unverified",
      probe: none("the CronJob's cluster is not verified operational, and its grader needs a cluster session"),
      sources: ["platform/prospector/store-db-backup.yaml", "bin/idp-shop-backup"],
    }),
    sync({
      id: "router-events-backup",
      interval_s: 900,
      from: "router event store",
      to: "object storage backup",
      data: "router events",
      mechanism: "platform/router-events/backup.yaml CronJob",
      trigger: "schedule every 15 minutes",
      home_status: "cluster-unverified",
      probe: none("the CronJob's cluster is not verified operational"),
      sources: ["platform/router-events/backup.yaml"],
    }),
    sync({
      id: "estate-volume-backup",
      interval_s: 86400,
      from: "every persistent volume the cluster holds",
      to: "out-of-band backups",
      data: "volume snapshots",
      mechanism: "bin/idp-estate-backup",
      trigger: "on demand, rerunnable and idempotent",
      home_status: "cluster-unverified",
      probe: none("it runs against a cluster that is not verified operational and nothing schedules it from a home yet"),
      sources: ["bin/idp-estate-backup"],
    }),
    sync({
      id: "laptop-runtime-main",
      interval_s: 600,
      from: "origin main",
      to: "the Mac's runtime tree (~/.estate/runtime/idp)",
      data: "the repository at main",
      mechanism: "bin/estate-runtime-sync, a launchd job converging every five minutes",
      trigger: "interval 5 minutes on the device",
      home_status: "laptop-client",
      probe: none("a device job that emits no beat; a device is a client, so nothing observes it until it reports"),
      sources: ["bin/estate-runtime-sync"],
    }),
    sync({
      id: "crew-files",
      interval_s: 300,
      from: "the Mac's crew directory",
      to: "git commits",
      data: "crew files",
      mechanism: "bin/crew-sync-agent, auto-committing every 60 s",
      trigger: "interval 60 s on the device",
      home_status: "laptop-client",
      probe: none("a device job that emits no beat; a device is a client, so nothing observes it until it reports"),
      sources: ["bin/crew-sync-agent"],
    }),
  ],
);

export const SYNC_ENTITY_IDS = Object.freeze(SYNC_ENTITIES.map((e) => e.entity_id));
export const HOME_STATUSES = Object.freeze(["github-actions", "edge", "laptop-client", "cluster-unverified"]);

// A sync-shaped mechanism that moves no data between stores is excluded by name, with the reason,
// so the exclusion is reviewed rather than silent.
export const NOT_A_SYNC = Object.freeze({
  "bin/idp-shadow-sync": "re-shapes manifests into a shadow-safe set; it copies no data between stores",
  "bin/estate_context_fleet_sync.py": "composes and gates the fleet instruction contract; it moves no data between stores",
});
