/**
 * Universal Founder Instruction Custody & Executable Given/When/Then Acceptance Engine
 * (docs/agents/instruction-integrity.md Axioms A1-A5, Invariants I1-I6, #8415, AEI-2300).
 *
 * Non-negotiable guarantees enforced inside EstateLiveStateDO storage transactions:
 *   1. Verbatim Prompt Custody (Axiom A1): every founder prompt across EVERY surface and
 *      third-party provider is stored verbatim with canonical SHA-256 hash and immutable
 *      append-only transition chain (prev_hash -> hash). A summary is NEVER the instruction.
 *   2. Automatic Arbitrary-Prompt -> Given/When/Then Compiler: extracts explicit requirement
 *      clauses from arbitrary founder text and compiles each clause into executable
 *      Given / When / Then acceptance scenarios carrying exact verbatim quote traceability
 *      (quote, start_offset, end_offset) back to the founder's own words.
 *   3. Fail-Closed Anti-Dilution Guards (zero silent weakening):
 *      - DILUTION_SCOPE_NARROWED (422): refuses replacing universal scope ("every surface",
 *        "all surfaces", "every provider", "across any repo", "third-party provider") with
 *        narrowed subsets ("enrolled surfaces", "supported surfaces", "participating providers").
 *      - DILUTION_OUTCOME_SUBSTITUTED (422): refuses closing or satisfying an instruction on
 *        proxies ("work started", "PR opened", "unit tests passed", "transport ack", "queued")
 *        when the founder required operational outcome ("problem solved", "operational", "live",
 *        "verified", "fixed", "eliminated").
 *      - DILUTION_REQUIREMENT_DROPPED (422): refuses any clarified/amended scenario set that
 *        omits an explicit requirement clause present in the verbatim founder prompt.
 *   4. Precedent-First Ambiguity Resolution Protocol:
 *      - When two plausible readings would produce materially different outcomes, the engine
 *        FIRST consults existing live instructions in EstateLiveStateDO (`consultPrecedent`).
 *      - If existing instructions resolve the choice, records the binding precedent ID.
 *      - If still unresolved, transitions to `NEEDS_CLARIFICATION`, emits EXACTLY ONE precise
 *        question, and refuses premature execution/closure on the ambiguous branch (`409`).
 *   5. Honest Cross-Surface Coverage Matrix (zero fake green):
 *      - Tracks every known estate + third-party surface/provider (`agy`, `claude-code`,
 *        `claude-desktop`, `opencode`, `chatgpt`, `kimi-web`, `gemini-web`, `telegram`,
 *        `live.meridianlabs.cloud`, `github`) with explicit `ENFORCED` vs `UNENFORCED` status.
 *      - Reports exact `missing_production_checks` and `unresolved_source_coverage` counts.
 *      - An instruction reaches `VERIFIED` ONLY when every compiled scenario has an independent
 *        production verification receipt (`verified_by !== author`, 64-hex `receipt_sha256`).
 */

import { compileAdversarialScenarios, adversarialAudit, isAdversarial } from "./adversarial-classes.mjs";

export const INSTRUCTION_CUSTODY_SCHEMA = "estate-instruction-custody.v1";
export const GENESIS_HASH = "0".repeat(64);

export const INST_PREFIX = "inst:rec:";
export const COV_PREFIX = "inst:cov:";
const SHA256_RE = /^[0-9a-f]{64}$/i;

export const CANONICAL_SURFACES = Object.freeze([
  { surface_id: "surface:live.meridianlabs.cloud", provider: "meridian-edge", kind: "founder-surface" },
  { surface_id: "surface:telegram", provider: "telegram", kind: "founder-messaging" },
  { surface_id: "surface:github", provider: "github", kind: "vcs-pr-issues" },
  { surface_id: "surface:antigravity", provider: "google-antigravity", kind: "agent-harness" },
  { surface_id: "surface:claude-code", provider: "anthropic-claude-code", kind: "agent-harness" },
  { surface_id: "surface:claude-desktop", provider: "anthropic-claude-desktop", kind: "third-party-desktop" },
  { surface_id: "surface:opencode", provider: "opencode", kind: "agent-harness" },
  { surface_id: "surface:chatgpt", provider: "openai-chatgpt", kind: "third-party-web" },
  { surface_id: "surface:kimi-web", provider: "moonshot-kimi", kind: "third-party-web" },
  { surface_id: "surface:gemini-web", provider: "google-gemini-web", kind: "third-party-web" },
  { surface_id: "surface:zai-web", provider: "zai-web", kind: "third-party-web" },
]);

const UNIVERSAL_SCOPE_RE =
  /\b(every\s+surface|all\s+surfaces|every\s+founder\s+prompt|every\s+provider|third[- ]party\s+provider|across\s+(every|all|any)\s+(surface|provider|repo|session))\b/i;

const NARROWED_SCOPE_RE =
  /\b(enrolled\s+surfaces?|supported\s+surfaces?\s+only|enrolled\s+providers?|participating\s+surfaces?|local\s+only|subset\s+of\s+surfaces?)\b/i;

const STRONG_OUTCOME_RE =
  /\b(problem\s+solved|solved|operational|live\s+on|verified\s+in\s+production|eliminated|fixed|operating|end[- ]to[- ]end|certified|non[- ]negotiable)\b/i;

const PROXY_OUTCOME_RE =
  /\b(work\s+started|started\s+working|pr\s+opened|branch\s+pushed|ticket\s+filed|queued|acknowledged|transport\s+ack|draft\s+created|in\s+progress)\b/i;

const AMBIGUITY_PATTERNS = Object.freeze([
  {
    code: "AMB_DEPLOY_TARGET",
    detect: /\b(deploy|ship|publish)\b/i,
    conflict: /\b(shadow|canary|staging)\b.*\b(production|live)\b|\b(production|live)\b.*\b(shadow|canary|staging)\b/i,
    readings: ["Deploy directly to live production", "Deploy to shadow/canary first before promoting"],
    question: "Should this change deploy directly to live production or stage in shadow/canary first?",
  },
  {
    code: "AMB_SCOPE_REPLACE_VS_EXTEND",
    detect: /\b(replace|retire|delete)\b/i,
    conflict: /\b(keep|alongside|preserve\s+both)\b/i,
    readings: ["Replace and delete the legacy implementation in the same change", "Keep both implementations running in parallel"],
    question: "Should the legacy implementation be deleted in this same change or kept running alongside?",
  },
  {
    code: "AMB_APPROVAL_BOUNDARY",
    detect: /\b(auto[- ]?merge|autonomous|without\s+me)\b/i,
    conflict: /\b(ask\s+me|approval\s+required|wait\s+for\s+my\s+word)\b/i,
    readings: ["Execute and merge autonomously once deterministic gates pass", "Pause for explicit founder approval before merging"],
    question: "Should this execute and merge autonomously on green gates, or pause for explicit founder approval?",
  },
]);

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export async function sha256Hex(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function splitRequirementClauses(rawText) {
  const text = String(rawText ?? "");
  const parts = [];
  const regex = /[^.!?\n]+[.!?]?/g;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const trimmed = m[0].trim();
    if (!trimmed) continue;
    const startOffset = text.indexOf(trimmed, m.index);
    parts.push({
      quote: trimmed,
      start_offset: startOffset,
      end_offset: startOffset + trimmed.length,
    });
  }
  if (parts.length === 0 && text.trim().length > 0) {
    const trimmed = text.trim();
    const start = text.indexOf(trimmed);
    parts.push({ quote: trimmed, start_offset: start, end_offset: start + trimmed.length });
  }
  return parts;
}

// A criterion that can fail names a checkable predicate and is more than a phrase. "It works" cannot fail. This is a
// structural test, not semantic equivalence: whether a criterion means what the founder meant stays an open question.
const CRITERION_RE = /\b(verif|receipt|proof|evidence|independent|production|refus|reject|captur|report|exact|zero|never|only|paus|http)\w*|\b\d/i;
const MIN_CRITERION_CHARS = 40;
export const acceptanceCanFail = (then) => typeof then === "string" && then.trim().length >= MIN_CRITERION_CHARS && CRITERION_RE.test(then);

/**
 * Check candidate text/scenarios against verbatim founder prompt for dilution defects.
 * Returns { ok: true } or { ok: false, error, detail }.
 */
export function detectDilution({ verbatimText, candidateText = "", candidateScenarios = [] }) {
  const v = String(verbatimText ?? "");
  const positiveScenarios = candidateScenarios.filter((s) => !String(s?.kind ?? "").startsWith("anti_dilution_"));
  const combined = [
    String(candidateText ?? ""),
    ...positiveScenarios.map((s) => `${s?.title ?? ""} ${s?.given ?? ""} ${s?.when ?? ""} ${s?.then ?? ""}`),
  ].join("\n");

  // Dilution Class 1: Narrowing universal scope ("every surface" -> "enrolled surfaces")
  if (UNIVERSAL_SCOPE_RE.test(v) && NARROWED_SCOPE_RE.test(combined)) {
    return {
      ok: false,
      error: "DILUTION_SCOPE_NARROWED",
      detail:
        "Refused: founder required universal scope (every surface / third-party provider) but candidate narrowed it to enrolled/supported subset.",
    };
  }

  // Dilution Class 2: Substituting work-started/proxy for problem-solved/operational outcome
  if (STRONG_OUTCOME_RE.test(v) && PROXY_OUTCOME_RE.test(combined) && !STRONG_OUTCOME_RE.test(combined)) {
    return {
      ok: false,
      error: "DILUTION_OUTCOME_SUBSTITUTED",
      detail:
        "Refused: founder required verified operational resolution (problem solved / live) but candidate substituted a proxy (work started / PR opened / ack).",
    };
  }

  // Structural traceability is necessary, not a proof of semantic equivalence.
  if (candidateScenarios.length > 0) {
    const spans = [];
    const ids = new Set();
    for (const sc of candidateScenarios) {
      const q = sc?.source_quote;
      const id = sc?.id;
      const start = sc?.start_offset ?? (typeof q === "string" ? v.indexOf(q) : -1);
      const end = sc?.end_offset ?? (start + (typeof q === "string" ? q.length : 0));
      if (typeof q !== "string" || !q.trim() || !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) || start < 0 || end > v.length ||
          end !== start + q.length || v.slice(start, end) !== q) {
        return { ok: false, error: "DILUTION_UNTRACED_SCENARIO", detail: "Scenario does not bind the exact original span." };
      }
      if (typeof id !== "string" || !id.trim() || ids.has(id)) {
        return { ok: false, error: "DILUTION_DUPLICATE_SCENARIO_ID", detail: "Scenario IDs must be unique and nonempty." };
      }
      ids.add(id);
      if (!String(sc.kind ?? "").startsWith("anti_dilution_")) {
        if (!acceptanceCanFail(sc.then)) return { ok: false, error: "DILUTION_ACCEPTANCE_WEAKENED", detail: `Scenario "${id}" has an acceptance criterion that cannot fail.` };
        spans.push([start, end]);
      }
    }
    // Every non-whitespace source character in every clause must be covered by
    // a positive scenario. Repeated words at different offsets are distinct.
    for (const clause of splitRequirementClauses(v)) {
      for (let i = clause.start_offset; i < clause.end_offset; i++) {
        if (/\s/u.test(v[i])) continue;
        if (!spans.some(([start, end]) => start <= i && i < end)) {
          return { ok: false, error: "DILUTION_REQUIREMENT_DROPPED", detail: `Missing positive scenario coverage at source offset ${i}.` };
        }
      }
    }
  }

  return { ok: true };
}

/**
 * Detect genuine material ambiguity in a founder prompt, consulting existing live instructions first.
 */
export function detectAmbiguity(verbatimText, existingInstructions = []) {
  const text = String(verbatimText ?? "");
  for (const rule of AMBIGUITY_PATTERNS) {
    if (rule.detect.test(text) && rule.conflict.test(text)) {
      // Step 1: consult existing instructions for precedent before bothering the founder
      const precedent = existingInstructions.find(
        (inst) =>
          inst.status !== "NEEDS_CLARIFICATION" &&
          inst.clarification_resolution &&
          inst.clarification_resolution.ambiguity_code === rule.code,
      );
      if (precedent) {
        return {
          ambiguous: false,
          resolved_by_precedent: {
            ambiguity_code: rule.code,
            precedent_instruction_id: precedent.instruction_id,
            chosen_reading: precedent.clarification_resolution.chosen_reading,
          },
        };
      }
      return {
        ambiguous: true,
        ambiguity_code: rule.code,
        readings: rule.readings,
        question: rule.question,
      };
    }
  }
  return { ambiguous: false, resolved_by_precedent: null };
}

/**
 * Deterministic compiler: converts ANY arbitrary founder prompt into executable
 * Given/When/Then acceptance scenarios traceable verbatim to exact founder quotes.
 */
export function compilePromptToScenarios(verbatimText, { surface = "unknown", provider = "unknown" } = {}) {
  const clauses = splitRequirementClauses(verbatimText);
  const scenarios = [];
  clauses.forEach((clause, idx) => {
    const q = clause.quote;
    const isUniversal = UNIVERSAL_SCOPE_RE.test(q);
    const isOutcome = STRONG_OUTCOME_RE.test(q);
    const isAmbiguity = /\b(two\s+plausible|ambig|clarif|unresolved|ask\s+.*question)\b/i.test(q);
    const isTraceability = /\b(trace\s+back|verbatim|exact\s+words|preserve\s+every)\b/i.test(q);

    let kind = "requirement_execution";
    let given = `Founder issued verbatim instruction on ${surface} (${provider})`;
    let when = `The estate executes the requirement: "${q.slice(0, 120)}"`;
    let then = `Independent production verification proves the exact stated outcome with a 64-hex SHA-256 receipt (never proxy/work-started)`;

    if (isUniversal) {
      kind = "universal_surface_coverage";
      given = `All known estate surfaces and third-party providers (never narrowed to enrolled-only subset)`;
      when = `A founder prompt arrives on any surface or third-party provider`;
      then = `The prompt is captured verbatim as a formal instruction with executable Given/When/Then scenarios, and any unenforced surface is reported explicitly as UNENFORCED`;
    } else if (isAmbiguity) {
      kind = "precedent_first_clarification";
      given = `A founder prompt has two plausible readings producing materially different outcomes`;
      when = `The intake compiler evaluates the prompt against existing live instructions`;
      then = `Existing instructions are consulted first; if still unresolved, execution pauses in NEEDS_CLARIFICATION with exactly one precise question`;
    } else if (isTraceability) {
      kind = "verbatim_traceability";
      given = `Compiled Given/When/Then acceptance scenarios for a founder instruction`;
      when = `The anti-dilution gate validates every scenario`;
      then = `Every scenario carries an exact substring source_quote + offsets from the verbatim prompt and zero explicit requirements are dropped`;
    } else if (isOutcome) {
      kind = "operational_outcome_proof";
      given = `An instruction requiring a real solved/operational outcome`;
      when = `Closure is attempted`;
      then = `Proxy statuses (work started, PR opened, transport ack) are refused (422) and closure succeeds ONLY on independent verified production evidence`;
    }

    scenarios.push({
      id: `sc-${String(idx + 1).padStart(2, "0")}`,
      kind,
      title: q.slice(0, 96),
      source_quote: q,
      start_offset: clause.start_offset,
      end_offset: clause.end_offset,
      given,
      when,
      then,
      status: "PENDING_PRODUCTION_EVIDENCE",
      verified_by: null,
      receipt_sha256: null,
      verified_at_ms: null,
      production_evidence_url: null,
    });
  });

  // Always synthesize anti-dilution regression scenarios when universal scope or strong outcome appears
  if (UNIVERSAL_SCOPE_RE.test(verbatimText)) {
    const match = verbatimText.match(UNIVERSAL_SCOPE_RE);
    const quote = match ? match[0] : clauses[0].quote;
    const off = verbatimText.indexOf(quote);
    scenarios.push({
      id: `sc-${String(scenarios.length + 1).padStart(2, "0")}`,
      kind: "anti_dilution_scope_guard",
      title: "Reject narrowing universal scope to enrolled-only surfaces",
      source_quote: quote,
      start_offset: off,
      end_offset: off + quote.length,
      given: `Founder prompt explicitly mandates "${quote}"`,
      when: `An agent submits a specification narrowed to "enrolled surfaces"`,
      then: `Intake gate refuses fail-closed with 422 DILUTION_SCOPE_NARROWED`,
      status: "PENDING_PRODUCTION_EVIDENCE",
      verified_by: null,
      receipt_sha256: null,
      verified_at_ms: null,
      production_evidence_url: null,
    });
  }
  if (STRONG_OUTCOME_RE.test(verbatimText)) {
    const match = verbatimText.match(STRONG_OUTCOME_RE);
    const quote = match ? match[0] : clauses[0].quote;
    const off = verbatimText.indexOf(quote);
    scenarios.push({
      id: `sc-${String(scenarios.length + 1).padStart(2, "0")}`,
      kind: "anti_dilution_outcome_guard",
      title: "Reject substituting work-started proxy for solved operational outcome",
      source_quote: quote,
      start_offset: off,
      end_offset: off + quote.length,
      given: `Founder prompt explicitly mandates "${quote}"`,
      when: `An agent attempts closure citing "work started" or "PR opened" without live verification`,
      then: `Closure gate refuses fail-closed with 422 DILUTION_OUTCOME_SUBSTITUTED`,
      status: "PENDING_PRODUCTION_EVIDENCE",
      verified_by: null,
      receipt_sha256: null,
      verified_at_ms: null,
      production_evidence_url: null,
    });
  }

  return scenarios;
}

async function appendHistory(rec, { event, actor, ts_ms, detail }) {
  const chain = Array.isArray(rec.history_chain) ? rec.history_chain : [];
  const prev_hash = chain.length > 0 ? chain[chain.length - 1].hash : GENESIS_HASH;
  const seq = chain.length + 1;
  const entry = { seq, event, actor, ts_ms, detail: detail ?? {}, prev_hash };
  entry.hash = await sha256Hex(`${prev_hash}|${canonicalJson({ seq, event, actor, ts_ms, detail: entry.detail })}`);
  chain.push(entry);
  rec.history_chain = chain;
  rec.chain_head_hash = entry.hash;
  return entry;
}

export function evaluateInstructionReadiness(rec) {
  const scenarios = Array.isArray(rec.scenarios) ? rec.scenarios : [];
  const verified = scenarios.filter((s) => s.status === "VERIFIED" && SHA256_RE.test(s.receipt_sha256 || ""));
  const missing = scenarios.filter((s) => s.status !== "VERIFIED" || !SHA256_RE.test(s.receipt_sha256 || ""));
  return {
    total_scenarios: scenarios.length,
    verified_scenarios: verified.length,
    missing_production_checks: missing.length,
    missing_scenario_ids: missing.map((s) => s.id),
    fully_verified:
      rec.status === "VERIFIED" &&
      scenarios.length > 0 &&
      missing.length === 0 &&
      rec.ambiguity?.ambiguous !== true,
  };
}

// --------------------------------------------------------------------------- DO Operations

export async function intakeInstruction(storage, body, nowMs = Date.now()) {
  const verbatim_text = String(body?.verbatim_text ?? body?.prompt ?? "");
  if (!verbatim_text.trim()) {
    return { status: 422, body: { error: "VERBATIM_PROMPT_REQUIRED" } };
  }
  const surface = String(body?.surface ?? "unknown").trim().slice(0, 64);
  const provider = String(body?.provider ?? "unknown").trim().slice(0, 64);
  const issuer = String(body?.issuer ?? "founder").trim().slice(0, 64);
  // An attested raiser (a verified GitHub Actions workflow, or the edge itself) is named by the edge, never by the body.
  const attestedIdentity = typeof body?.attested_identity === "string" && /^gha:\S+$/.test(body.attested_identity) ? body.attested_identity.slice(0, 160) : "";
  const actor_attested = attestedIdentity !== "" || body?.attested_actor === true;
  const actor = (attestedIdentity || String(body?.actor ?? "instruction-custody-compiler").trim()).slice(0, 160);
  const session_id = String(body?.session_id ?? "").trim().slice(0, 96);
  const source_issue = Number.isInteger(body?.source_issue) && body.source_issue > 0 ? body.source_issue : null;
  const source_url = typeof body?.source_url === "string" && /^https:\/\/\S+$/.test(body.source_url) ? body.source_url.slice(0, 240) : null;

  // If caller proposed custom clarification text or custom scenarios, enforce anti-dilution fail-closed!
  const proposedScenarios = Array.isArray(body?.scenarios) ? body.scenarios : [];
  const dilution = detectDilution({
    verbatimText: verbatim_text,
    candidateText: body?.clarified_text ?? "",
    candidateScenarios: proposedScenarios,
  });
  if (!dilution.ok) {
    return { status: 422, body: { error: dilution.error, detail: dilution.detail } };
  }

  const verbatim_sha256 = await sha256Hex(verbatim_text);
  // Only the authenticated founder Telegram door can assert a Telegram issuance.
  // Other surfaces retain content-addressed legacy custody until they have a stable source event.
  const telegramDoor = actor_attested && !attestedIdentity && actor === "edge:telegram-door" && surface === "surface:telegram";
  const telegramEvent = telegramDoor ? /^telegram-(0|[1-9]\d*)-([1-9]\d*)$/.exec(session_id) : null;
  if (telegramDoor && !telegramEvent) return { status: 422, body: { error: "TELEGRAM_ISSUANCE_ID_REQUIRED" } };
  const issuance_key = telegramEvent ? await sha256Hex(canonicalJson({ schema: "meridian.instruction-issuance.v1", surface, update_id: telegramEvent[1] })) : null;
  const proposed_id = `inst-${(issuance_key ?? verbatim_sha256).slice(0, 16)}`;

  let outcome;
  await storage.transaction(async (txn) => {
    const aliasKey = issuance_key ? `inst:issuance:${issuance_key}` : null;
    const alias = aliasKey ? await txn.get(aliasKey) : null;
    let instruction_id = alias ?? proposed_id;
    let existing = await txn.get(`${INST_PREFIX}${instruction_id}`);
    let allMap;
    if (alias && !existing) {
      outcome = { status: 409, body: { error: "ISSUANCE_INDEX_INCONSISTENT" } };
      return;
    }
    // Recover legacy Telegram records before admitting a new event. Their old IDs remain stable.
    if (issuance_key && !existing) {
      allMap = await txn.list({ prefix: INST_PREFIX });
      const old = [...allMap.values()].filter((r) => r.actor_attested === true && r.actor === "edge:telegram-door" &&
        r.surface === surface && String(r.session_id ?? "").startsWith(`telegram-${telegramEvent[1]}-`));
      if (old.length > 1 || (old.length === 1 && (old[0].session_id !== session_id || old[0].verbatim_sha256 !== verbatim_sha256))) {
        outcome = { status: 409, body: { error: "ISSUANCE_PAYLOAD_CONFLICT" } };
        return;
      }
      if (old.length === 1) {
        existing = { ...old[0], issuance_key, issuance_kind: "telegram-update" };
        instruction_id = existing.instruction_id;
        await txn.put(`${INST_PREFIX}${instruction_id}`, existing);
        await txn.put(aliasKey, instruction_id);
      }
    }
    if (existing && (existing.verbatim_sha256 !== verbatim_sha256 ||
        (issuance_key && (existing.issuance_key !== issuance_key || existing.session_id !== session_id)))) {
      outcome = { status: 409, body: { error: "ISSUANCE_PAYLOAD_CONFLICT" } };
      return;
    }
    if (existing) {
      // The same words said again on another issue are still one instruction; remember every issue it was said on, so a
      // claim there binds to it.
      if (source_issue && !(Array.isArray(existing.source_issues) ? existing.source_issues : [existing.source_issue]).includes(source_issue)) {
        existing.source_issues = [...(Array.isArray(existing.source_issues) ? existing.source_issues : existing.source_issue ? [existing.source_issue] : []), source_issue].slice(0, 20);
        await txn.put(`${INST_PREFIX}${instruction_id}`, existing);
      }
      outcome = {
        status: 200,
        body: {
          ok: true,
          deduplicated: true,
          instruction: existing,
          readiness: evaluateInstructionReadiness(existing),
        },
      };
      return;
    }

    allMap ??= await txn.list({ prefix: INST_PREFIX });
    const existingList = [...allMap.values()];
    const amb = detectAmbiguity(verbatim_text, existingList);

    const compiled =
      proposedScenarios.length > 0
        ? proposedScenarios.map((s, i) => ({
            id: String(s.id || `sc-${String(i + 1).padStart(2, "0")}`),
            kind: String(s.kind || "custom_requirement"),
            title: String(s.title || s.source_quote).slice(0, 120),
            source_quote: String(s.source_quote),
            start_offset: s.start_offset ?? verbatim_text.indexOf(String(s.source_quote)),
            end_offset: s.end_offset ?? ((s.start_offset ?? verbatim_text.indexOf(String(s.source_quote))) + String(s.source_quote).length),
            given: String(s.given || ""),
            when: String(s.when || ""),
            then: String(s.then || ""),
            status: "PENDING_PRODUCTION_EVIDENCE",
            verified_by: null,
            receipt_sha256: null,
            verified_at_ms: null,
            production_evidence_url: null,
          }))
        : compilePromptToScenarios(verbatim_text, { surface, provider });

    // Re-run anti-dilution over compiled scenarios (belt & suspenders)
    const postCheck = detectDilution({ verbatimText: verbatim_text, candidateScenarios: compiled });
    if (!postCheck.ok) {
      outcome = { status: 422, body: { error: postCheck.error, detail: postCheck.detail } };
      return;
    }

    // Every instruction carries the same adversarial and edge-case scenarios for its words. A caller cannot supply, soften
    // or omit them: any scenario of that kind or id is replaced by the deterministic one.
    for (let i = compiled.length - 1; i >= 0; i--) if (isAdversarial(compiled[i]) || String(compiled[i].id).startsWith("adv-")) compiled.splice(i, 1);
    compiled.push(...compileAdversarialScenarios(verbatim_text));

    const rec = {
      schema: INSTRUCTION_CUSTODY_SCHEMA,
      instruction_id,
      verbatim_text,
      verbatim_sha256,
      ...(issuance_key ? { issuance_key, issuance_kind: "telegram-update" } : {}),
      issuer,
      actor,
      actor_attested,
      touched_by: actor_attested && actor.startsWith("gha:") ? [actor] : [],
      surface,
      provider,
      session_id,
      source_issue,
      source_issues: source_issue ? [source_issue] : [],
      source_url,
      work_packets: [],
      status: amb.ambiguous ? "NEEDS_CLARIFICATION" : "FORMALIZED",
      ambiguity: amb,
      clarification_resolution: amb.resolved_by_precedent ?? null,
      scenarios: compiled,
      history_chain: [],
      chain_head_hash: GENESIS_HASH,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    };

    await appendHistory(rec, {
      event: "instruction.captured_verbatim",
      actor,
      ts_ms: nowMs,
      detail: { surface, provider, verbatim_sha256, scenarios_compiled: compiled.length, ambiguous: amb.ambiguous },
    });

    await txn.put(`${INST_PREFIX}${instruction_id}`, rec);
    outcome = {
      status: 201,
      body: {
        ok: true,
        deduplicated: false,
        instruction: rec,
        readiness: evaluateInstructionReadiness(rec),
      },
    };
  });
  return outcome;
}

export async function clarifyInstruction(storage, instructionId, body, nowMs = Date.now()) {
  const answer = String(body?.answer ?? body?.chosen_reading ?? "").trim();
  if (!answer) return { status: 422, body: { error: "CLARIFICATION_ANSWER_REQUIRED" } };
  const actor = String(body?.actor ?? "founder").trim();

  let outcome;
  await storage.transaction(async (txn) => {
    const rec = await txn.get(`${INST_PREFIX}${instructionId}`);
    if (!rec) {
      outcome = { status: 404, body: { error: "INSTRUCTION_NOT_FOUND", instruction_id: instructionId } };
      return;
    }
    const dilution = detectDilution({ verbatimText: rec.verbatim_text, candidateText: answer });
    if (!dilution.ok) {
      outcome = { status: 422, body: { error: dilution.error, detail: dilution.detail } };
      return;
    }
    rec.clarification_resolution = {
      ambiguity_code: rec.ambiguity?.ambiguity_code ?? "MANUAL_CLARIFICATION",
      chosen_reading: answer,
      resolved_by: actor,
      resolved_at_ms: nowMs,
    };
    rec.ambiguity = { ambiguous: false, resolved_by_founder: true };
    if (rec.status === "NEEDS_CLARIFICATION") rec.status = "FORMALIZED";
    rec.updated_at_ms = nowMs;
    await appendHistory(rec, {
      event: "instruction.clarified",
      actor,
      ts_ms: nowMs,
      detail: { chosen_reading: answer },
    });
    await txn.put(`${INST_PREFIX}${instructionId}`, rec);
    outcome = { status: 200, body: { ok: true, instruction: rec, readiness: evaluateInstructionReadiness(rec) } };
  });
  return outcome;
}

export async function verifyScenario(storage, instructionId, scenarioId, body, nowMs = Date.now()) {
  // The verifier is the identity the edge attested (a GitHub Actions workflow on main), never a name the caller typed.
  // Strings only: String() would let a one-element array or an object with a toString pass as a URL or a hash.
  const str = (x) => (typeof x === "string" ? x.trim() : "");
  const verified_by = str(body?.attested_identity);
  const receipt_sha256 = str(body?.receipt_sha256).toLowerCase();
  const evidence_summary = str(body?.evidence_summary);
  const production_evidence_url = str(body?.production_evidence_url);
  const refusal_receipt_sha256 = str(body?.refusal_receipt_sha256).toLowerCase();

  if (!/^gha:\S+$/.test(verified_by)) return { status: 403, body: { error: "VERIFIER_NOT_ATTESTED", detail: "Verification takes a GitHub Actions OIDC identity; a typed name is not a verifier." } };
  if (!SHA256_RE.test(receipt_sha256)) return { status: 422, body: { error: "VALID_RECEIPT_SHA256_REQUIRED" } };

  let outcome;
  await storage.transaction(async (txn) => {
    const rec = await txn.get(`${INST_PREFIX}${instructionId}`);
    if (!rec) {
      outcome = { status: 404, body: { error: "INSTRUCTION_NOT_FOUND", instruction_id: instructionId } };
      return;
    }
    if (rec.status === "NEEDS_CLARIFICATION") {
      outcome = {
        status: 409,
        body: {
          error: "AMBIGUITY_UNRESOLVED",
          question: rec.ambiguity?.question ?? "Resolve ambiguity before verification",
        },
      };
      return;
    }
    if (verified_by === rec.actor || (Array.isArray(rec.touched_by) && rec.touched_by.includes(verified_by))) {
      outcome = {
        status: 403,
        body: { error: "SELF_VERIFICATION_FORBIDDEN", actor: rec.actor, verified_by },
      };
      return;
    }
    // Reject proxy closure claims ("work started", "PR opened", etc.) when founder required operational outcome
    const dilution = detectDilution({ verbatimText: rec.verbatim_text, candidateText: evidence_summary });
    if (!dilution.ok) {
      outcome = { status: 422, body: { error: dilution.error, detail: dilution.detail } };
      return;
    }
    const sc = (rec.scenarios || []).find((s) => s.id === scenarioId);
    if (!sc) {
      outcome = { status: 404, body: { error: "SCENARIO_NOT_FOUND", scenario_id: scenarioId } };
      return;
    }
    if (!/^https:\/\/\S+$/.test(production_evidence_url)) {
      outcome = { status: 422, body: { error: "PRODUCTION_EVIDENCE_URL_REQUIRED", detail: "Closure needs the live URL where the effect can be observed; a receipt alone is not an effect." } };
      return;
    }
    // An adversarial scenario closes on two receipts: the effect, and the attempted breach that was refused.
    if (isAdversarial(sc) && (!SHA256_RE.test(refusal_receipt_sha256) || refusal_receipt_sha256 === receipt_sha256)) {
      outcome = { status: 422, body: { error: "REFUSAL_RECEIPT_REQUIRED", detail: "An adversarial scenario closes only with the hash of the refused breach, distinct from the effect receipt." } };
      return;
    }
    if (isAdversarial(sc)) sc.refusal_receipt_sha256 = refusal_receipt_sha256;
    sc.status = "VERIFIED";
    sc.verified_by = verified_by;
    sc.receipt_sha256 = receipt_sha256;
    sc.evidence_summary = evidence_summary.slice(0, 240);
    sc.production_evidence_url = production_evidence_url.slice(0, 240);
    sc.verified_at_ms = nowMs;

    const allDone = rec.scenarios.every((s) => s.status === "VERIFIED" && SHA256_RE.test(s.receipt_sha256 || ""));
    if (allDone) rec.status = "VERIFIED";
    rec.updated_at_ms = nowMs;

    await appendHistory(rec, {
      event: "scenario.verified",
      actor: verified_by,
      ts_ms: nowMs,
      detail: { scenario_id: scenarioId, receipt_sha256, instruction_status: rec.status },
    });
    await txn.put(`${INST_PREFIX}${instructionId}`, rec);
    outcome = { status: 200, body: { ok: true, instruction: rec, readiness: evaluateInstructionReadiness(rec) } };
  });
  return outcome;
}

export async function reportSurfaceCoverage(storage, body, nowMs = Date.now()) {
  const surface_id = String(body?.surface_id ?? "").trim();
  const status = String(body?.status ?? "").trim().toUpperCase();
  const door = typeof body?.door === "string" ? body.door.trim() : "";
  const falsifier_receipt_sha256 = typeof body?.falsifier_receipt_sha256 === "string" ? body.falsifier_receipt_sha256.trim().toLowerCase() : "";
  if (!surface_id) return { status: 422, body: { error: "SURFACE_ID_REQUIRED" } };
  if (!["ENFORCED", "PARTIAL", "UNENFORCED"].includes(status)) {
    return { status: 422, body: { error: "INVALID_COVERAGE_STATUS", allowed: ["ENFORCED", "PARTIAL", "UNENFORCED"] } };
  }
  if (status === "ENFORCED" && (!door || !SHA256_RE.test(falsifier_receipt_sha256))) {
    return {
      status: 422,
      body: { error: "ENFORCED_REQUIRES_DOOR_AND_FALSIFIER_RECEIPT" },
    };
  }
  const rec = {
    surface_id,
    provider: String(body?.provider ?? "unknown").trim(),
    status,
    door: door || null,
    falsifier_receipt_sha256: SHA256_RE.test(falsifier_receipt_sha256) ? falsifier_receipt_sha256 : null,
    notes: String(body?.notes ?? "").slice(0, 240),
    updated_at_ms: nowMs,
  };
  await storage.put(`${COV_PREFIX}${surface_id}`, rec);
  return { status: 200, body: { ok: true, coverage: rec } };
}

/** Give every stored instruction the adversarial scenarios its words require. Never alters an existing scenario's words; an altered one is restored. A VERIFIED instruction with new scenarios is open again. */
export async function backfillAdversarial(storage, nowMs = Date.now()) {
  let changed = 0;
  await storage.transaction(async (txn) => {
    const all = await txn.list({ prefix: INST_PREFIX });
    for (const rec of all.values()) {
      const audit = adversarialAudit(rec);
      if (audit.missing.length === 0 && audit.altered.length === 0) continue;
      const expected = compileAdversarialScenarios(rec.verbatim_text);
      const byId = new Map(expected.map((e) => [e.id, e]));
      rec.scenarios = (Array.isArray(rec.scenarios) ? rec.scenarios : []).filter((x) => !(isAdversarial(x) && audit.altered.includes(x.id)));
      const have = new Set(rec.scenarios.map((x) => x.id));
      for (const id of [...audit.altered, ...audit.missing]) if (!have.has(id)) rec.scenarios.push(byId.get(id));
      if (rec.status === "VERIFIED") rec.status = "FORMALIZED";
      rec.updated_at_ms = nowMs;
      await appendHistory(rec, { event: "adversarial.backfilled", actor: "edge:adversarial-catalogue", ts_ms: nowMs, detail: { added: audit.missing.length, restored: audit.altered.length } });
      await txn.put(`${INST_PREFIX}${rec.instruction_id}`, rec);
      changed += 1;
    }
  });
  return { status: 200, body: { ok: true, instructions_changed: changed } };
}

/** The issues whose work packets have not yet been seen acting: oldest-observed first, so every issue is looked at in turn. */
export async function listActionWatch(storage, limit = 5) {
  const all = await storage.list({ prefix: INST_PREFIX });
  const byIssue = new Map();
  for (const rec of all.values()) {
    if (rec.status === "VERIFIED" || !Array.isArray(rec.work_packets) || rec.work_packets.length === 0) continue;
    for (const w of rec.work_packets) {
      const e = byIssue.get(w.issue) ?? { issue: w.issue, paths: new Set(), observed: Infinity };
      for (const x of w.paths ?? []) e.paths.add(x);
      e.observed = Math.min(e.observed, Number(rec.actions_observed_at_ms ?? 0));
      byIssue.set(w.issue, e);
    }
  }
  return [...byIssue.values()].sort((a, b) => a.observed - b.observed || a.issue - b.issue).slice(0, limit).map((e) => ({ issue: e.issue, paths: [...e.paths].slice(0, 40) }));
}

/** Actions the edge itself observed on GitHub (a pull request that changes a claimed path), recorded against the instructions on that issue. */
export async function recordActions(storage, body, nowMs = Date.now()) {
  const issue = body?.issue;
  if (!Number.isInteger(issue) || issue <= 0) return { status: 422, body: { error: "ISSUE_REQUIRED" } };
  const observed = Array.isArray(body?.observed) ? body.observed.slice(0, 20) : [];
  const clean = [];
  for (const o of observed) {
    if (!Number.isInteger(o?.number) || o.number <= 0 || typeof o?.url !== "string" || !/^https:\/\/\S+$/.test(o.url) || !Number.isInteger(o?.matched_paths) || o.matched_paths < 1) return { status: 422, body: { error: "ACTION_MALFORMED" } };
    if (o.merged_at !== null && o.merged_at !== undefined && !(typeof o.merged_at === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(o.merged_at))) return { status: 422, body: { error: "ACTION_MALFORMED" } };
    clean.push({ number: o.number, url: o.url.slice(0, 240), state: o.state === "open" ? "open" : "closed", merged_at: o.merged_at ?? null, matched_paths: o.matched_paths });
  }
  let touched = 0;
  await storage.transaction(async (txn) => {
    const all = await txn.list({ prefix: INST_PREFIX });
    for (const rec of all.values()) {
      if (!(Array.isArray(rec.work_packets) && rec.work_packets.some((w) => w.issue === issue))) continue;
      rec.actions = Array.isArray(rec.actions) ? rec.actions : [];
      for (const a of clean) {
        const prev = rec.actions.find((x) => x.number === a.number);
        if (prev && prev.merged_at === a.merged_at && prev.state === a.state) continue;
        rec.actions = [...rec.actions.filter((x) => x.number !== a.number), { ...a, observed_at_ms: nowMs }].slice(-20);
        await appendHistory(rec, { event: "action.observed", actor: "edge:action-observer", ts_ms: nowMs, detail: { issue, pull_request: a.number, state: a.state, merged: a.merged_at !== null } });
      }
      rec.actions_observed_at_ms = nowMs;
      await txn.put(`${INST_PREFIX}${rec.instruction_id}`, rec);
      touched += 1;
    }
  });
  return { status: 200, body: { ok: true, instructions_touched: touched } };
}

/** Bind an agent's claim (a work packet) to every instruction captured from the same GitHub issue. Idempotent by claim URL. */
export async function bindWorkPacket(storage, body, nowMs = Date.now()) {
  const issue = body?.issue;
  const agent = typeof body?.agent === "string" ? body.agent.trim().slice(0, 64) : "";
  const claim_url = typeof body?.claim_url === "string" ? body.claim_url.trim() : "";
  if (!Number.isInteger(issue) || issue <= 0) return { status: 422, body: { error: "ISSUE_REQUIRED" } };
  if (!agent) return { status: 422, body: { error: "AGENT_REQUIRED" } };
  if (!/^https:\/\/\S+$/.test(claim_url)) return { status: 422, body: { error: "CLAIM_URL_REQUIRED" } };
  const paths = Array.isArray(body?.paths) ? body.paths.map((x) => String(x).slice(0, 180)).slice(0, 40) : [];
  const binder = typeof body?.attested_identity === "string" && /^gha:\S+$/.test(body.attested_identity) ? body.attested_identity.slice(0, 160) : "";
  const packet_id = `wp-${(await sha256Hex(claim_url)).slice(0, 16)}`;
  let bound = 0;
  await storage.transaction(async (txn) => {
    const all = await txn.list({ prefix: INST_PREFIX });
    for (const rec of all.values()) {
      if (!(Array.isArray(rec.source_issues) && rec.source_issues.length ? rec.source_issues : [rec.source_issue]).includes(issue)) continue;
      rec.work_packets = Array.isArray(rec.work_packets) ? rec.work_packets : [];
      if (binder) {
        rec.touched_by = Array.isArray(rec.touched_by) ? rec.touched_by : [];
        if (!rec.touched_by.includes(binder)) rec.touched_by.push(binder);
      }
      if (rec.work_packets.some((w) => w.packet_id === packet_id)) {
        if (binder) await txn.put(`${INST_PREFIX}${rec.instruction_id}`, rec);
        continue;
      }
      rec.work_packets.push({ packet_id, agent, paths, claim_url, issue, bound_at_ms: nowMs });
      rec.updated_at_ms = nowMs;
      await appendHistory(rec, { event: "work_packet.bound", actor: agent, ts_ms: nowMs, detail: { packet_id, issue, claim_url } });
      await txn.put(`${INST_PREFIX}${rec.instruction_id}`, rec);
      bound += 1;
    }
  });
  return { status: 200, body: { ok: true, packet_id, instructions_bound: bound } };
}

export async function getInstructionCustodySummary(storage, nowMs = Date.now()) {
  const [instMap, covMap] = await Promise.all([
    storage.list({ prefix: INST_PREFIX }),
    storage.list({ prefix: COV_PREFIX }),
  ]);
  const instructions = [...instMap.values()].sort((a, b) => b.updated_at_ms - a.updated_at_ms);

  // Merge canonical surface census with reported enforcement receipts: unreported = UNENFORCED (never hidden!)
  const covById = new Map();
  for (const s of CANONICAL_SURFACES) {
    covById.set(s.surface_id, {
      surface_id: s.surface_id,
      provider: s.provider,
      kind: s.kind,
      status: "UNENFORCED",
      door: null,
      falsifier_receipt_sha256: null,
      notes: "No verified enforcement door receipt recorded yet",
      updated_at_ms: null,
    });
  }
  for (const rep of covMap.values()) {
    const prev = covById.get(rep.surface_id) ?? { surface_id: rep.surface_id, provider: rep.provider, kind: "custom" };
    covById.set(rep.surface_id, { ...prev, ...rep });
  }
  const surfaces = [...covById.values()];
  const enforcedSurfaces = surfaces.filter((s) => s.status === "ENFORCED").length;
  const unresolvedSourceCoverage = surfaces.filter((s) => s.status !== "ENFORCED").length;

  let totalScenarios = 0;
  let verifiedScenarios = 0;
  let missingProductionChecks = 0;
  let needsClarification = 0;
  let verifiedInstructions = 0;

  for (const inst of instructions) {
    const r = evaluateInstructionReadiness(inst);
    totalScenarios += r.total_scenarios;
    verifiedScenarios += r.verified_scenarios;
    missingProductionChecks += r.missing_production_checks;
    if (inst.status === "NEEDS_CLARIFICATION") needsClarification += 1;
    if (r.fully_verified) verifiedInstructions += 1;
  }

  const estateWideCertified =
    instructions.length > 0 &&
    missingProductionChecks === 0 &&
    unresolvedSourceCoverage === 0 &&
    needsClarification === 0;

  return {
    schema: INSTRUCTION_CUSTODY_SCHEMA,
    as_of: new Date(nowMs).toISOString(),
    estate_wide_certified: estateWideCertified,
    verdict: estateWideCertified ? "CERTIFIED" : "OPEN_GAPS",
    instructions_total: instructions.length,
    instructions_verified: verifiedInstructions,
    instructions_needing_clarification: needsClarification,
    scenarios_total: totalScenarios,
    scenarios_verified: verifiedScenarios,
    missing_production_checks: missingProductionChecks,
    surfaces_total: surfaces.length,
    surfaces_enforced: enforcedSurfaces,
    unresolved_source_coverage: unresolvedSourceCoverage,
    surfaces,
    recent_instructions: instructions.slice(0, 25).map((inst) => ({
      ...inst,
      readiness: evaluateInstructionReadiness(inst),
    })),
  };
}
