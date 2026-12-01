// pi-plan-lock -- every pi agent declares a goal and sub-goals, or it runs nothing.
//
// Ticket: idp#6675. Before this file: the PRM + budget governor graded every pi session and
// printed "goal=(none declared) subgoals=[none]" because pi had NO declare_plan tool, so the
// plan could not be declared by anyone. pi-governance (report-only, one laptop, not in git) then
// showed that FAIL after the fact. The grader (bin/budget_governor.py, bin/trajectory_lock.py)
// already reads pi's transcript shape; the missing half was a tool to call and a refusal to make
// the call unavoidable. This is that half. It does not replace the grader: the declare_plan call
// lands in the transcript, and the grader then finds the goal it was blind to.
//
// The contract (plan.ts): declare_plan -> add_bdd -> address_edgecases + address_2nd_order_effects
// -> complete_goal, per sub-goal. revise_plan is the escape hatch when the work changes.
//
// ENFORCES at tool_call (the only point pi lets an extension refuse). Opt-out for a human-driven
// session: ESTATE_PLAN_LOCK=off. Fail-open on its own errors (R38: a fence a correct machine
// cannot satisfy is an outage), loudly.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { MAX_RESULT_CHARS, apply, authorize, capText, type Plan } from "./plan.ts";
import { admit, validate, TOOL as FORESIGHT_TOOL, type Receipt } from "./foresight.ts";

const SPILL_DIR = path.join(homedir(), ".pi", "agent", "state", "overflow");
// THE DURABLE PLAN LEDGER (idp#7518). The plan in this process is the enforcement copy; this is
// the durable one, in the same JSONL shape platform/estate/memory/plan.py replays, so the estate's
// door (mcp/plugins/estate_executor.py) reads the SAME plan this session declared -- and the
// founder can see a declaration after the session that made it is gone.
const LEDGER_DIR = path.join(homedir(), ".estate", "plans");
const off = () => process.env.ESTATE_PLAN_LOCK === "off";
const say = (text: string, details: object = {}) => ({ content: [{ type: "text" as const, text }], details });

const goalId = Type.String({ description: "The sub-goal id from your plan, e.g. goal_1." });
const planShape = Type.Object({
  goal: Type.String({ description: "What 'done' looks like for this task, one sentence." }),
  subgoals: Type.Array(
    Type.Object({
      id: Type.String({ description: "Short unique id, e.g. goal_1" }),
      text: Type.String({ description: "One verifiable step." }),
    }),
    { description: "At least one. Each needs add_bdd before work starts on it." },
  ),
});
const items = (what: string) =>
  Type.Array(Type.String(), { description: `At least one ${what}. "none, because <reason>" counts; an empty list does not.` });

const TOOLS = [
  {
    name: "declare_plan",
    label: "Declare Plan",
    description:
      "Declare the goal and sub-goals for this task. REQUIRED before any other tool: nothing else runs until a plan exists. Call it once, first.",
    promptSnippet: "Declare a goal and sub-goals before doing anything else",
    promptGuidelines: [
      "Call declare_plan first in every task; every other tool is refused until you do.",
      "For each sub-goal, in order: add_bdd before any work on it; address_edgecases and address_2nd_order_effects once the behaviour is pinned down; complete_goal only after all three, with proof.",
    ],
    parameters: planShape,
  },
  {
    name: "revise_plan",
    label: "Revise Plan",
    description:
      "Replace the current plan when the work has changed. Sub-goals that keep their id keep their recorded BDD, edge cases, effects and done state.",
    promptSnippet: "Replace the plan when the work changes",
    parameters: planShape,
  },
  {
    name: "add_bdd",
    label: "Add BDD Scenario",
    description:
      "Pin down the behaviour of one sub-goal as Given/When/Then BEFORE any work on it. Work tools stay refused until the active sub-goal has a scenario.",
    promptSnippet: "Write the Given/When/Then for a sub-goal before building it",
    parameters: Type.Object({
      goal_id: goalId,
      given: Type.String({ description: "The starting state." }),
      when: Type.String({ description: "The action." }),
      then: Type.String({ description: "The observable result that proves it works." }),
    }),
  },
  {
    name: "address_edgecases",
    label: "Address Edge Cases",
    description: "Record the edge cases of a sub-goal's BDD scenario and how each is handled. Needs add_bdd first; needed before complete_goal.",
    promptSnippet: "Record a sub-goal's edge cases",
    parameters: Type.Object({ goal_id: goalId, edgecases: items("edge case and how it is handled") }),
  },
  {
    name: "address_2nd_order_effects",
    label: "Address 2nd-Order Effects",
    description:
      "Record the knock-on effects of a sub-goal on the rest of the system (callers, other runtimes, cost, ops). Needs add_bdd first; needed before complete_goal.",
    promptSnippet: "Record a sub-goal's second-order effects",
    parameters: Type.Object({ goal_id: goalId, effects: items("second-order effect and what was done about it") }),
  },
  {
    name: "complete_goal",
    label: "Complete Goal",
    description:
      "Mark one sub-goal done, after you have proven it (a command and its output, not a belief). Refused until add_bdd, address_edgecases and address_2nd_order_effects are recorded for it.",
    promptSnippet: "Check off a proven sub-goal",
    parameters: Type.Object({ goal_id: goalId }),
  },
];

// The anticipatory assessment (idp#8414, #8835; foresight.ts). Loose shapes on purpose: the
// contract validates every field and names what is missing, so the schema only has to carry it.
const loose = Type.Array(Type.Record(Type.String(), Type.Any()));
const FORESIGHT = {
  name: FORESIGHT_TOOL,
  label: "Assess Foresight",
  description:
    "Foresight and Negative Foresight before material work: required before any effect (an edit, a non-read command), and at risk=protected before a protected one (push, PR, deploy, destructive delete, write API). Excluded paths cite EVIDENCED constraints (an assumption is not evidence: unknown goes in `uncertain`); feasible-but-unacceptable outcomes go in `hazards` with prevention and recovery; at least one falsifiable prediction. Revising the plan makes it stale: assess again.",
  promptSnippet: "Assess foresight (risk, predictions, hazards) before effects",
  parameters: Type.Object({
    risk: Type.String({ description: "routine | material | protected" }),
    horizon: Type.Optional(Type.String()),
    constraints: Type.Optional(loose),
    assumptions: Type.Optional(loose),
    foresight: Type.Optional(loose),
    excluded: Type.Optional(loose),
    hazards: Type.Optional(loose),
    uncertain: Type.Optional(loose),
    predictions: loose,
    no_hazard_because: Type.Optional(Type.String()),
  }),
};

export default function (pi: ExtensionAPI) {
  let plan: Plan | undefined;
  let receipt: Receipt | undefined;
  // The session id is what ties this session's declarations to the estate's door. It is stamped
  // into the environment, so the executor door the MCP server talks to knows whose session is
  // asking -- and therefore whether a plan exists before work is done.
  let sessionId = "";

  // A new or resumed session starts unplanned: the plan lives in this process, and a resumed agent
  // re-declaring is one call, where a stale plan from another task would be silent drift.
  pi.on("session_start", async () => {
    plan = undefined;
    receipt = undefined;
    sessionId = `pi-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    process.env.ESTATE_SESSION_ID = sessionId;
    // The pointer that binds this session to THIS process. The estate's door runs in the MCP
    // server underneath pi, so it resolves the caller's session by reading the pointer of its
    // parent process -- it never has to take the caller's word for who it is (idp#7518).
    try {
      mkdirSync(LEDGER_DIR, { recursive: true });
      writeFileSync(
        path.join(LEDGER_DIR, `session-${process.pid}.json`),
        JSON.stringify({ session_id: sessionId, at: Date.now() / 1000 }),
      );
    } catch {
      // A pointer that cannot be written costs the door its identity, not the agent its plan:
      // the in-process gate still refuses work without a declaration, and the door records the
      // work it could not attribute.
    }
    // The session's own ledger. Its EXISTENCE is how the estate's door knows this session's
    // adapter is live: a session with a ledger and no plan is refused at the door; a session
    // without one (an adapter that is not installed yet) is allowed and recorded, because a
    // fence a correct machine cannot satisfy is an outage, not a gate.
    try {
      mkdirSync(LEDGER_DIR, { recursive: true });
      appendFileSync(
        path.join(LEDGER_DIR, `${sessionId}.jsonl`),
        `${JSON.stringify({
          at: Date.now() / 1000,
          session: sessionId,
          tool: "session_start",
          args: {},
        })}\n`,
      );
    } catch {
      // The ledger is the door's view of this session. Without it the door cannot enforce
      // here; the in-process gate still refuses undeclared work.
    }
  });

  const ledgerAppend = (tool: string, args: unknown) => {
    try {
      mkdirSync(LEDGER_DIR, { recursive: true });
      const line = JSON.stringify({
        at: Date.now() / 1000,
        session: sessionId,
        tool,
        args: (args ?? {}) as object,
      });
      appendFileSync(path.join(LEDGER_DIR, `${sessionId}.jsonl`), `${line}\n`);
    } catch {
      // A ledger that cannot be written must not stop the agent from working: the in-process
      // gate is still there. The door then sees no plan and refuses -- loudly, and by name.
    }
  };

  for (const t of TOOLS) {
    pi.registerTool({
      ...t,
      async execute(_id: string, params: unknown) {
        const r = apply(plan, t.name, params);
        if (!r.ok) return say(`Refused: ${r.reason}`, { refused: true });
        plan = r.plan;
        ledgerAppend(t.name, params);
        return say(r.message, { plan });
      },
    });
  }

  pi.registerTool({
    ...FORESIGHT,
    async execute(_id: string, params: unknown) {
      const r = validate(params, plan, receipt);
      if (!r.ok) return say(`Refused: ${r.reason}`, { refused: true });
      receipt = r.receipt;
      ledgerAppend(FORESIGHT_TOOL, params);
      return say(`Assessment recorded (${r.receipt.risk}, ${String(r.receipt.digest).slice(0, 12)}).`, { receipt });
    },
  });

  pi.on("tool_call", async (event: any, ctx: any) => {
    if (off()) return undefined;
    try {
      const name = event?.toolName ?? event?.name;
      if (typeof name !== "string") return undefined;
      const v = authorize(name, plan);
      if (v.ok) {
        // The plan admits the work; the assessment clause admits the effect (idp#8414).
        const f = admit(plan, receipt, name, event?.input);
        if (f.ok) return undefined;
        ctx?.ui?.notify?.(`pi-plan-lock refused ${name}: no fresh assessment`, "warning");
        return { block: true, reason: f.reason };
      }
      ctx?.ui?.notify?.(`pi-plan-lock refused ${name}`, "warning");
      return { block: true, reason: v.reason };
    } catch (e) {
      ctx?.ui?.notify?.(`pi-plan-lock failed open: ${String(e)}`, "warning");
      return undefined;
    }
  });

  pi.on("tool_result", async (event: any) => {
    try {
      const parts = Array.isArray(event?.content) ? event.content : [];
      const total = parts.reduce((n: number, p: any) => n + (p?.type === "text" ? String(p.text ?? "").length : 0), 0);
      if (total <= MAX_RESULT_CHARS) return undefined;
      const joined = parts.filter((p: any) => p?.type === "text").map((p: any) => String(p.text)).join("\n");
      let spill: string | null = null;
      try {
        mkdirSync(SPILL_DIR, { recursive: true });
        spill = path.join(SPILL_DIR, `${Date.now()}-${String(event?.toolName ?? "tool").replace(/\W/g, "_")}.txt`);
        writeFileSync(spill, joined);
      } catch {
        spill = null;
      }
      const capped = capText(joined, spill);
      const rest = parts.filter((p: any) => p?.type !== "text");
      return { content: [{ type: "text", text: capped.text }, ...rest], details: { ...(event?.details ?? {}), planLockCapped: true, spill } };
    } catch {
      return undefined; // fail open: the original result passes through
    }
  });
}
