// Adversarial and edge-case scenarios for EVERY founder instruction (#9172, parent #8415). Deterministic and pure: the
// same words always compile to the same scenarios, with the same ids, in the same order, from this table alone; no
// model, no clock, no randomness. Method, from the testing literature: equivalence classes and boundary values (inputs
// at, just inside and just outside every limit), metamorphic relations (a replay or a re-ordering must not change the
// result, which needs no oracle), fault injection with an invariant check (duplicate delivery, crash mid-way, clock
// jump), the OWASP API Top 10 authorisation classes (object, property and function level), and the estate's own
// recorded failure classes (catalog/issue-classes.json). A scenario closes only with TWO receipts: the effect, and the
// attempted breach that was refused (`refusal_receipt_sha256`). Mutation score, not coverage, is what tracks real faults.
import { splitRequirementClauses } from "./instruction-custody.mjs";

const stable = (v) => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
};

/** Every instruction, whatever it says. `estate` routes the estate's recorded failure classes to the probe that would have caught them. */
export const UNIVERSAL = Object.freeze([
  {
    id: "replay-idempotent",
    title: "Replay and duplicate delivery change nothing",
    given: "the requirement has been satisfied once",
    when: "the same triggering event is delivered again, twice at the same moment, and again after a restart",
    then: "exactly one effect exists and every repeat returns the first receipt; a duplicate effect or a second receipt is refused with a recorded reason",
    estate: /retr|idempot|replay|duplicate|twice|re-?deliver|dedup|re-?dispatch|lost on transient|superseded|fan-out|refreshed forever|re-?enter/i,
  },
  {
    id: "fail-closed",
    title: "A failing dependency is a refusal, never a pass",
    given: "a dependency the requirement relies on is unreadable, slow, empty or returns an error",
    when: "the requirement is exercised",
    then: "the system refuses and reports the named cause; it never reports success, never substitutes a default and never proceeds on a partial read",
    estate: /fail(s)?[- ]open|fail-closed|sentinel|unreadable|defaulted|absent|missing|blind|no deadline|no owner|unbounded|never revoked|vanish|unset|nothing (checked|consulted|stopped|measured|observed|proved|exercised|tested)|without (a|its|an)/i,
  },
  {
    id: "self-judgement",
    title: "Whoever made the effect cannot be the one who attests it",
    given: "the identity that produced the effect",
    when: "that identity, or any credential it holds, tries to attest, approve or close it",
    then: "the attestation is refused 403 and only an independent attested identity can verify it, with its receipt hash recorded",
    estate: /judged|self-|own (record|answer)|forg|fiat|caller|identity|approver|founder-grant|shared .*name|unauthenticated|unattested|same-uid|trusted the|attest|writes about itself/i,
  },
  {
    id: "operated-not-built",
    title: "Closure needs an observed production line, not a build",
    given: "the change has built, merged and deployed",
    when: "the production endpoint, log line or surface value the requirement names is observed after the deploy",
    then: "closure requires an https production URL and a live line captured after the deploy; a green build, a merged pull request or a passing unit test alone is refused",
    estate: /operational|operat|production|deploy|landed|live |simulated|invisible|observed|first real|install|cutover|surface|sync|reported/i,
  },
  {
    id: "boundary-input",
    title: "Boundary and hostile inputs",
    given: "any input the requirement accepts",
    when: "it is empty, whitespace only, at the maximum, one over the maximum, carries zero-width, right-to-left or combining characters, a NUL byte or CRLF, or arrives as an array or object where a string is expected",
    then: "each is handled with exactly the result of its normalised form or refused with a named 4xx error; none crashes, truncates silently or is coerced into a valid value",
    estate: /empty|regex|path|url|origin|escape|encod|span|trim|normalis|whitespace|type|duck|separator|stdout|format|label|parse|mode|name/i,
  },
  {
    id: "falsifiable-proof",
    title: "The proof can fail and is actually run",
    given: "the test or probe that proves the requirement",
    when: "the code it proves is mutated so the requirement breaks, and when the test file is removed",
    then: "the proof goes red on the mutation and the removal is itself refused by a runner census; a proof that stays green or is never collected is rejected as no proof",
    estate: /test|falsif|proof|runner|collect|fixture|gate|check|lint|census|metric|mutation|orphan|coverage|hook|judge|verdict/i,
  },
]);

/** Added only when the requirement's own words touch the class. */
export const TRIGGERED = Object.freeze([
  {
    id: "authorisation",
    re: /\b(auth\w*|token\w*|grant\w*|permission\w*|credential\w*|secret\w*|keys?|identity|principal|owner\w*|access\w*|role\w*|admin\w*)\b/i,
    title: "Object, property and function level authorisation",
    given: "a caller with a valid credential for one object and none for another",
    when: "it addresses the other object, sets a field it may not set (mass assignment) or calls a function above its role",
    then: "each attempt is refused 403 and the stored state is byte-identical to before; the refusal is recorded without echoing any secret",
    estate: /auth|token|grant|credential|key|permission|scope|identity|secret|boundary|privilege|approv/i,
  },
  {
    id: "concurrency-order",
    re: /\b(concurren\w*|parallel|simultaneous\w*|race\w*|queue\w*|lease\w*|claim\w*|lock\w*|merge\w*|lane\w*|land\w*|order\w*|stale|conflict\w*|retry|retries)\b/i,
    title: "Interleaving, reordering and a stale base",
    given: "two actors working on the same thing, one of them holding a stale view",
    when: "their steps interleave, arrive out of order, or the second acts on a base that has moved",
    then: "exactly one wins and the other is refused with the name of the move; no lost update, no duplicate effect and the final state is the same for every ordering",
    estate: /race|concurren|queue|lease|claim|stale|merge|conflict|collid|order|parallel|lane|cancel|main/i,
  },
  {
    id: "clock-boundary",
    re: /\b(time\w*|deadline\w*|expire\w*|expir\w*|heartbeat\w*|schedul\w*|cron|minute\w*|hour\w*|daily|within|window\w*|lapse\w*|ttl|timeout\w*|wait\w*)\b/i,
    title: "Clock boundaries and skew",
    given: "a time limit stated or implied by the requirement",
    when: "the clock is exactly at the limit, one tick either side, jumps backwards, or the actor stalls past it",
    then: "the decision at the limit is the one stated, a backwards clock never revives something expired, and a stall ends in a terminal named state, never a wait with no deadline",
    estate: /expire|lapse|heartbeat|schedule|cron|window|deadline|stale|clock|time|wait/i,
  },
  {
    id: "resource-volume",
    re: /\b(all|every|each|batch\w*|many|large|backlog\w*|fan-?out|size\w*|limit\w*|budget\w*|cap|rate\w*|bulk|scale\w*|thousands?|millions?)\b/i,
    title: "Volume, size and exhaustion",
    given: "the largest realistic input and ten times that",
    when: "the requirement runs over it, with a slow dependency",
    then: "it finishes inside its stated budget or refuses early with a named limit; memory, queue depth and spend stay bounded and nothing is silently dropped",
    estate: /saturat|unbounded|fan-?out|budget|limit|cap|memory|cold|queue|backlog|size|dropped|spend|too many/i,
  },
  {
    id: "partial-failure",
    re: /\b(deploy\w*|push\w*|migrat\w*|writ\w*|sync\w*|send\w*|creat\w*|delet\w*|pipeline\w*|install\w*|publish\w*|release\w*|rollback\w*|ship\w*|build\w*)\b/i,
    title: "Crash after step k of n",
    given: "a multi-step change",
    when: "the process dies, loses its connection or is killed after each step in turn",
    then: "no half-applied state is ever observable as complete, and a retry finishes the change with one effect and one receipt",
    estate: /partial|half|crash|dropped|transient|interrupt|mid-|killed|outlives|rollback|connection|lost|vanish/i,
  },
  {
    id: "untrusted-reference",
    re: /\b(urls?|paths?|files?|names?|quer(y|ies)|branch\w*|hosts?|commands?|shell|regex\w*|glob\w*|route\w*|header\w*|redirect\w*|domain\w*)\b/i,
    title: "Untrusted value used as a path, URL, pattern or command",
    given: "a value supplied by a caller that the requirement turns into a path, URL, pattern or command",
    when: "it carries traversal, a changed scheme, an extra separator, glob or regex metacharacters, or a shell metacharacter",
    then: "the value is matched exactly or refused with a named error; it never reaches the file system, network or shell reinterpreted",
    estate: /url|path|origin|escape|regex|separator|command|glob|route|host|inject|traversal|argument/i,
  },
  {
    id: "secret-hygiene",
    re: /\b(secrets?|tokens?|credentials?|passwords?|vault|api[- ]?keys?|keychain|private key)\b/i,
    title: "No secret value is ever printed, logged or committed",
    given: "a run that touches a secret by name",
    when: "it succeeds, fails, retries, and is captured in logs, receipts, comments and commits",
    then: "no output contains the value, only its name; a scan of every artefact the run produced finds zero secrets",
    estate: /secret|credential|key|token|vault|leak|gitleaks|exposure/i,
  },
  {
    id: "founder-visibility",
    re: /\b(founders?|surfaces?|pages?|dash\w*|reports?|notif\w*|telegram|alert\w*|visible|show\w*|display\w*|panel\w*|ux)\b/i,
    title: "Every value on the surface is live and every failure is visible",
    given: "a surface value derived from a source",
    when: "the source stops, returns an error, or returns a stale value",
    then: "the surface shows the failure with its age and cause within one refresh; a stale or simulated value is never shown as current",
    estate: /surface|founder|invisible|simulated|sync|observ|notice|report|visible|dashboard|page/i,
  },
  {
    id: "negation-quantity",
    re: /\b(never|not|no|none|zero|only|exactly|at most|at least|fewer|more than|less than|\d+)\b/i,
    title: "The inverse and the neighbours of every stated limit",
    given: "a negation, a quantity or a limit written in the requirement",
    when: "the inverse is attempted and the value is one below, at and one above the limit",
    then: "the stated side passes and the other side is refused with the exact number named; no quantity is rounded, widened or dropped",
    estate: /negat|quantity|limit|exact|count|number|floor|cap|threshold|only|strike|breaker|fingerprint|identical/i,
  },
  {
    id: "toolchain-isolation",
    re: /\b(exporter|converter|trainer|training|interpreter|toolchain|venv|tokenizer|gguf|dependency pin)\b/i,
    title: "Independent toolchain and real preflight",
    given: "a downstream converter or exporter and an upstream trainer with incompatible dependency constraints",
    when: "a dependency pin changes or the exporter is launched with the trainer interpreter, and the real converter runs on the preflight fixture",
    then: "the shared interpreter or incompatible pin is refused before paid compute is admitted; isolated pinned toolchains pass the real export and produce a reloadable artifact with a receipt",
    estate: /exporter|converter|trainer|interpreter|toolchain|venv|tokenizer|gguf|dependency pin/i,
  },
  {
    id: "duplicate-layer",
    re: /\b(build\w*|new|creat\w*|add\w*|implement\w*|introduc\w*|engine|gateway|registry|layer)\b/i,
    title: "Prove nothing equivalent exists before building",
    given: "a request to build something",
    when: "the estate's claims, catalog and code are searched for an equivalent before any file is written",
    then: "the search result is recorded as evidence with its exact query; an existing equivalent is extended rather than duplicated, and a duplicate layer is refused",
    estate: /duplicate|already|exists|layer|rediscover|one of each|equivalent|built before/i,
  },
]);

// The founder's one-shot certification has ten mandatory failure-injection obligations.
// Keep them ahead of the per-clause cap: no long instruction may truncate this set.
const ONE_SHOT_TRIGGER = /\b(one[- ]?shot|autonomous certification|unified execution machinery)\b/i;
export const ONE_SHOT = Object.freeze([
  { id: "one-shot-transport-failover", title: "Primary transport loss",
    given: "one admitted instruction with a durable effect identity and at least one authorised alternative transport",
    when: "the primary transport is disconnected after admission",
    then: "the alternative resumes the same instruction without a human prompt; independent production readback proves exactly one effect and one terminal receipt" },
  { id: "one-shot-provider-expiry", title: "Provider credential expiry",
    given: "a leased task and a verified eligible alternative provider",
    when: "the primary provider returns an authenticated credential refusal",
    then: "the failing credential route is quarantined and the task is reassigned within its admitted bounds; production receipts prove no unchanged retry or lost instruction" },
  { id: "one-shot-agent-death", title: "Executor death",
    given: "a leased instruction with a durable checkpoint",
    when: "the executor is killed at each consequential transition in turn",
    then: "a new authorised executor resumes from durable custody; independent evidence proves no lost obligations, no duplicate effect and a terminal result" },
  { id: "one-shot-lost-ack", title: "Effect succeeds but acknowledgement is lost",
    given: "a journalled authorised external write",
    when: "the remote write succeeds but the response is lost",
    then: "the system reconciles the exact effect from the remote authority before any retry; production readback proves exactly one effect or an explicit unresolved refusal, never fabricated success" },
  { id: "one-shot-duplicate-packet", title: "Duplicate delivery",
    given: "the same immutable instruction and effect identity",
    when: "the identical packet is delivered concurrently and again after restart",
    then: "exactly one authorised effect exists and replays return the original receipt; changed payload under that identity is refused" },
  { id: "one-shot-intentional-repeat", title: "Intentional repeated instruction",
    given: "two independently admitted founder instructions containing identical words",
    when: "both are executed and each is replayed",
    then: "exactly two distinct instruction identities and two authorised effects are independently observed, with one receipt per effect and zero additional effects on replay" },
  { id: "one-shot-concurrent-promotion", title: "Concurrent promotion",
    given: "two authorised candidates tested against the same base",
    when: "both request promotion concurrently",
    then: "only one exact-base promotion wins; the stale candidate is reconciled and reverified against the new base before any promotion, with independent ancestry and effect receipts" },
  { id: "one-shot-ci-exhaustion", title: "Execution capacity exhausted",
    given: "a bounded admission budget and a saturated CI execution pool",
    when: "additional work arrives including critical and normal obligations",
    then: "admitted work is conserved, capacity is never exceeded, priority is enforced and deferred work resumes when capacity returns; queue and effect receipts expose any loss" },
  { id: "one-shot-deploy-failure", title: "Deployment failure",
    given: "a promoted candidate and an independently verified last-known-good deployment",
    when: "production deployment or its health proof fails",
    then: "bounded automated rollback or recovery restores a verified operational state, or freezes with an explicit unresolved receipt; no failed deployment is certified" },
  { id: "one-shot-false-success", title: "Executor claims false success",
    given: "an executor claim without the corresponding independent production effect",
    when: "the claim is submitted as completion, including stale or forged evidence",
    then: "certification refuses the claim and records the reason; only independent, exact-artifact, fresh production evidence can settle the obligation" },
]);

export const ADVERSARIAL_KIND_PREFIX = "adversarial_";
const WHOLE_TEXT_LIMIT = 4000;

/** The scenarios any instruction must carry, in a fixed order: the six universal ones over the whole text, then one per triggered class per clause. */
export function compileAdversarialScenarios(verbatimText) {
  const text = String(verbatimText ?? "");
  if (text.trim().length === 0) return [];
  const clauses = splitRequirementClauses(text);
  const out = [];
  const whole = { quote: text.slice(0, WHOLE_TEXT_LIMIT), start: 0, end: Math.min(text.length, WHOLE_TEXT_LIMIT) };
  for (const c of UNIVERSAL) out.push(scenario(c, `adv-${c.id}`, whole.quote, whole.start, whole.end));
  const trigger = ONE_SHOT_TRIGGER.exec(text);
  if (trigger) {
    for (const c of ONE_SHOT) out.push(scenario(c, `adv-${c.id}`, trigger[0], trigger.index, trigger.index + trigger[0].length));
  }
  clauses.forEach((cl, i) => {
    for (const c of TRIGGERED) {
      if (c.re.test(cl.quote)) out.push(scenario(c, `adv-${c.id}-${i + 1}`, cl.quote, cl.start_offset, cl.end_offset));
    }
  });
  return out.slice(0, 96);
}

function scenario(c, id, quote, start, end) {
  return {
    id,
    kind: `${ADVERSARIAL_KIND_PREFIX}${c.id.replace(/-/g, "_")}`,
    title: c.title,
    source_quote: quote,
    start_offset: start,
    end_offset: end,
    given: c.given,
    when: c.when,
    then: c.then,
    status: "PENDING_PRODUCTION_EVIDENCE",
    verified_by: null,
    receipt_sha256: null,
    refusal_receipt_sha256: null,
    verified_at_ms: null,
    production_evidence_url: null,
  };
}

/** What makes a scenario "the same" for tampering checks: its words and its anchor, never its verification state. */
export const adversarialProjection = (s) => stable({ id: s.id, kind: s.kind, q: s.source_quote, a: s.start_offset, b: s.end_offset, g: s.given, w: s.when, t: s.then });

export const isAdversarial = (s) => String(s?.kind ?? "").startsWith(ADVERSARIAL_KIND_PREFIX);

/** Is the stored scenario list a faithful superset of what the text requires? { missing: [ids], altered: [ids] } */
export function adversarialAudit(rec) {
  const expected = compileAdversarialScenarios(rec?.verbatim_text);
  const have = new Map((Array.isArray(rec?.scenarios) ? rec.scenarios : []).filter(isAdversarial).map((s) => [s.id, s]));
  const missing = [];
  const altered = [];
  for (const e of expected) {
    const s = have.get(e.id);
    if (!s) missing.push(e.id);
    else if (adversarialProjection(s) !== adversarialProjection(e)) altered.push(e.id);
  }
  return { expected: expected.length, missing, altered };
}

/** How many of the estate's recorded failure classes have at least one probe family: { total, unrouted: [class ids] }. */
export function estateCoverage(classes) {
  const all = [...UNIVERSAL, ...TRIGGERED];
  const unrouted = [];
  for (const c of classes) {
    const text = `${c.class} ${c.gap ?? ""}`;
    if (!all.some((p) => p.estate.test(text))) unrouted.push(c.class);
  }
  return { total: classes.length, unrouted };
}
