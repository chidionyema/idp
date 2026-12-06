// Existing release workflows use this selector after their concurrency lock is acquired.
// The latest main revision subsumes queued compatible push obligations. Never select an
// unrelated revision, or execute a newer workflow definition using an older runner plan.
import { pathToFileURL } from "node:url";
import { releaseForecast } from "../src/queue-learning.mjs";

const valid = x => typeof x === "string" && /^[0-9a-f]{40}$/.test(x);
export async function selectRelease({trigger, main, deployed, compare, workflowUnchanged}) {
  if (!valid(trigger) || !valid(main)) throw Error("invalid release identity");
  if (trigger !== main && !["ahead","identical"].includes(await compare(trigger, main)))
    throw Error("trigger is not an ancestor of main");
  if (!(await workflowUnchanged(trigger, main)))
    throw Error("workflow definition changed; its own release must run");
  if (valid(deployed) && deployed !== main && !["ahead","identical"].includes(await compare(deployed, main)))
    throw Error("release would overwrite a newer or unrelated deployment");
  return main;
}

async function cli() {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_SHA: trigger,
    RELEASE_WORKFLOW: workflow, RELEASE_HEALTH: health, RELEASE_HEALTH_SHA: field,
    RELEASE_PHASE: phase, RELEASE_SHA: selected } = process.env;
  if (!token || !repo || !workflow || !health || !field) throw Error("release inputs missing");
  const get = async path => {
    const r = await fetch("https://api.github.com/repos/"+repo+path, {
      headers: {authorization:"Bearer "+token, accept:"application/vnd.github+json"},
      signal: AbortSignal.timeout(15000)
    });
    if (!r.ok) throw Error("release GitHub read HTTP "+r.status);
    return r.json();
  };
  const compare = async (a,b) => (await get("/compare/"+a+"..."+b)).status;
  let deployed;
  try {
    const r = await fetch(health,{signal:AbortSignal.timeout(15000)});
    if (r.ok) deployed = (await r.json())[field];
  } catch { /* recovery from current main only */ }
  const main = (await get("/branches/main")).commit.sha;
  if (phase === "predeploy") {
    if (!valid(selected) || (selected !== main && !["ahead","identical"].includes(await compare(selected, main))))
      throw Error("selected revision no longer belongs to main");
    if (valid(deployed) && deployed !== selected && !["ahead","identical"].includes(await compare(deployed, selected)))
      throw Error("newer or unrelated live deployment refuses overwrite");
    if (!valid(deployed) && selected !== main) throw Error("blind live identity; reselect current main");
    console.log("release ordering confirmed "+selected);
    return;
  }
  const sha = await selectRelease({trigger, main, deployed, compare, workflowUnchanged:async(a,b)=>{
    if (a===b) return true;
    const [x,y] = await Promise.all([get("/contents/"+workflow+"?ref="+a),get("/contents/"+workflow+"?ref="+b)]);
    return valid(x.sha) && x.sha===y.sha;
  }});
  // Read-only forecast, bounded to one API page. An unavailable Actions scope is unknown.
  // stderr preserves the stdout exact-SHA contract of the existing release workflows.
  try {
    const name=workflow.split("/").at(-1);
    const history=await get("/actions/workflows/"+encodeURIComponent(name)+"/runs?branch=main&per_page=100");
    const forecast=releaseForecast(history.workflow_runs,{workflow,now:Date.now(),
      currentRunId:Number(process.env.GITHUB_RUN_ID),event:process.env.GITHUB_EVENT_NAME});
    console.error("ferrari release "+JSON.stringify(forecast));
  } catch {
    console.error("ferrari release "+JSON.stringify({state:"unknown",reason:"workflow history unavailable"}));
  }
  console.log(sha);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  cli().catch(e=>{console.error(e.message);process.exitCode=1;});
