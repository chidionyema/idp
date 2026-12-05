// Conservation of intent, read back from custody (#9172, parent #8415): for every requirement r of an accepted
// instruction I, is it accounted for at each transformation  r -> S (scenario) -> B (acceptance criterion) -> W (work
// packet) -> E (observed effect) -> V (independent verification)?  Pure and read-only: it adds no engine and no ledger,
// it audits the records instruction-custody.mjs already keeps. What custody cannot show is reported UNRESOLVED, never
// certified: custody holds no work-packet binding, so W is UNRESOLVED for every requirement until one exists.
import { splitRequirementClauses } from "./instruction-custody.mjs";

const SHA256_RE = /^[0-9a-f]{64}$/;
// A criterion that can fail names a checkable predicate and is more than a phrase. "It works" cannot fail. This is a
// structural test, not semantic equivalence: whether a criterion means what the founder meant stays an open question.
const CRITERION_RE = /\b(verif|receipt|proof|evidence|independent|production|refus|reject|captur|report|exact|zero|never|only|paus|http)\w*|\b\d/i;
const MIN_CRITERION_CHARS = 40;
const isScenario = (s) => !String(s?.kind ?? "").startsWith("anti_dilution_");
const nonEmpty = (x) => typeof x === "string" && x.trim().length > 0;

/** The positive scenarios whose recorded span is exactly a slice of the verbatim text, and where each one starts and ends. */
function boundSpans(rec) {
  const v = String(rec?.verbatim_text ?? "");
  return (Array.isArray(rec?.scenarios) ? rec.scenarios : []).filter(isScenario).map((s) => {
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
    const B = S && mine.every((s) => nonEmpty(s.given) && nonEmpty(s.when) && nonEmpty(s.then) && s.then.trim().length >= MIN_CRITERION_CHARS && CRITERION_RE.test(s.then));
    const verified = mine.length > 0 && mine.every((s) => s.status === "VERIFIED" && SHA256_RE.test(String(s.receipt_sha256 ?? "")) && nonEmpty(s.verified_by));
    const independent = verified && mine.every((s) => s.verified_by !== rec.actor);
    const E = verified && mine.every((s) => /^https:\/\/\S+$/.test(String(s.production_evidence_url ?? "")));
    let state;
    if (!S) state = "UNTRACED";
    else if (!B) state = "WEAKENED";
    else if (verified && !independent) state = "SELF_VERIFIED";
    else if (verified && !E) state = "SETTLED_WITHOUT_EFFECT";
    else if (verified) state = "VERIFIED";
    else state = "OPEN";
    return { requirement: i + 1, quote: clause.quote.slice(0, 120), start_offset: clause.start_offset, end_offset: clause.end_offset, S, B, W: "UNRESOLVED", E, V: independent, state };
  });
}

const BREACH = new Set(["UNTRACED", "WEAKENED", "SELF_VERIFIED", "SETTLED_WITHOUT_EFFECT"]);

/** The estate-wide counts for the founder surface. unaccounted = a requirement lost or weakened on the way to a criterion. */
export function conservationSummary(instructions) {
  const out = { requirements_total: 0, requirements_unaccounted: 0, requirements_self_verified: 0, requirements_settled_without_effect: 0, requirements_verified: 0, work_packet_binding_unresolved: 0, instructions_in_breach: [] };
  for (const rec of instructions ?? []) {
    let breach = false;
    for (const row of traceRequirements(rec)) {
      out.requirements_total += 1;
      out.work_packet_binding_unresolved += 1;
      if (row.state === "UNTRACED" || row.state === "WEAKENED") out.requirements_unaccounted += 1;
      if (row.state === "SELF_VERIFIED") out.requirements_self_verified += 1;
      if (row.state === "SETTLED_WITHOUT_EFFECT") out.requirements_settled_without_effect += 1;
      if (row.state === "VERIFIED") out.requirements_verified += 1;
      if (BREACH.has(row.state)) breach = true;
    }
    if (breach && out.instructions_in_breach.length < 10) out.instructions_in_breach.push(rec.instruction_id);
  }
  return out;
}
