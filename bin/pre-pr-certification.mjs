// Mandatory pre-PR certification contract. Runs from trusted main before any write credential.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
const hash=s=>createHash("sha256").update(s).digest("hex");
const nonempty=s=>typeof s==="string"&&s.trim().length>=8&&s.length<=1000;
const pathOK=p=>typeof p==="string"&&/^[a-zA-Z0-9_.\/-]+$/.test(p)&&!p.startsWith("/")&&!p.split("/").some(x=>!x||x==="."||x==="..");
// Trusted data-only proof profiles; no model-selected shell or test code in the publisher.
export function sandboxPlan(scope, scopeDigest, agent, issue, run) {
  if (!scope || !/^[a-f0-9]{40}$/.test(scope.base) || !/^[a-f0-9]{64}$/.test(scopeDigest) || !/^[a-f0-9]{64}$/.test(scope.policy_sha256) || !Array.isArray(scope.paths) || !scope.paths.length || new Set(scope.paths).size !== scope.paths.length || !["auto","gemini","pi","claude-code"].includes(agent) || !/^[1-9]\d*$/.test(issue) || !/^[1-9]\d*$/.test(run)) throw Error("SANDBOX_CERTIFICATION_INPUT_INVALID");
  const profiles = [
    { paths: ["catalog/capability-retirements.json","catalog/estate-capability-registry.json"], test: "tests/test_capabilities_are_conserved.py", extra: " && bin/registry-gate", requirement: "Every removed capability has an honest append-only record and a live successor for consolidation; the registry equals its generator.", negative: "An unrecorded removed capability, missing successor or stale registry must fail.", production: "Independently read the landed registry and its exact revision; check the registry gate and live registry projection." },
    { paths: ["docs/scheduling/CLOCKS.md"], test: "tests/test_estate_clocks.py", extra: "", requirement: "The committed clocks page exactly equals the canonical generator output.", negative: "A stale clock page or missing clock must fail.", production: "Read the landed clocks page at its exact revision and compare it to the canonical generator." }
  ];
  const p = profiles.find(x => scope.paths.every(path => x.paths.includes(path)));
  if (!p) throw Error("SANDBOX_CERTIFICATION_PROFILE_UNAVAILABLE");
  return {version:1,agent,claim:`#${issue}`,session:`sandbox-${run}`,scope_sha256:scopeDigest,source_base:scope.base,proof_command:`python3 -m pytest -q -o addopts= ${p.test}${p.extra}`,verifier:"Optimus",incremental_cost_pence:0,acceptance:[{id:"data-conservation",requirement:p.requirement,test_file:p.test,negative_case:p.negative,production_observation:p.production}],recovery:"Retain the sealed patch and admission receipt; reconcile against current main and rerun the exact trusted proof."};
}
export function validateCertification(commits,command,exists){
 if(!Array.isArray(commits)||!commits.length||commits.length>512||!nonempty(command))throw Error("CERTIFICATION_SCOPE_OR_COMMAND_INVALID");
 const contributors=new Set(),plans=new Map(),sessions=new Set();
 for(const c of commits){
  if(!/^[a-f0-9]{40}$/.test(c.sha))throw Error("CERTIFICATION_COMMIT_INVALID");
  const lines=c.message.split(/\r?\n/);
  const field=k=>lines.filter(l=>l.startsWith(k+": ")).map(l=>l.slice(k.length+2).trim());
  const agents=field("Agent"),claims=field("Claim");
  if(agents.length!==1||claims.length!==1||!agents[0]||! /^(?:[\w.-]+\/[\w.-]+)?#[1-9]\d*$/.test(claims[0]))throw Error("CERTIFICATION_CONTRIBUTOR_UNBOUND "+c.sha);
  const key=JSON.stringify([agents[0],claims[0]]);contributors.add(key);
  const declarations=field("Certification-Plan");
  if(declarations.length>1)throw Error("CERTIFICATION_PLAN_AMBIGUOUS "+c.sha);
  if(!declarations.length)continue;
  let p;try{p=JSON.parse(declarations[0])}catch{throw Error("CERTIFICATION_PLAN_INVALID_JSON "+c.sha)}
  if(!p||p.version!==1||p.agent!==agents[0]||p.claim!==claims[0]||typeof p.session!=="string"||!/^[a-zA-Z0-9_-]{8,128}$/.test(p.session)||p.proof_command!==command||p.verifier!=="Optimus"||p.incremental_cost_pence!==0||!Array.isArray(p.acceptance)||p.acceptance.length<1||p.acceptance.length>128||!nonempty(p.recovery))throw Error("CERTIFICATION_PLAN_INVALID "+c.sha);
  const ids=new Set();
  for(const x of p.acceptance){
   if(!x||typeof x.id!=="string"||!/^[a-zA-Z0-9_-]{1,96}$/.test(x.id)||ids.has(x.id)||!nonempty(x.requirement)||!pathOK(x.test_file)||!exists(x.test_file)||!nonempty(x.negative_case)||!nonempty(x.production_observation))throw Error("CERTIFICATION_ACCEPTANCE_INVALID "+c.sha);
   ids.add(x.id);
  }
  const sessionKey=JSON.stringify([key,p.session]);
  plans.set(sessionKey,{session:p.session,agent:p.agent,claim:p.claim,plan_sha256:hash(JSON.stringify(p)),source_commit:c.sha,acceptance_count:p.acceptance.length});sessions.add(key);
 }
 for(const key of contributors)if(!sessions.has(key))throw Error("CERTIFICATION_PLAN_REQUIRED "+key);
 return [...plans.values()].sort((a,b)=>a.session.localeCompare(b.session)||a.agent.localeCompare(b.agent)||a.claim.localeCompare(b.claim));
}

// Verify the submission run using GitHub's own workflow and job records, not PR prose.
export async function verifySubmissionReceipt({repo,head,body,read,branch}){
 if(!/^[\w.-]+\/[\w.-]+$/.test(repo)||!/^[a-f0-9]{40}$/.test(head))return false;
 const blocks=[...String(body??"").matchAll(/^BDD-PROOF\r?\n([\s\S]*?)^END-BDD-PROOF\s*$/gm)];
 if(blocks.length!==1)return false;
 const block=blocks[0][1],values=k=>block.split(/\r?\n/).filter(x=>x.startsWith(k+": ")).map(x=>x.slice(k.length+2));
 const heads=values("head"),digests=values("certification-plan-sha256"),producers=values("produced-by");
 if(heads.length!==1||heads[0]!==head||digests.length!==1||!/^[a-f0-9]{64}$/.test(digests[0])||producers.length!==1)return false;
 const prefix="submit-gate run https://github.com/"+repo+"/actions/runs/";
 if(!producers[0].startsWith(prefix))return false;
 const id=producers[0].slice(prefix.length);
 if(!/^[1-9]\d{0,19}$/.test(id))return false;
 const run=await read("/actions/runs/"+id);
 if(String(run?.id)!==id||run.head_sha!==head||run.event!=="push"||run.status!=="completed"||run.conclusion!=="success"||run.path!==".github/workflows/submit-gate.yml"||!String(run.head_branch??"").startsWith("submit/")||run.head_repository?.full_name!==repo)return false;
 // The successful run must have executed the trusted policy, not a lookalike
 // candidate workflow with the same step names. The caller may not select its own lane.
 if(branch!==undefined&&(!branch.startsWith("lane/")||run.head_branch!=="submit/"+branch.slice(5)))return false;
 const workflow="/contents/.github/workflows/submit-gate.yml?ref=";
 const [candidatePolicy,trustedPolicy]=await Promise.all([read(workflow+head),read(workflow+"main")]);
 if(!/^[a-f0-9]{40}$/.test(trustedPolicy?.sha??"")||candidatePolicy?.sha!==trustedPolicy.sha)return false;
 const jobs=await read("/actions/runs/"+id+"/jobs?filter=latest&per_page=100");
 if(!Array.isArray(jobs?.jobs)||jobs.total_count!==jobs.jobs.length)return false;
 const matches=jobs.jobs.filter(j=>j.name==="promote"&&String(j.run_id)===id&&j.head_sha===head&&j.conclusion==="success");
 if(matches.length!==1||!Array.isArray(matches[0].steps))return false;
 return ["Validate mandatory session certification","Run the head's declared proof on this exact commit","Publish proof and promote the lane's pull request"].every(name=>matches[0].steps.filter(s=>s.name===name&&s.status==="completed"&&s.conclusion==="success").length===1);
}
async function verifyLive(repo,number,head){
 if(!/^[1-9]\d*$/.test(number??"")||!/^[\w.-]+\/[\w.-]+$/.test(repo??"")||!/^[a-f0-9]{40}$/.test(head??""))throw Error("CERTIFICATION_RECEIPT_INPUT_INVALID");
 const read=async path=>JSON.parse(execFileSync("gh",["api","repos/"+repo+path],{encoding:"utf8",timeout:20000,maxBuffer:4*1024*1024}));
 const pr=await read("/pulls/"+number);
 if(pr.head?.sha!==head||pr.base?.ref!=="main"||pr.state!=="open")throw Error("CERTIFICATION_PR_IDENTITY_MOVED");
 // GitHub-authenticated dependency bot is not an engineering session.
 if(pr.user?.login==="dependabot[bot]")return true;
 return verifySubmissionReceipt({repo,head,body:pr.body,read,branch:pr.head?.ref??""});
}

function cli(){
 const [head,base,command]=process.argv.slice(2);
 if(!/^[a-f0-9]{40}$/.test(head??"")||!base||!command)throw Error("CERTIFICATION_INPUT_INVALID");
 const git=(...args)=>execFileSync("git",args,{encoding:"utf8",timeout:15000,maxBuffer:4*1024*1024}).trim();
 if(git("rev-parse",head+"^{commit}")!==head)throw Error("CERTIFICATION_HEAD_MISMATCH");
 const ids=git("rev-list","--reverse","--no-merges",base+".."+head).split("\n").filter(Boolean);
 if(ids.length>512)throw Error("CERTIFICATION_SCOPE_LIMIT");
 const commits=ids.map(sha=>({sha,message:git("show","-s","--format=%B",sha)}));
 const plans=validateCertification(commits,command,p=>{try{return git("cat-file","-t",head+":"+p)==="blob"}catch{return false}});
 const result={version:1,head,tree:git("rev-parse",head+"^{tree}"),base:git("merge-base",base,head),command_sha256:hash(command),plans,production_status:"PENDING_INDEPENDENT_EVIDENCE"};
 console.log(hash(JSON.stringify(result)));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{if(process.argv[2]==="--sandbox-plan"){const raw=readFileSync(process.argv[3]);const scope=JSON.parse(raw);const p=sandboxPlan(scope,hash(raw),process.argv[4],process.argv[5],process.argv[6]);validateCertification([{sha:scope.base,message:`Agent: ${p.agent}\nClaim: ${p.claim}\nCertification-Plan: ${JSON.stringify(p)}`}],p.proof_command,f=>{try{return execFileSync("git",["cat-file","-t",scope.base+":"+f],{encoding:"utf8"}).trim()==="blob"}catch{return false}});console.log(JSON.stringify(p));}else if(process.argv[2]==="--verify-pr"){if(!await verifyLive(process.argv[3],process.argv[4],process.argv[5]))throw Error("CERTIFICATION_RECEIPT_NOT_VERIFIED");console.log("ok exact-head independent submission receipt");}else cli()}catch(e){console.error(e.message);process.exitCode=1}}
