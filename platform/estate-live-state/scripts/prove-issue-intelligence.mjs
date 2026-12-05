// Independent release-runner witness: the page, protected report and canonical
// snapshot must agree on every class identity. Inventory completeness is separate.
export async function proveIssueIntelligence({base,readToken,ingestToken,expectedClasses,expectedSha,fetchImpl=fetch,now=Date.now}){
  const fail=error=>({ok:false,error});
  if(!readToken||!ingestToken)return fail("BLIND: missing authorised read/ingest credentials");
  const req=(path,token,method="GET")=>fetchImpl(base+path,{method,headers:token?{authorization:"Bearer "+token}:{},signal:AbortSignal.timeout(45000)});
  const check=(v,msg)=>{if(!v)throw Error(msg);};
  const same=(a,b)=>JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
  try{
    const h=await req("/health");check(h.ok,"health HTTP "+h.status);
    const health=await h.json();check(health.schema==="estate-live-state.v1"&&health.commit_sha&&health.commit_sha!=="dev-local","invalid deployed identity");
    if(expectedSha)check(health.commit_sha===expectedSha,"deployed SHA mismatch");
    const p=await req("/issue-audit");check(p.ok,"Founder Surface HTTP "+p.status);
    const html=await p.text();check(html.includes('id="classRows"')&&html.includes('id="archiveRows"'),"Founder Surface missing catalogue/history");
    const anonymous=await req("/api/issue-audit");check([401,403].includes(anonymous.status),"protected report permits anonymous access");
    const tick=await req("/api/issue-audit/tick",ingestToken,"POST");check(tick.ok,"tick HTTP "+tick.status);
    const t=await tick.json();check(["scanned-step","running"].includes(t.status),"invalid tick result");
    const r=await req("/api/issue-audit",readToken);check(r.ok,"report HTTP "+r.status);
    const report=await r.json();const records=report.class_ledger?.records??[];
    const ids=expectedClasses.map(x=>x.class+":"+(x.status??"unspecified"));
    check(records.length===ids.length&&same(records.map(x=>x.id+":"+x.declared_status),ids),"class catalogue differs from source");
    check(report.historical_readback?.archive?.length===15&&report.historical_readback.canonical?.incident_count===24,"archive receipt missing");
    const s=await req("/snapshot",readToken);check(s.ok,"snapshot HTTP "+s.status);
    const snapshot=await s.json();const atom=snapshot.subjects?.["issue-intelligence:estate"];
    check(atom?.status==="DIRECT"&&atom.value?.authority==="observation_only_no_settlement","intelligence subject absent, stale or wrong authority");
    check(Number.isFinite(atom.ts)&&now()-atom.ts<=120000&&atom.ts-now()<=60000,"intelligence observation not fresh");
    check(atom.value.classes_total===ids.length&&same((atom.value.class_dispositions??[]).map(x=>x.id+":"+x.status),ids),"intelligence class identity mismatch");
    return {ok:true,commit_sha:health.commit_sha,classes:ids.length,archive:15,coverage:report.coverage,observed_issues:report.total_rows,snapshot_seq:snapshot.seq,observation_ts:atom.ts};
  }catch(e){return fail(String(e?.message??e));}
}
