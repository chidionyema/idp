// Conservation of intent, read back from custody (#9172, parent #8415): for every requirement r of an accepted
// instruction I, is it accounted for at each transformation  r -> S (scenario) -> B (acceptance criterion) -> W (work
// packet) -> E (observed effect) -> V (independent verification)?  Pure and read-only: it adds no engine and no ledger,
// it audits the records instruction-custody.mjs already keeps. W is BOUND when an agent's claim on the instruction's
// source issue has been recorded as a work packet, and UNBOUND otherwise: a gap shown, never a certification. A (action)
// is a pull request the edge itself saw change a claimed path; P (progress) is that pull request merged. Both are observed
// by the edge on GitHub, never reported by the agent. D (decision) names the precedent a clarification was resolved from,
// and L (learning) maps every breach state to the failure class and debug pack that teach the estate about it.
import { splitRequirementClauses, acceptanceCanFail } from "./instruction-custody.mjs";
import { adversarialAudit, isAdversarial } from "./adversarial-classes.mjs";

const SHA256_RE = /^[0-9a-f]{64}$/;
const isScenario = (s) => !String(s?.kind ?? "").startsWith("anti_dilution_");
const nonEmpty = (x) => typeof x === "string" && x.trim().length > 0;

/** The positive scenarios whose recorded span is exactly a slice of the verbatim text, and where each one starts and ends. */
function boundSpans(rec) {
  const v = String(rec?.verbatim_text ?? "");
  return (Array.isArray(rec?.scenarios) ? rec.scenarios : []).filter((s) => isScenario(s) && !isAdversarial(s)).map((s) => {
    const start = s.start_offset, end = s.end_offset;
    const bound = nonEmpty(s.source_quote) && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end <= v.length && v.slice(start, end) === s.source_quote;
    return { s, start, end, bound };
  });
}

/** One row per requirement clause: where its trace holds and where it breaks. */
export function traceRequirements(rec) {
  const v = String(rec?.verbatim_text ?? "");
  const spans = boundSpans(rec).filter((x) => x.bound);
  return splitRequirementClauses(v).map((clause, i) => {
    let covered = true;
    for (let k = clause.start_offset; k < clause.end_offset; k++) {
      if (/\s/u.test(v[k])) continue;
      if (!spans.some((x) => x.start <= k && k < x.end)) { covered = false; break; }
    }
    const mine = spans.filter((x) => x.start < clause.end_offset && x.end > clause.start_offset).map((x) => x.s);
    const S = covered && mine.length > 0;
    const B = S && mine.every((s) => nonEmpty(s.given) && nonEmpty(s.when) && acceptanceCanFail(s.then));
    const audit = adversarialAudit(rec);
    // A requirement is settled only when its own scenarios AND every adversarial scenario of the instruction are closed on receipts.
    const advAll = (Array.isArray(rec?.scenarios) ? rec.scenarios : []).filter(isAdversarial);
    const closed = (s) => s.status === "VERIFIED" && SHA256_RE.test(String(s.receipt_sha256 ?? "")) && nonEmpty(s.verified_by);
    const advClosed = (s) => closed(s) && SHA256_RE.test(String(s.refusal_receipt_sha256 ?? "")) && s.refusal_receipt_sha256 !== s.receipt_sha256;
    const verified = mine.length > 0 && mine.every(closed) && advAll.every(advClosed);
    const notRaiser = verified && [...mine, ...advAll].every((s) => s.verified_by !== rec.actor && !(Array.isArray(rec.touched_by) && rec.touched_by.includes(s.verified_by)));
    // Independence is proven only when the raiser is itself attested: a typed actor name proves nothing about who else holds the ingest credential.
    const independent = notRaiser && rec.actor_attested === true;
    const E = verified && [...mine, ...advAll].every((s) => /^https:\/\/\S+$/.test(String(s.production_evidence_url ?? "")));
    let state;
    if (!S) state = "UNTRACED";
    else if (!B) state = "WEAKENED";
    else if (audit.altered.length) state = "ADVERSARIAL_TAMPERED";
    else if (audit.missing.length) state = "ADVERSARIAL_MISSING";
    else if (verified && !notRaiser) state = "SELF_VERIFIED";
    else if (verified && !E) state = "SETTLED_WITHOUT_EFFECT";
    else if (verified && !independent) state = "INDEPENDENCE_UNPROVEN";
    else if (verified) state = "VERIFIED";
    else state = "OPEN";
    return { requirement: i + 1, quote: clause.quote.slice(0, 120), start_offset: clause.start_offset, end_offset: clause.end_offset, S, B, W: Array.isArray(rec.work_packets) && rec.work_packets.length > 0 ? "BOUND" : "UNBOUND", A: Array.isArray(rec.actions) && rec.actions.length > 0, P: Array.isArray(rec.actions) && rec.actions.some((a) => a.merged_at), E, V: independent, state };
  });
}

/** failure -> learning: each breach state is a failure class with a catalog entry and a debug pack (a test checks both exist). */
export const LEARNING = Object.freeze({
  UNTRACED: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  WEAKENED: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  SELF_VERIFIED: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  SETTLED_WITHOUT_EFFECT: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  INDEPENDENCE_UNPROVEN: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  ADVERSARIAL_MISSING: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
  ADVERSARIAL_TAMPERED: { class: "requirement-unaccounted-in-instruction-record", pack: "DBG-115" },
});

const BREACH = new Set(["UNTRACED", "WEAKENED", "SELF_VERIFIED", "SETTLED_WITHOUT_EFFECT", "INDEPENDENCE_UNPROVEN", "ADVERSARIAL_MISSING", "ADVERSARIAL_TAMPERED"]);

/** The estate-wide counts for the founder surface. unaccounted = a requirement lost or weakened on the way to a criterion. */
export function conservationSummary(instructions) {
  const out = { requirements_total: 0, requirements_unaccounted: 0, requirements_self_verified: 0, requirements_settled_without_effect: 0, requirements_independence_unproven: 0, requirements_adversarial_gap: 0, requirements_verified: 0, requirements_without_work_packet: 0, requirements_without_action: 0, requirements_action_unmerged: 0, decisions_total: 0, decisions_without_memory: 0, breach_states_without_learning: 0, instructions_in_breach: [] };
  const known = new Set((instructions ?? []).map((r) => r.instruction_id));
  const unlearned = new Set();
  for (const rec of instructions ?? []) {
    let breach = false;
    const precedent = rec?.clarification_resolution?.precedent_instruction_id;
    if (precedent) {
      out.decisions_total += 1;
      if (!known.has(precedent) || precedent === rec.instruction_id) out.decisions_without_memory += 1;
    }
    for (const row of traceRequirements(rec)) {
      out.requirements_total += 1;
      if (row.W === "UNBOUND") out.requirements_without_work_packet += 1;
      if (row.W === "BOUND" && !row.A) out.requirements_without_action += 1;
      if (row.A && !row.P) out.requirements_action_unmerged += 1;
      if (row.state === "UNTRACED" || row.state === "WEAKENED") out.requirements_unaccounted += 1;
      if (row.state === "SELF_VERIFIED") out.requirements_self_verified += 1;
      if (row.state === "SETTLED_WITHOUT_EFFECT") out.requirements_settled_without_effect += 1;
      if (row.state === "INDEPENDENCE_UNPROVEN") out.requirements_independence_unproven += 1;
      if (row.state === "ADVERSARIAL_MISSING" || row.state === "ADVERSARIAL_TAMPERED") out.requirements_adversarial_gap += 1;
      if (row.state === "VERIFIED") out.requirements_verified += 1;
      if (BREACH.has(row.state)) { breach = true; if (!LEARNING[row.state]) unlearned.add(row.state); }
    }
    if (breach && out.instructions_in_breach.length < 10) out.instructions_in_breach.push(rec.instruction_id);
  }
  out.breach_states_without_learning = unlearned.size;
  return out;
}
