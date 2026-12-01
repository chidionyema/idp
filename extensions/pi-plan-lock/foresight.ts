// Foresight and Negative Foresight: the anticipatory-assessment clause of the plan contract
// (idp#8414, #8835). The same rules as platform/estate/memory/foresight.py, in TypeScript because
// pi's extension runs in-process. extensions/pi-plan-lock/foresight-cases.json is the contract
// between the two copies: both test suites replay it, so neither can drift alone -- and a receipt
// made by one runtime has the same digest in the other (the `receipt_of` case).
//
// Invariants (see foresight.py for the derivation):
//   I1 an exclusion cites evidenced constraints, never an assumption (unknown is not infeasible)
//   I2 infeasible and undesirable are never the same trajectory
//   I3 a hazard carries prevention and recovery; an uncertainty names its resolver
//   I4 at least one falsifiable prediction
//   I5 a changed constraint reopens the paths it excluded
//   I6 a receipt is bound to its plan and policy revision; changing either makes it stale
//   I7 bounded lists and texts

import { createHash } from "node:crypto";
import { apply, bare, PLAN_TOOLS, type Plan } from "./plan.ts";

export const POLICY = "foresight-v1";
export const TOOL = "assess_foresight";
export const RISKS = ["routine", "material", "protected"] as const;
const MIN_TEXT = 8;
const MIN_ID = 1;
const CAP_ITEMS = 12;
const CAP_CHARS = 400;
const WEAK_EVIDENCE = new Set([
  "unknown", "unverified", "assumed", "assumption", "n/a", "na", "none", "tbd", "?", "guess",
  "probably", "likely", "i think", "maybe",
]);
const LISTS = ["constraints", "assumptions", "foresight", "excluded", "hazards", "uncertain", "predictions"] as const;

type Rec = Record<string, string | string[]>;
export type Receipt = Record<string, unknown> & { policy: string; risk: string; bound: string; digest: string };
type Result = { ok: true; receipt: Receipt } | { ok: false; reason: string };

const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const refuse = (reason: string) => ({ ok: false as const, reason });

// Python's json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True).
function canon(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${ascii(JSON.stringify(k))}:${canon(o[k])}`).join(",")}}`;
  }
  if (typeof v === "string") return ascii(JSON.stringify(v));
  return JSON.stringify(v);
}
function ascii(json: string): string {
  let out = "";
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    out += c > 0x7e && c !== 0x7f ? `\\u${c.toString(16).padStart(4, "0")}` : json[i];
  }
  return out;
}
const digest = (v: unknown) => createHash("sha256").update(canon(v)).digest("hex");

export function planBinding(plan: Plan | undefined): string {
  const p: any = plan ?? {};
  return digest({
    goal: p.goal ?? "",
    subgoals: (p.subgoals ?? []).map((x: any) => [x.id ?? "", x.text ?? ""]),
    instruction: p.instruction ?? "",
    policy: POLICY,
  });
}

function weak(evidence: string): boolean {
  const e = evidence.trim().toLowerCase().replace(/\.+$/, "");
  return e.length < MIN_TEXT || WEAK_EVIDENCE.has(e);
}

function items(a: Record<string, unknown>, field: string): Rec[] | { ok: false; reason: string } {
  let raw = a[field] ?? [];
  if (raw === null) raw = [];
  if (!Array.isArray(raw)) return refuse(`\`${field}\` must be a list`);
  if (raw.length > CAP_ITEMS) return refuse(`\`${field}\` holds ${raw.length} items; the bound is ${CAP_ITEMS} (I7)`);
  const out: Rec[] = [];
  for (let i = 0; i < raw.length; i++) {
    const x = raw[i];
    if (!x || typeof x !== "object" || Array.isArray(x)) return refuse(`\`${field}[${i}]\` must be an object`);
    const rec: Rec = {};
    for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        rec[k] = v.map(s);
        if ((rec[k] as string[]).some((y) => y.length > CAP_CHARS)) return refuse(`\`${field}[${i}].${k}\` exceeds ${CAP_CHARS} characters (I7)`);
      } else {
        rec[k] = s(v);
        if ((rec[k] as string).length > CAP_CHARS) return refuse(`\`${field}[${i}].${k}\` exceeds ${CAP_CHARS} characters (I7)`);
      }
    }
    out.push(rec);
  }
  return out;
}

function need(rec: Rec, field: string, i: number, keys: string[], minimum = MIN_TEXT) {
  for (const k of keys) {
    if (s(rec[k]).length < minimum) return refuse(`\`${field}[${i}].${k}\` must be a statement of at least ${minimum} characters`);
  }
  return null;
}

export function validate(args: unknown, plan?: Plan, prev?: Receipt): Result {
  const a = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
  const risk = s(a.risk).toLowerCase();
  if (!(RISKS as readonly string[]).includes(risk)) return refuse(`\`risk\` must be one of ${RISKS.join(", ")} (got ${risk || "nothing"})`);
  const horizon = s(a.horizon);
  if (horizon.length > CAP_CHARS) return refuse(`\`horizon\` exceeds ${CAP_CHARS} characters (I7)`);
  const lists: Record<string, Rec[]> = {};
  for (const field of LISTS) {
    const got = items(a, field);
    if (!Array.isArray(got)) return got;
    lists[field] = got;
  }
  const noHazard = s(a.no_hazard_because);

  const constraints = new Map<string, Rec>();
  for (const [i, c] of lists.constraints.entries()) {
    const bad = need(c, "constraints", i, ["id"], MIN_ID) ?? need(c, "constraints", i, ["statement"]);
    if (bad) return bad;
    const id = c.id as string;
    if (constraints.has(id)) return refuse(`constraint id "${id}" is used twice`);
    constraints.set(id, c);
  }
  const assumptions = new Map<string, Rec>();
  for (const [i, x] of lists.assumptions.entries()) {
    const bad = need(x, "assumptions", i, ["id"], MIN_ID) ?? need(x, "assumptions", i, ["statement"]);
    if (bad) return bad;
    const id = x.id as string;
    if (constraints.has(id) || assumptions.has(id)) return refuse(`id "${id}" is used twice across constraints and assumptions`);
    assumptions.set(id, x);
  }
  for (const [i, t] of lists.foresight.entries()) {
    const bad = need(t, "foresight", i, ["trajectory", "consequence"]);
    if (bad) return bad;
  }
  const excludedT = new Set<string>();
  for (const [i, t] of lists.excluded.entries()) {
    const bad = need(t, "excluded", i, ["trajectory"]);
    if (bad) return bad;
    const raw = Array.isArray(t.because) ? t.because : [];
    const because = raw.filter((b) => b);
    const traj = t.trajectory as string;
    if (!because.length) {
      return refuse(
        `excluded "${traj}" cites no constraint. Infeasible needs an evidenced constraint (I1); if it is only unlikely or unknown, it belongs in \`uncertain\``,
      );
    }
    for (const b of because) {
      if (assumptions.has(b)) {
        return refuse(
          `excluded "${traj}" rests on assumption "${b}". An assumption is not evidence: unknown is not infeasible (I1). Move it to \`uncertain\` with what would resolve it`,
        );
      }
      if (!constraints.has(b)) return refuse(`excluded "${traj}" cites "${b}", which is not a constraint here`);
      const ev = s(constraints.get(b)!.evidence);
      if (weak(ev)) return refuse(`constraint "${b}" has no evidence (got "${ev}"), so it cannot exclude "${traj}" (I1)`);
    }
    t.because = because;
    excludedT.add(traj.toLowerCase());
  }
  for (const [i, h] of lists.hazards.entries()) {
    const bad = need(h, "hazards", i, ["trajectory", "prevention", "recovery"]);
    if (bad) return refuse(`${bad.reason} -- a feasible-but-unacceptable outcome needs a prevention and a recovery (I3)`);
    if (excludedT.has((h.trajectory as string).toLowerCase())) {
      return refuse(
        `"${h.trajectory}" is listed as both infeasible and a hazard. Infeasible and undesirable are different findings (I2): it is one or the other`,
      );
    }
  }
  for (const [i, u] of lists.uncertain.entries()) {
    const bad = need(u, "uncertain", i, ["trajectory", "resolve_by"]);
    if (bad) return bad;
  }
  if (!lists.predictions.length) {
    return refuse("record at least one falsifiable prediction: `predictions: [{claim, observable, disconfirmed_if}]` (I4)");
  }
  for (const [i, p] of lists.predictions.entries()) {
    const bad = need(p, "predictions", i, ["claim", "observable", "disconfirmed_if"]);
    if (bad) return bad;
  }

  if (!lists.hazards.length && noHazard.length < MIN_TEXT) {
    return refuse(
      'name at least one hazard {trajectory, prevention, recovery}, or say why there is none: `no_hazard_because: "<reason>"` ("none" alone is silence, not a finding)',
    );
  }
  if (risk === "material" || risk === "protected") {
    if (!lists.foresight.length) {
      return refuse(`a ${risk} assessment explores at least one trajectory: \`foresight: [{trajectory, consequence, opportunity?}]\``);
    }
    if (horizon.length < 2) return refuse(`a ${risk} assessment names its horizon (when the predictions fall due)`);
  }
  if (risk === "protected") {
    if (!lists.hazards.length) {
      return refuse(
        "a protected effect leaves the machine or cannot be undone: name at least one hazard with its prevention and recovery; `no_hazard_because` is not enough here",
      );
    }
    if (![...constraints.values()].some((c) => !weak(s(c.evidence)))) {
      return refuse(
        "a protected assessment rests on at least one EVIDENCED constraint `constraints: [{id, statement, evidence}]` -- the fact it is sure of, and how",
      );
    }
  }

  if (prev) {
    const old = new Map<string, any>(((prev.constraints as any[]) ?? []).map((c: any) => [c.id, c]));
    const mentioned = new Set<string>();
    for (const f of ["foresight", "excluded", "hazards", "uncertain"]) for (const x of lists[f]) mentioned.add(s(x.trajectory).toLowerCase());
    for (const t of ((prev.excluded as any[]) ?? [])) {
      const because: string[] = t.because ?? [];
      const kept = because.every((b) => constraints.has(b) && constraints.get(b)!.statement === old.get(b)?.statement);
      if (!kept && !mentioned.has(s(t.trajectory).toLowerCase())) {
        const missing = because.filter((b) => !constraints.has(b));
        const gone = missing.length ? missing : because;
        return refuse(
          `"${t.trajectory}" was excluded because of ${gone.join(", ")}, which changed. A changed constraint REOPENS the path (I5): re-adjudicate it in foresight, hazards, uncertain, or excluded with a constraint that still holds`,
        );
      }
    }
  }

  const receipt: Record<string, unknown> = {
    policy: POLICY,
    risk,
    horizon,
    ...lists,
    no_hazard_because: noHazard,
    basis: digest({ constraints: lists.constraints, assumptions: lists.assumptions }),
    bound: planBinding(plan),
  };
  receipt.digest = digest(receipt);
  return { ok: true, receipt: receipt as Receipt };
}

// --- what an action is (identical to foresight.py) ---------------------------------------------
const CMD = String.raw`(?:^|[\n;&|(]|\$\()\s*(?:sudo\s+)?(?:\w+=\S*\s+)*`;
const PROTECTED_CMD = new RegExp(
  CMD +
    "(?:" +
    String.raw`git\s+(?:-C\s+\S+\s+)?push\b` +
    String.raw`|gh\s+(?:pr\s+(?:create|merge|close|edit|review|comment|ready)` +
    String.raw`|issue\s+(?:create|close|edit|comment|delete|transfer)` +
    String.raw`|release\s+(?:create|delete|upload|edit)|workflow\s+(?:run|enable|disable)` +
    String.raw`|run\s+(?:rerun|cancel|delete)|repo\s+(?:create|delete|edit|archive|rename)` +
    String.raw`|secret\s+(?:set|delete)|variable\s+(?:set|delete))\b` +
    String.raw`|gh\s+api\b[^\n|;&]*(?:-X\s*|--method[\s=]+)(?:POST|PATCH|PUT|DELETE)\b` +
    String.raw`|gh\s+api\b[^\n|;&]*\s(?:-f|-F|--field|--raw-field|--input)\s` +
    String.raw`|\S*lane-push-api\b|\S*estate-execute\s+lane-submit\b` +
    String.raw`|kubectl\s+(?:apply|create|delete|patch|replace|scale|rollout|edit|annotate|label|cordon|drain|taint|set)\b` +
    String.raw`|helm\s+(?:install|upgrade|uninstall|rollback|delete)\b` +
    String.raw`|(?:terraform|tofu)\s+(?:apply|destroy|import)\b` +
    String.raw`|docker\s+push\b|npm\s+publish\b|cargo\s+publish\b|twine\s+upload\b` +
    String.raw`|wrangler\s+(?:deploy|publish|secret|r2\s+object\s+(?:put|delete))\b` +
    String.raw`|vault\s+(?:write|delete|kv\s+(?:put|delete|destroy|patch))\b` +
    String.raw`|rm\s+(?:-\w*r\w*f\w*|-\w*f\w*r\w*|-r\s+-f|-f\s+-r|--recursive\s+--force)\b` +
    String.raw`|curl\b[^\n|;&]*(?:-X\s*|--request\s+)(?:POST|PUT|PATCH|DELETE)\b` +
    String.raw`|curl\b[^\n|;&]*\s(?:-d|--data(?:-\w+)?|-F|--form)\s` +
    ")",
  "i",
);
const PROTECTED_TOOLS = ["create_pull_request", "merge_pull_request", "pull_request_create", "send_message", "post_message", "send_email", "deploy", "publish"];
const SHELLS = ["bash", "shell", "run_shell_command", "execute_command", "terminal", "exec", "estate_execute"];
const NEVER_BLOCKED = new Set<string>([...PLAN_TOOLS, "escalate"]);
const MEMORY_READS = new Set(["brief", "recall", "remember"]);
const HOUSEKEEPING = new Set(["toolsearch", "askuserquestion", "todowrite", "todoread", "enterplanmode", "exitplanmode"]);
const NATIVE_READS = new Set(["read", "glob", "grep", "list", "websearch", "webfetch"]);

const UNSAFE = /[|;&`<>\n]|\$\(/;
const READ_WORDS = new Set(["ls", "cat", "head", "tail", "wc", "grep", "rg", "pwd", "stat", "file", "du", "df", "which", "whoami", "date", "uname", "tree", "jq", "sha256sum", "md5sum", "diff", "cmp", "echo", "find"]);
const FIND_WRITES = ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fls"];
const GIT_READS = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "grep", "cat-file", "ls-tree", "merge-base"]);
const GH_NOUNS = new Set(["pr", "issue", "run", "repo", "release", "workflow", "label"]);
const GH_VERBS = new Set(["view", "list", "status", "diff", "checks"]);
const GH_API_WRITES = ["-X", "--method", "-f", "-F", "--field", "--raw-field", "--input"];

export const isProtectedCommand = (command: unknown) => typeof command === "string" && PROTECTED_CMD.test(command);

export function isReadCommand(command: unknown): boolean {
  if (typeof command !== "string" || UNSAFE.test(command)) return false;
  let toks = command.split(/\s+/).filter((t) => t);
  while (toks.length && /^\w+=/.test(toks[0])) toks = toks.slice(1);
  if (!toks.length) return false;
  const w = toks[0];
  let rest = toks.slice(1);
  if (w === "find") return !rest.some((t) => FIND_WRITES.includes(t));
  if (READ_WORDS.has(w)) return true;
  if (w === "git") {
    while (rest.length >= 2 && rest[0] === "-C") rest = rest.slice(2);
    return rest.length > 0 && GIT_READS.has(rest[0]);
  }
  if (w === "gh") {
    if (rest.length >= 2 && GH_NOUNS.has(rest[0]) && GH_VERBS.has(rest[1])) return true;
    if ((rest[0] === "auth" && rest[1] === "status") || rest[0] === "search") return true;
    if (rest[0] === "api") return !rest.slice(1).some((t) => GH_API_WRITES.includes(t.split("=", 1)[0]));
  }
  return false;
}

export function classify(tool: string, args?: unknown): "read" | "effect" | "protected" {
  const name = bare(tool);
  const low = name.toLowerCase().replace(/-/g, "_");
  if (name === TOOL || NEVER_BLOCKED.has(name) || MEMORY_READS.has(name) || HOUSEKEEPING.has(low) || NATIVE_READS.has(tool.toLowerCase())) return "read";
  if (PROTECTED_TOOLS.some((t) => low.includes(t))) return "protected";
  if (SHELLS.some((sh) => low === sh || low.endsWith("_" + sh))) {
    const cmd = args && typeof args === "object" ? (args as any).command : args;
    if (typeof cmd !== "string") return "effect";
    if (isProtectedCommand(cmd)) return "protected";
    return isReadCommand(cmd) ? "read" : "effect";
  }
  return "effect";
}

export const TEMPLATE =
  'assess_foresight({risk: "routine", predictions: [{claim: "<what this work will make true>", observable: "<the command or check that shows it>", disconfirmed_if: "<what would show it false>"}], no_hazard_because: "<why nothing feasible here is unacceptable>"})';
export const PROTECTED_TEMPLATE =
  'assess_foresight({risk: "protected", horizon: "<when it falls due>", constraints: [{id: "c1", statement: "<a fact you rely on>", evidence: "<how you know: a command, a run id, a file>"}], foresight: [{trajectory: "<what could follow>", consequence: "<what it causes>"}], hazards: [{trajectory: "<feasible but unacceptable>", prevention: "<what stops it>", recovery: "<how it is undone>"}], predictions: [{claim, observable, disconfirmed_if}]})';

export function admit(plan: Plan | undefined, receipt: Receipt | undefined, tool: string, args?: unknown):
  { ok: true; class: string } | { ok: false; class: string; reason: string } {
  const kind = classify(tool, args);
  if (kind === "read") return { ok: true, class: kind };
  if (!plan) return { ok: true, class: kind };
  const tmpl = kind === "protected" ? PROTECTED_TEMPLATE : TEMPLATE;
  if (!receipt) {
    return { ok: false, class: kind, reason: `No anticipatory assessment for this plan, so ${tool} (${kind}) is refused (idp#8414: Foresight and Negative Foresight before material work). One call: ${tmpl}` };
  }
  if (receipt.policy !== POLICY) {
    return { ok: false, class: kind, reason: `The assessment was made under ${receipt.policy}; policy is now ${POLICY}. Re-assess: ${tmpl}` };
  }
  if (receipt.bound !== planBinding(plan)) {
    return { ok: false, class: kind, reason: `The plan changed (goal, sub-goals or instruction) since the assessment, so it is stale (I6) and ${tool} is refused. Re-assess the plan you now hold: ${tmpl}` };
  }
  if (kind === "protected" && receipt.risk !== "protected") {
    return { ok: false, class: kind, reason: `${tool} is a protected effect (it leaves the machine or cannot be undone) and the assessment is only ${receipt.risk}. Assess it as protected: ${PROTECTED_TEMPLATE}` };
  }
  return { ok: true, class: kind };
}

/** (plan, receipt) after an ordered stream of [tool, args] calls; refused calls change nothing. */
export function replay(events: Array<[string, unknown]>): { plan?: Plan; receipt?: Receipt } {
  let plan: Plan | undefined;
  let receipt: Receipt | undefined;
  for (const [tool, args] of events) {
    const name = bare(tool);
    if (name === TOOL) {
      const r = validate(args, plan, receipt);
      if (r.ok) receipt = r.receipt;
    } else if ((PLAN_TOOLS as readonly string[]).includes(name)) {
      const r = apply(plan, tool, args);
      if (r.ok) plan = r.plan;
    }
  }
  return { plan, receipt };
}
