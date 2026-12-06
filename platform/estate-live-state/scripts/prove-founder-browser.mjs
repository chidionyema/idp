// Real Chrome acceptance on the production release runner, through the existing read session.
// No raw read token enters browser arguments, URLs, logs, or page JavaScript.
import {spawn} from "node:child_process";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {existsSync} from "node:fs";
import {createHash} from "node:crypto";
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=20000,check=()=>{}){const deadline=Date.now()+ms;let last;while(Date.now()<deadline){check();try{const v=await fn();if(v){check();return v;}}catch(e){last=e;}await sleep(200);}check();throw Error("browser condition timeout"+(last?": "+last.message:""));}
export function browserException(details){
 const type=details?.exception?.className;
 const name=typeof type==="string"&&/^[A-Za-z]{1,40}Error$/.test(type)?type:"RuntimeError";
 const helper=/\b__name is not defined\b/.test(details?.exception?.description??"")?": __name is not defined":"";
 const line=Number.isSafeInteger(details?.lineNumber)? " at line "+(details.lineNumber+1):"";
 return name+helper+line;
}
export async function proveFounderBrowser({base,token,sessionWitness=null}){
 const dir=await mkdtemp(join(tmpdir(),"founder-browser-"));let child,ws;const results=[];
 let phase="setup";
 const fail=error=>({ok:false,error:phase+": "+error,results});
 const runtimeErrors=[];
 const checkRuntime=()=>{if(runtimeErrors.length)throw Error("browser runtime exception: "+runtimeErrors[0]);};
 const wait=async(name,fn,ms)=>{phase=name;return until(fn,ms,checkRuntime);};
 try{
  const checkRevision=async()=>{
   if(!sessionWitness)return;
   const r=await fetch(base+"/health",{signal:AbortSignal.timeout(15000)});
   if(!r.ok||(await r.json()).commit_sha!==sessionWitness.commit_sha)throw Error("deployed revision differs from session witness");
  };
  if(sessionWitness&&(!/^[a-f0-9]{40}$/.test(sessionWitness.commit_sha??"")||!/^grant-[a-f0-9-]{36}$/.test(sessionWitness.credential_session_id??"")))return fail("invalid session witness");
  await checkRevision();
  const executable=[process.env.CHROME_BIN,"/usr/bin/google-chrome","/usr/bin/chromium","/usr/bin/chromium-browser"].find(x=>x&&existsSync(x));
  if(!executable)return fail("BLIND: Chrome not installed on production verifier");
  const auth=await fetch(base+"/auth/session",{method:"POST",headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(15000)});
  if(!auth.ok)return fail("read session refused HTTP "+auth.status);
  const cookie=auth.headers.get("set-cookie")?.match(/(?:^|,\s*)aei_session=([^;]+)/)?.[1];if(!cookie)return fail("session cookie missing");
  child=spawn(executable,["--headless=new","--no-sandbox","--disable-dev-shm-usage","--no-first-run","--no-default-browser-check","--remote-debugging-port=0","--user-data-dir="+dir,"about:blank"],{stdio:"ignore"});
  child.on("error",()=>{});
  const port=await wait("chrome-devtools",async()=>Number((await readFile(join(dir,"DevToolsActivePort"),"utf8")).split("\n")[0]));
  phase="chrome-target";
  const tabs=await (await fetch("http://127.0.0.1:"+port+"/json/list",{signal:AbortSignal.timeout(15000)})).json();
  const tab=tabs.find(x=>x.type==="page");if(!tab)throw Error("browser target absent");
  ws=new WebSocket(tab.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=()=>reject(Error("CDP connection refused"));});
  let id=0;const pending=new Map();
  ws.onmessage=e=>{const j=JSON.parse(e.data);if(j.id){const p=pending.get(j.id);if(p){pending.delete(j.id);j.error?p.reject(Error(j.error.message)):p.resolve(j.result);}}else if(j.method==="Runtime.exceptionThrown")runtimeErrors.push(browserException(j.params.exceptionDetails));};
  function cdp(method,params={}){return new Promise((resolve,reject)=>{const i=++id;pending.set(i,{resolve,reject});ws.send(JSON.stringify({id:i,method,params}));setTimeout(()=>{if(pending.delete(i))reject(Error("CDP timeout "+method));},15000).unref();});}
  async function ev(expression){const r=await cdp("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error("page script evaluation failed");return r.result.value;}
  await cdp("Page.enable");await cdp("Runtime.enable");await cdp("Network.enable");
  const set=await cdp("Network.setCookie",{name:"aei_session",value:cookie,url:base+"/",secure:true,httpOnly:true,sameSite:"Strict",path:"/"});if(!set.success)throw Error("browser session refused");
  const dims=[[390,844],[768,1024],[1440,900]];
  for(const [w,h] of dims)for(const theme of ["dark","light"]){
   const label=w+"x"+h+"/"+theme;
   phase=label+"/navigate-home";
   await cdp("Emulation.setDeviceMetricsOverride",{width:w,height:h,deviceScaleFactor:1,mobile:false});
   await cdp("Page.navigate",{url:base+"/"});
   if(sessionWitness){
    await wait(label+"/home-session", ()=>ev('document.readyState==="complete"&&!!document.getElementById("homeSessionsOpen")&&!document.getElementById("appWorkspace").classList.contains("hidden")&&!document.getElementById("homeView").classList.contains("hidden")&&/^[0-9]+$/.test(document.getElementById("homeSessionBound").textContent)'));
    await ev('document.documentElement.dataset.theme="'+theme+'";localStorage.setItem("aei_edge_theme","'+theme+'")');
    const home=await ev('(()=>{const h=document.getElementById("homeView"),r=h.getBoundingClientRect(),head=document.querySelector(".hud-top").getBoundingClientRect(),dock=document.querySelector(".voice-stage").getBoundingClientRect();return {revision:document.getElementById("homeDeployedRevision")?.textContent,axes:[...document.querySelectorAll("#home2300Axes [data-axis]")].map(b=>b.dataset.axis),overflow:h.scrollWidth>h.clientWidth+1||document.documentElement.scrollWidth>innerWidth+1,overlap:r.top<head.bottom-1||r.bottom>dock.top+1,certification:document.getElementById("home2300Status")?.textContent}})()');
    if(home.revision!==sessionWitness.commit_sha||home.axes.join(",")!=="Time,Identity,Capability,State,Causality,Authority,Cost"||home.overflow||home.overlap||!home.certification?.includes("certification not established"))throw Error("AEI-2300 home acceptance failed "+JSON.stringify({w,h,theme,home}));
    await ev('document.getElementById("homeSessionsOpen").click()');
    const sid=sessionWitness.credential_session_id;
    const select='(()=>{const row=[...document.querySelectorAll("#sessListBody tr")].find(r=>r.cells[0]?.textContent==='+JSON.stringify(sid)+');if(!row||!row.textContent.includes("CREDENTIAL BOUND"))return false;row.click();return true})()';
    await wait(label+"/session-select", ()=>ev(select));
    await wait(label+"/session-account", ()=>ev('(()=>{try{const a=JSON.parse(document.getElementById("sessAccountRaw").textContent);return a.session_id==='+JSON.stringify(sid)+'&&a.sealed_receipts===2&&a.verified_receipts===2}catch{return false}})()'));
    const account=await ev('(()=>{const a=JSON.parse(document.getElementById("sessAccountRaw").textContent);const root=document.documentElement;return {receipt:a.last_receipt_hash,unknown:document.getElementById("sessAccountMetrics").textContent.match(/UNKNOWN/g)?.length||0,cost:a.cost_micro,tokens:a.token_count,overflow:root.scrollWidth>innerWidth+1,certification:document.getElementById("sessAssurance").textContent,theme:root.dataset.theme}})()');
    if(account.overflow||account.unknown!==2||account.cost!==null||account.tokens!==null||!account.certification.startsWith("UNCERTIFIED")||account.theme!==theme||!account.receipt)throw Error("session account rendering failed "+JSON.stringify({w,h,theme,account}));
    await ev('document.getElementById("sessLineageRead").click()');
    await wait(label+"/session-lineage", ()=>ev('(()=>{try{const x=JSON.parse(document.getElementById("sessLineageRaw").textContent);return !!x.receipt_sha256&&Array.isArray(x.evidence?.links)&&x.evidence.operational_certified===false}catch{return false}})()'),45000);
    results.push({width:w,height:h,theme,home:"PASS",seven_axes:"PASS",revision:home.revision,session:"PASS",account:"PASS",lineage:"PASS",last_receipt_hash:account.receipt});
    continue;
   }
   await wait(label+"/home-intelligence", ()=>ev('document.readyState==="complete"&&!!document.getElementById("homeIssueStatus")&&!document.getElementById("appWorkspace").classList.contains("hidden")&&!document.getElementById("homeView").classList.contains("hidden")&&/^Observed/.test(document.getElementById("homeIssueStatus").textContent)'));
   await ev('document.documentElement.dataset.theme="'+theme+'";localStorage.setItem("aei_edge_theme","'+theme+'")');
   await sleep(300);
   const home=await ev('(()=>{const box=s=>document.querySelector(s).getBoundingClientRect();const h=box("#homeView"),head=box(".hud-top"),dock=box(".voice-stage");return {width:innerWidth,overflow:document.documentElement.scrollWidth>innerWidth+1||document.querySelector("#homeView").scrollWidth>document.querySelector("#homeView").clientWidth+1,overlap:h.top<head.bottom-1||h.bottom>dock.top+1,classes:document.getElementById("homeClassTotal").textContent,theme:document.documentElement.dataset.theme}})()');
   if(home.overflow||home.overlap||!/^\d+$/.test(home.classes)||home.theme!==theme)throw Error("home geometry/data failed "+JSON.stringify({w,h,theme,home}));
   await cdp("Page.navigate",{url:base+"/issue-audit"});
   await wait(label+"/issue-catalogue", ()=>ev('document.readyState==="complete"&&!!document.getElementById("mClasses")&&/^\\d+$/.test(document.getElementById("mClasses").textContent)&&document.querySelectorAll("#classRows tr").length>0'));
   const issue=await ev('(()=>{const root=document.documentElement;const n=document.querySelectorAll("#classRows tr").length;const next=document.getElementById("classNext");const first=document.querySelector("#classRows tr").textContent;if(!next.disabled){next.click();if(first===document.querySelector("#classRows tr").textContent)throw Error("class pagination did not advance");}document.querySelector("[data-tab=history]").click();const history=!document.getElementById("history").hidden;document.querySelector("[data-tab=issues]").click();const issues=!document.getElementById("issues").hidden;return {overflow:root.scrollWidth>innerWidth+1,classes:document.getElementById("mClasses").textContent,theme:root.dataset.theme,history,issues,rows:n}})()');
   if(issue.overflow||issue.classes!==home.classes||issue.theme!==theme||!issue.history||!issue.issues||issue.rows>25)throw Error("issue layout/navigation failed "+JSON.stringify({w,h,theme,issue}));
   results.push({width:w,height:h,theme,home:"PASS",issue:"PASS",classes:Number(issue.classes)});
  }
  if(runtimeErrors.length)throw Error("uncaught browser exceptions: "+runtimeErrors.length);
  await checkRevision();
  return {ok:true,results,...(sessionWitness?{commit_sha:sessionWitness.commit_sha,session_id:sessionWitness.credential_session_id}: {})};
 }catch(e){return fail(String(e?.message??e));}
 finally{try{ws?.close();}catch{}if(child){child.kill("SIGTERM");await Promise.race([new Promise(r=>child.once("exit",r)),sleep(1000)]);}await rm(dir,{recursive:true,force:true}).catch(()=>{});}
}

if(import.meta.url===`file://${process.argv[1]}`&&process.argv.includes("--sessions")){
 const input=JSON.parse(await readFile(process.argv.at(-1),"utf8"));
 if(input.ok!==true)throw Error("successful session witness required");
 const proof=await proveFounderBrowser({base:process.env.LIVE_STATE_URL??"https://live.meridianlabs.cloud",token:process.env.LIVE_STATE_READ_TOKEN??"",sessionWitness:input.summary});
 const result={...proof,source_receipt_sha256:input.receipt_sha256};
 console.log(JSON.stringify({...result,receipt_sha256:createHash("sha256").update(JSON.stringify(result)).digest("hex")}));
 process.exit(proof.ok?0:1);
}
