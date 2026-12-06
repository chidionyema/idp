// Exclusive deployment job must never replace a newer live SHA with a stale queued candidate.
export async function releaseOrder({candidate,main,deployed,compare}){
 const valid=x=>/^[a-f0-9]{40}$/.test(x??"");
 if(!valid(candidate)||!valid(main))return false;
 if(candidate!==main&&!["ahead","identical"].includes(await compare(candidate,main)))return false;
 if(!valid(deployed))return candidate===main; // recovery only from current main when live identity is blind
 return deployed===candidate||["ahead","identical"].includes(await compare(deployed,candidate));
}
if(process.argv[1]&&import.meta.url===new URL("file://"+process.argv[1]).href){
 const token=process.env.GITHUB_TOKEN,repo=process.env.GITHUB_REPOSITORY,candidate=process.env.GITHUB_SHA;
 if(!token||!repo||!candidate)throw Error("release order identity missing");
 const get=async path=>{const r=await fetch("https://api.github.com/repos/"+repo+path,{headers:{authorization:"Bearer "+token,accept:"application/vnd.github+json"},signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error("GitHub release order HTTP "+r.status);return r.json()};
 const main=(await get("/branches/main")).commit.sha;let deployed=null;
 try{const r=await fetch("https://live.meridianlabs.cloud/health",{signal:AbortSignal.timeout(10000)});if(r.ok)deployed=(await r.json()).commit_sha}catch{}
 if(!await releaseOrder({candidate,main,deployed,compare:async(a,b)=>(await get("/compare/"+a+"..."+b)).status}))throw Error("stale or unrelated deployment refused");
 console.log("ok release ordering candidate="+candidate+" current_main="+main+" deployed="+(deployed??"BLIND"));
}
