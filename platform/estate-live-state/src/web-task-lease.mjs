// The lease-fenced web-task bridge (idp#8430 on #8302). A web agent that holds a Solomon grant asks
// for a MERIDIAN-TASK-V1 packet built from exact main bytes, then returns a MERIDIAN-PATCH-V1
// proposal. The proposal is validated by the lifeboat's own validator, and only then does the estate
// App push `submit/<slug>` carrying the claim, the SHIP-CONTRACT and the trailers the submit door
// reads. No agent holds a repository credential at any point.
//
// The fence lives in ToolGatewayDO storage (/wtlease/*): a lease belongs to the principal Solomon
// admitted, is single-use, and is consumed BEFORE any GitHub write, so a replay finds it spent.

import { hydrateTask, validateProposal, PacketError } from "../../lifeboat/src/task-packet.js";
import { exactLeasePaths, assessPathFence } from "../../lightspeed-promoter/src/path-fence.mjs";

export const LEASE_MAX_FILES = 3; // the packet validator's own ceiling
export const LEASE_TTL_MS = Object.freeze({ min: 60_000, default: 900_000, max: 1_800_000 });

const READ = { contents: "read", metadata: "read" };
const WRITE = { contents: "write", issues: "write", metadata: "read" };

export class LeaseError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const line = (v, field, max = 300) => {
  const s = String(v ?? "");
  if (!s.trim() || s.length > max || /[\r\n]/.test(s)) throw new LeaseError(`INVALID_${field}`);
  return s;
};

const utf8 = (b64) => new TextDecoder().decode(Uint8Array.from(atob(String(b64 ?? "").replace(/\s+/g, "")), (c) => c.charCodeAt(0)));
const sha256Hex = async (text) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, "0")).join("");

// Exact bytes and exact Git mode from main, one tree level at a time: `?recursive=1` truncates on
// large trees, and a mode must be read, never guessed from a shebang.
export async function readSourceFiles(gh, repo, paths) {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > LEASE_MAX_FILES) throw new LeaseError("INVALID_PATH_SET");
  const canonical=exactLeasePaths(paths,LEASE_MAX_FILES);
  if(!canonical)throw new LeaseError("INVALID_FILE_PATH");
  if(!assessPathFence(canonical).ok)throw new LeaseError("D1_SEAL_REQUIRED");
  const ref = await gh.call(repo, READ, "GET", `/repos/${repo}/git/ref/heads/main`);
  const sourceSha = ref?.object?.sha;
  if(!/^[a-f0-9]{40}$/.test(sourceSha??""))throw new LeaseError("SOURCE_IDENTITY_UNVERIFIED");
  const commit = await gh.call(repo, READ, "GET", `/repos/${repo}/git/commits/${sourceSha}`);
  if(!/^[a-f0-9]{40}$/.test(commit?.tree?.sha??""))throw new LeaseError("SOURCE_TREE_UNVERIFIED");
  const cache = new Map();
  const entries = async (treeSha) => {
    if (!cache.has(treeSha)) {
      const result=await gh.call(repo, READ, "GET", `/repos/${repo}/git/trees/${treeSha}`);
      if(result?.truncated===true||!Array.isArray(result?.tree))throw new LeaseError("SOURCE_TREE_INCOMPLETE");
      cache.set(treeSha,result.tree);
    }
    return cache.get(treeSha);
  };
  const files = [];
  for (const raw of paths) {
    const segments = String(raw).replace(/^\/+|\/+$/g, "").split("/");
    if (segments.some((s) => !s || s === "." || s === "..")) throw new LeaseError("INVALID_FILE_PATH");
    let tree = commit.tree.sha;
    let leaf = null;
    for (let i = 0; i < segments.length; i += 1) {
      const hit = (await entries(tree)).find((e) => e.path === segments[i]);
      if (!hit) throw new LeaseError("PATH_NOT_FOUND_ON_MAIN");
      if (i < segments.length - 1) {
        if (hit.type !== "tree") throw new LeaseError("EXPECTED_TREE_SEGMENT");
        tree = hit.sha;
      } else {
        if (hit.type !== "blob") throw new LeaseError("EXPECTED_BLOB_LEAF");
        leaf = hit;
      }
    }
    const blob = await gh.call(repo, READ, "GET", `/repos/${repo}/git/blobs/${leaf.sha}`);
    const content = utf8(blob.content);
    files.push({ path: segments.join("/"), blobSha: leaf.sha, mode: leaf.mode, content, sha256: await sha256Hex(content) });
  }
  return { sourceSha, baseTreeSha: commit.tree.sha, files };
}

export async function issueLease({ journal, gh, role, grantId = null, sessionId = null, repo = "chidionyema/idp", issue, paths, acceptance, instructionId, ttlMs = LEASE_TTL_MS.default, nowMs }) {
  const n = Number(issue);
  if (!Number.isInteger(n) || n < 1) throw new LeaseError("INVALID_ISSUE");
  const { sourceSha, baseTreeSha, files } = await readSourceFiles(gh, repo, paths);
  const id = `wtl_${crypto.randomUUID()}`;
  const packet = await hydrateTask({
    taskId: `IDP-${n}-${sourceSha.slice(0, 8)}`,
    instructionId: instructionId ? line(instructionId, "INSTRUCTION_ID", 80) : `I-${n}`,
    issue: n,
    sourceSha,
    files,
    acceptance: acceptance ?? `Deliver a validated MERIDIAN-PATCH-V1 for ${repo}#${n}.`,
    owner: role,
    checkpoint: { state: "LEASED", lease: id },
  });
  const expires = nowMs + Math.min(Math.max(Number(ttlMs) || LEASE_TTL_MS.default, LEASE_TTL_MS.min), LEASE_TTL_MS.max);
  await journal("POST", "/wtlease/put", {
    id,
    record: { id, role, grant_id: grantId, session_id:sessionId, repo, issue: n, base_tree_sha: baseTreeSha, packet, status: "ACTIVE", expires_at_ms: expires, created_at_ms: nowMs },
  });
  return { lease_id: id, expires_at_ms: expires, task_id: packet.task_id, payload_sha256: packet.payload_sha256, packet };
}

export async function submitLease({ journal, gh, role, repo = "chidionyema/idp", grantId = null, sessionId = null, leaseId, proposal, proofCommand, shipContract, nowMs }) {
  // The contract and proof are checked before the lease is spent: a malformed request costs nothing.
  const proof = line(proofCommand, "PROOF_COMMAND");
  const c = shipContract ?? {};
  const contract = {
    accept: line(c.accept, "SHIP_CONTRACT_ACCEPT", 400),
    optimus: line(c.optimus, "SHIP_CONTRACT_OPTIMUS", 300),
    failureClasses: line(c.failure_classes, "SHIP_CONTRACT_FAILURE_CLASSES", 300),
    debugPack: line(c.debug_pack, "SHIP_CONTRACT_DEBUG_PACK", 40),
  };
  const fenced = await journal("POST", "/wtlease/fence", { id: String(leaseId ?? ""), role, repo, grant_id: grantId, session_id:sessionId, at: nowMs });
  if (fenced.error) throw new LeaseError(fenced.error);
  const rec = fenced.record;
  const assertGrantCurrent = async () => {
    if (grantId) {
      const rv = await journal("GET", `/revoked?gid=${encodeURIComponent(grantId)}`);
      if (rv?.revoked !== false) throw new LeaseError("LEASE_GRANT_REVOKED_OR_UNKNOWN");
    }
  };
  const write = async (...args) => {
    await assertGrantCurrent();
    return gh.call(...args);
  };
  const finish = (status, extra = {}) => journal("POST", "/wtlease/finish", { id: rec.id, status, ...extra });
  try {
    const verdict = await validateProposal(rec.packet, proposal);
    if (verdict.status !== "PROPOSED_UNTRUSTED") throw new LeaseError("PROPOSAL_VALIDATION_FAILED");
    const paths = proposal.files.map((f) => f.path);
    if(!exactLeasePaths(paths,LEASE_MAX_FILES)||!assessPathFence(paths).ok)throw new LeaseError("D1_SEAL_REQUIRED");
    // No authenticated dependency evidence exists for a stale source lease yet.
    // Fail before claim, blob, tree or ref effects; do not infer safety from disjoint filenames.
    await assertGrantCurrent();
    const head=await gh.call(rec.repo,READ,"GET",`/repos/${rec.repo}/git/ref/heads/main`);
    if(head?.object?.sha!==rec.packet.source_sha)throw new LeaseError("SOURCE_ADVANCED_REHYDRATION_REQUIRED");
    const claim = await write(rec.repo, WRITE, "POST", `/repos/${rec.repo}/issues/${rec.issue}/comments`, {
      body: [
        `CLAIM agent=${role} paths=${paths.join(",")} heartbeat=${new Date(nowMs).toISOString()}`,
        "",
        "SHIP-CONTRACT",
        `accept: ${contract.accept}`,
        `optimus: ${contract.optimus}`,
        `failure-classes: ${contract.failureClasses}`,
        `debug-pack: ${contract.debugPack}`,
      ].join("\n"),
    });
    const tree = [];
    for (const f of proposal.files) {
      const blob = await write(rec.repo, WRITE, "POST", `/repos/${rec.repo}/git/blobs`, { content: f.content, encoding: "utf-8" });
      tree.push({ path: f.path, mode: f.mode, type: "blob", sha: blob.sha });
    }
    const made = await write(rec.repo, WRITE, "POST", `/repos/${rec.repo}/git/trees`, { base_tree: rec.base_tree_sha, tree });
    const commit = await write(rec.repo, WRITE, "POST", `/repos/${rec.repo}/git/commits`, {
      message: [`feat(web-task): ${rec.packet.task_id}`, "", `Claim: ${rec.repo}#${rec.issue}`, `Agent: ${role}`, `Proof-Command: ${proof}`].join("\n"),
      tree: made.sha,
      parents: [rec.packet.source_sha],
    });
    const submitRef = `submit/wt-${rec.issue}-${commit.sha.slice(0, 8)}`;
    await write(rec.repo, WRITE, "POST", `/repos/${rec.repo}/git/refs`, { ref: `refs/heads/${submitRef}`, sha: commit.sha });
    await finish("SUBMITTED", { submit_ref: submitRef, commit_sha: commit.sha });
    return { submit_ref: submitRef, commit_sha: commit.sha, claim_comment_id: claim.id, task_id: rec.packet.task_id };
  } catch (err) {
    await finish("FAILED", { error: String(err?.code ?? err?.message ?? err).slice(0, 200) });
    throw err instanceof PacketError ? new LeaseError(err.message) : err;
  }
}
