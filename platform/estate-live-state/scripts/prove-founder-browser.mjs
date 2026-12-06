// Real Chrome acceptance on the production release runner, through the existing read session.
// No raw read token enters browser arguments, URLs, logs, or page JavaScript.
import {spawn} from "node:child_process";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {existsSync} from "node:fs";
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=20000){const deadline=Date.now()+ms;let last;while(Date.now()<deadline){try{const v=await fn();if(v)return v;}catch(e){last=e;}await sleep(200);}throw Error("browser condition timeout"+(last?": "+last.message:""));}
export async function proveFounderBrowser({base,token}){
 const dir=await mkdtemp(join(tmpdir(),"founder-browser-"));let child,ws;const results=[];
 const fail=error=>({ok:false,error,results});
 try{
  const executable=[process.env.CHROME_BIN,"/usr/bin/google-chrome","/usr/bin/chromium","/usr/bin/chromium-browser"].find(x=>x&&existsSync(x));
  if(!executable)return fail("BLIND: Chrome not installed on production verifier");
  const auth=await fetch(base+"/auth/session",{method:"POST",headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(15000)});
  if(!auth.ok)return fail("read session refused HTTP "+auth.status);
  const cookie=auth.headers.get("set-cookie")?.match(/(?:^|,\s*)aei_session=([^;]+)/)?.[1];if(!cookie)return fail("session cookie missing");
  child=spawn(executable,["--headless=new","--no-sandbox","--disable-dev-shm-usage","--no-first-run","--no-default-browser-check","--remote-debugging-port=0","--user-data-dir="+dir,"about:blank"],{stdio:"ignore"});
  child.on("error",()=>{});
  const port=await until(async()=>Number((await readFile(join(dir,"DevToolsActivePort"),"utf8")).split("\n")[0]));
  const tabs=await (await fetch("http://127.0.0.1:"+port+"/json/list")).json();
  const tab=tabs.find(x=>x.type==="page");if(!tab)throw Error("browser target absent");
  ws=new WebSocket(tab.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=()=>reject(Error("CDP connection refused"));});
  let id=0;const pending=new Map();const runtimeErrors=[];
  ws.onmessage=e=>{const j=JSON.parse(e.data);if(j.id){const p=pending.get(j.id);if(p){pending.delete(j.id);j.error?p.reject(Error(j.error.message)):p.resolve(j.result);}}else if(j.method==="Runtime.exceptionThrown")runtimeErrors.push(j.params.exceptionDetails.text);};
  function cdp(method,params={}){return new Promise((resolve,reject)=>{const i=++id;pending.set(i,{resolve,reject});ws.send(JSON.stringify({id:i,method,params}));setTimeout(()=>{if(pending.delete(i))reject(Error("CDP timeout "+method));},15000).unref();});}
  async function ev(expression){const r=await cdp("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error("page script evaluation failed");return r.result.value;}
  await cdp("Page.enable");await cdp("Runtime.enable");await cdp("Network.enable");
  const set=await cdp("Network.setCookie",{name:"aei_session",value:cookie,url:base+"/",secure:true,httpOnly:true,sameSite:"Strict",path:"/"});if(!set.success)throw Error("browser session refused");
  const dims=[[390,844],[768,1024],[1440,900]];
  for(const [w,h] of dims)for(const theme of ["dark","light"]){
   await cdp("Emulation.setDeviceMetricsOverride",{width:w,height:h,deviceScaleFactor:1,mobile:false});
   await cdp("Page.navigate",{url:base+"/"});
   await until(()=>ev('document.readyState==="complete"&&!!document.getElementById("homeIssueStatus")&&!document.getElementById("appWorkspace").classList.contains("hidden")&&!document.getElementById("homeView").classList.contains("hidden")&&/^Observed/.test(document.getElementById("homeIssueStatus").textContent)'));
   await ev('document.documentElement.dataset.theme="'+theme+'";localStorage.setItem("aei_edge_theme","'+theme+'")');
   await sleep(300);
   const home=await ev('(()=>{const box=s=>document.querySelector(s).getBoundingClientRect();const h=box("#homeView"),head=box(".hud-top"),dock=box(".voice-stage");return {width:innerWidth,overflow:document.documentElement.scrollWidth>innerWidth+1||document.querySelector("#homeView").scrollWidth>document.querySelector("#homeView").clientWidth+1,overlap:h.top<head.bottom-1||h.bottom>dock.top+1,classes:document.getElementById("homeClassTotal").textContent,theme:document.documentElement.dataset.theme}})()');
   if(home.overflow||home.overlap||!/^\d+$/.test(home.classes)||home.theme!==theme)throw Error("home geometry/data failed "+JSON.stringify({w,h,theme,home}));
   await cdp("Page.navigate",{url:base+"/issue-audit"});
   await until(()=>ev('document.readyState==="complete"&&!!document.getElementById("mClasses")&&/^\\d+$/.test(document.getElementById("mClasses").textContent)&&document.querySelectorAll("#classRows tr").length>0'));
   const issue=await ev('(()=>{const root=document.documentElement;const n=document.querySelectorAll("#classRows tr").length;const next=document.getElementById("classNext");const first=document.querySelector("#classRows tr").textContent;if(!next.disabled){next.click();if(first===document.querySelector("#classRows tr").textContent)throw Error("class pagination did not advance");}document.querySelector("[data-tab=history]").click();const history=!document.getElementById("history").hidden;document.querySelector("[data-tab=issues]").click();const issues=!document.getElementById("issues").hidden;return {overflow:root.scrollWidth>innerWidth+1,classes:document.getElementById("mClasses").textContent,theme:root.dataset.theme,history,issues,rows:n}})()');
   if(issue.overflow||issue.classes!==home.classes||issue.theme!==theme||!issue.history||!issue.issues||issue.rows>25)throw Error("issue layout/navigation failed "+JSON.stringify({w,h,theme,issue}));
   results.push({width:w,height:h,theme,home:"PASS",issue:"PASS",classes:Number(issue.classes)});
  }
  if(runtimeErrors.length)throw Error("uncaught browser exceptions: "+runtimeErrors.length);
  return {ok:true,results};
 }catch(e){return fail(String(e?.message??e));}
 finally{try{ws?.close();}catch{}if(child){child.kill("SIGTERM");await Promise.race([new Promise(r=>child.once("exit",r)),sleep(1000)]);}await rm(dir,{recursive:true,force:true}).catch(()=>{});}
}
