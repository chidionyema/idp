// Mandatory pre-PR certification contract. Runs from trusted main before any write credential.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {pathToFileURL} from "node:url";
const hash=s=>createHash("sha256").update(s).digest("hex");
const nonempty=s=>typeof s==="string"&&s.trim().length>=8&&s.length<=1000;
const pathOK=p=>typeof p==="string"&&/^[a-zA-Z0-9_.\/-]+$/.test(p)&&!p.startsWith("/")&&!p.split("/").some(x=>!x||x==="."||x==="..");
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
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{cli()}catch(e){console.error(e.message);process.exitCode=1}}
