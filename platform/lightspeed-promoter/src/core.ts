// LIGHTSPEED promoter decision core (idp#8986). Pure: no network, no storage, no clock.
//
// It ports the refusals of greenlane/lightspeed.py promote_candidate so the Worker decides the
// same way the Python plane does. The rules that matter and where they come from:
//   - role separation: promoter distinct from producer and verifier
//   - exact-tree certificate: HMAC-SHA256 over the canonical JSON of
//       {candidate_id, base_main_sha, tree_sha, toolchain, verifier_id}
//     with sorted keys and (",", ":") separators, byte-identical to Python's sign_hmac
//   - stale base: candidate base must equal live main
//   - guarded paths need a founder seal, Ed25519 over `candidate_id\ntree_sha\nnonce`, single use
//   - the mutable runtime path is refused unless the candidate is recovery work
// Unknown input is a refusal, never a pass.

// THE FLOOR (design v2 and both wrangler.toml reviews, idp#8986, 2026-12-04). Configuration may ADD
// prefixes (parseExtraGuarded), never remove one: a narrower list in a deploy is ignored, not obeyed.
//   .github/                       workflows AND the actions/scripts they run (not workflows/ alone)
//   bin/                           every gate script, not a hand-picked three
//   platform/lightspeed-promoter/  Lightspeed cannot change its own rules without a seal
//   platform/estate/governance/, cage/   the governance and cage the estate runs under
// Kept in parity with greenlane/lightspeed.py (the oracle).
export const GUARDED_PREFIXES = [
  ".github/",
  "policy/",
  "bin/",
  "platform/lifeboat/",
  "rulesets/",
  "platform/lightspeed-promoter/",
  "platform/estate/governance/",
  "cage/",
] as const;
export const GUARDED_EXACT = new Set(["AGENTS.md", "GENESIS_SPORE.dna"]);
export const MUTABLE_RUNTIME_PATHS = new Set(["docs/scheduling/CLOCKS.md"]);
export const PINNED_TOOLCHAIN_SHA256 =
  "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

export interface Candidate {
  candidate_id: string;
  base_main_sha: string;
  tree_sha: string;
  commit_sha: string;
  producer_id: string;
  verifier_id: string;
  cert_sig: string;
  paths: string[];
  is_recovery?: boolean;
  /** The pull request this candidate lands through (idp#8986). The ruleset on main has no bypass
   *  actor and requires a pull request, so no ref update can land on main: the promoter merges the
   *  PR instead. Bound by the certificate through candidate_id = `pr-<pr>-<commit_sha>`. */
  pr?: number;
}

export interface Seal {
  nonce: string;
  sig: string; // base64 Ed25519 over sealPayload(...)
}

export type Verdict =
  | { ok: true; guarded: boolean }
  | { ok: false; code: string; route: string };

/** A repo-relative path in its one canonical spelling, or null when it cannot be one (absolute,
 *  `..`, a backslash, a NUL). `./a//b` and `a/b` are the same file and must be judged the same. */
export function normalizePath(path: string): string | null {
  if (typeof path !== "string" || path === "" || path.startsWith("/") || /[\\\0]/.test(path)) return null;
  const parts = path.split("/").filter((s) => s !== "" && s !== ".");
  if (parts.length === 0 || parts.includes("..")) return null;
  return parts.join("/");
}

/** Guarded when it touches the floor or a configured addition. A path that cannot be normalised is
 *  guarded: unknown input is a refusal, never a pass. */
export function isGuardedPath(path: string, extra: readonly string[] = []): boolean {
  const p = normalizePath(path);
  if (p === null) return true;
  // `paths.some(isGuardedPath)` passes the index as a second argument; only a real list adds prefixes.
  const added = Array.isArray(extra) ? extra : [];
  return GUARDED_EXACT.has(p) || [...GUARDED_PREFIXES, ...added].some((g) => p.startsWith(g));
}

/** EXTRA_GUARDED_PATH_PREFIXES: comma-separated additions. Unparseable entries are dropped, and
 *  there is no way to express a removal, so the floor always holds. */
export function parseExtraGuarded(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => normalizePath(s.trim()))
    .filter((s): s is string => s !== null)
    .map((s) => (s.endsWith("/") ? s : `${s}/`));
}

/** The paths a change touches, from GitHub's compare/files API: a rename touches BOTH its old and
 *  its new name, so moving bin/gate.py to tools/gate.py is still a change to a guarded path. */
export function changedPaths(files: ReadonlyArray<{ filename: string; previous_filename?: string }>): string[] {
  const out = new Set<string>();
  for (const f of files) {
    out.add(f.filename);
    if (f.previous_filename) out.add(f.previous_filename);
  }
  return [...out].sort();
}

/** Python json.dumps(obj, sort_keys=True, separators=(",", ":")). ASCII only: Python escapes
 *  non-ASCII by default and JS does not, so a non-ASCII value would sign differently. Refuse it. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const text = JSON.stringify(value);
    if (text === undefined || /[^\x00-\x7f]/.test(text)) {
      throw new Error("canonicalJson: only ASCII JSON values are signable");
    }
    return text;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${canonicalJson(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

const enc = new TextEncoder();

export function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromBase64(b64: string): Uint8Array {
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

export async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", k, enc.encode(message)));
}

/** Constant-time string compare (length leak only). */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function certificateSig(verifierKey: string, c: Candidate): Promise<string> {
  return hmacHex(
    verifierKey,
    canonicalJson({
      candidate_id: c.candidate_id,
      base_main_sha: c.base_main_sha,
      tree_sha: c.tree_sha,
      toolchain: PINNED_TOOLCHAIN_SHA256,
      verifier_id: c.verifier_id,
    }),
  );
}

export function sealPayload(candidateId: string, treeSha: string, nonce: string): string {
  return `${candidateId}\n${treeSha}\n${nonce}`;
}

function pemToDer(pem: string): Uint8Array {
  return fromBase64(
    pem
      .replace(/-----BEGIN [^-]+-----/g, "")
      .replace(/-----END [^-]+-----/g, "")
      .replace(/\s+/g, ""),
  );
}

/** Verify a founder seal against the public key (docs/keys/founder.pub). False on any doubt. */
export async function verifySeal(
  publicKeyPem: string,
  candidateId: string,
  treeSha: string,
  seal: Seal,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      pemToDer(publicKeyPem),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      fromBase64(seal.sig),
      enc.encode(sealPayload(candidateId, treeSha, seal.nonce)),
    );
  } catch {
    return false;
  }
}

export interface DecideInput {
  candidate: Candidate;
  promoterId: string;
  liveMain: string;
  verifierKey: string;
  founderPublicKeyPem: string;
  seal?: Seal;
  /** true when the nonce is already burned */
  nonceBurned: (nonce: string) => boolean;
}

const refuse = (code: string, route: string): Verdict => ({ ok: false, code, route });

export async function decide(input: DecideInput): Promise<Verdict> {
  const { candidate: c } = input;
  if (!input.verifierKey) return refuse("FC_SYSTEM_BLIND_NO_VERIFIER_KEY", "Provision VERIFIER_KEY");
  if (!c.cert_sig || !c.verifier_id) {
    return refuse("FC_UNVERIFIED_PROMOTION_BLOCKED", "Run the hermetic verifier first");
  }
  if (input.promoterId === c.producer_id || input.promoterId === c.verifier_id) {
    return refuse("FC_ROLE_SEPARATION_VIOLATION", "Use the isolated promoter role");
  }
  let expected: string;
  try {
    expected = await certificateSig(input.verifierKey, c);
  } catch {
    return refuse("FC_INVALID_EXACT_TREE_CERT", "Re-verify the candidate");
  }
  if (!safeEqual(expected, c.cert_sig)) {
    return refuse("FC_INVALID_EXACT_TREE_CERT", "Re-verify the candidate");
  }
  if (c.base_main_sha !== input.liveMain) {
    return refuse("FC_STALE_BASE_PROMOTION_BLOCKED", "Rebase onto the current live main and re-verify");
  }
  if (c.paths.some((p) => MUTABLE_RUNTIME_PATHS.has(p)) && !c.is_recovery) {
    return refuse("FC_MUTABLE_RUNTIME_PATH", "Route runtime-state writes through the recovery lane");
  }
  const guarded = c.paths.some((p) => isGuardedPath(p));
  if (guarded) {
    const seal = input.seal;
    if (!seal || !seal.nonce || !seal.sig) {
      return refuse("FC_GUARDED_PATH_REQUIRES_FOUNDER_SEAL", "Obtain a single-use founder seal bound to the exact tree_sha");
    }
    if (input.nonceBurned(seal.nonce)) {
      return refuse("FC_SEAL_REPLAY_REJECTED", "Request a fresh single-use seal");
    }
    if (!(await verifySeal(input.founderPublicKeyPem, c.candidate_id, c.tree_sha, seal))) {
      return refuse("FC_INVALID_FOUNDER_SEAL_SIG", "Sign the exact tree_sha");
    }
  }
  return { ok: true, guarded };
}
