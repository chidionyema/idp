import CATALOG from "../../../catalog/issue-classes.json" with { type: "json" };
import POLICY from "../../../catalog/incident-policy.json" with { type: "json" };
import HISTORICAL_READBACK from "./issue-audit-readback.json" with { type: "json" };
import { githubReader } from "./trace-github.mjs";
// Read-only extension of the existing incident policy and Founder Surface. Never closes, reprioritises or certifies tickets.
export const REPOS=[...new Set([...POLICY.cloud_repos,"chidionyema/prospector","chidionyema/estate-graph","chidionyema/crew","chidionyema/hermes-v2"])];
export const PAGE_SIZE=50;
const PREFIX="issue-audit:v1:";
export function classifyIssue(repo,n,classes){
  const key=repo.split("/").at(-1)+"#"+n.number;
  const labels=(n.labels?.nodes??[]).map(x=>x.name).filter(x=>typeof x==="string");
  const title=String(n.title??"");
  const comments=n.comments?.nodes??[];
  const docs=[String(n.body??""),...comments.map(c=>String(c.body??""))];
  const esc=key.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const ref=new RegExp("(?:^|[^\\w-])"+esc+"(?!\\d)","i");
  const catalog=classes.filter(c=>(c.instances??[]).some(v=>ref.test(String(v))));
  const declared=classes.filter(c=>docs.some(d=>d.split(/\r?\n/).some(line=>/^\s*(?:[-*]\s*)?failure-classes?\s*:/i.test(line)&&line.split(":").slice(1).join(":").split(/[\s,;`]+/).includes(c.class))));
  const names=[...new Set([...catalog,...declared].map(c=>c.class))].sort();
  const t=title.toLowerCase(), ls=labels.map(l=>l.toLowerCase());
  const incident=String(n.body??"").match(/^\s*-\s*incident:\s*`([a-f0-9]{16})`\s*$/mi)?.[1]??null;
  const periodic=/^weekly estate review\b/i.test(title)&&ls.includes("estate-review");
  const broadcast=/^## FLEET BROADCAST\b/m.test(String(n.body??""));
  const signals=[];
  if(incident)signals.push("incident-record");
  if(periodic)signals.push("periodic-report");
  if(broadcast)signals.push("fleet-broadcast");
  if(ls.includes("founder-request"))signals.push("founder-obligation");
  if(ls.includes("legion-run")||ls.includes("estate-run"))signals.push("execution-obligation");
  if(ls.includes("requirement"))signals.push("requirement");
  if(ls.includes("proposal"))signals.push("specification");
  if(ls.some(l=>l==="incident"||l==="outage")||/^(?:\[[^\]]+\]\s*)*(?:p[012]\s*[:—-]\s*)?(?:incident\b|outage\b|alert\b|\[incident\])/.test(t)) signals.push("incident");
  if(ls.includes("bug")||/^(?:fix\b|bug\b|defect\b|regression\b)/.test(t))signals.push("defect");
  if(/dependabot|dependency (?:bump|update)|bump the .*group/.test(t)||ls.includes("dependencies"))signals.push("dependency");
  if(ls.some(l=>["enhancement","feature","feature-request"].includes(l))||/^(?:feat\b|feature\b|enhancement\b)/.test(t))signals.push("feature");
  if(/^(?:spec\b|rfc\b|research\b|design\b|proposal\b|law\b)/.test(t))signals.push("specification");
  if(/^(?:docs\b|documentation\b)/.test(t))signals.push("documentation");
  const kinds=[...new Set(signals)];
  const type=incident?"incident-record":periodic?"periodic-report":broadcast?"fleet-broadcast":kinds.length===1?kinds[0]:kinds.length?"AMBIGUOUS":"UNCLASSIFIED";
  const hasCause=docs.some(d=>/^\s*(?:#{1,6}\s*|[-*]\s*|\*\*)?(?:root cause|causal mechanism|cause proved|measured root cause)\b/im.test(d));
  return {key,number:n.number,title:title.slice(0,350),url:"https://github.com/"+repo+"/issues/"+n.number,updated_at:n.updatedAt,created_at:n.createdAt,priority:labels.find(l=>/^P[0-2]$/.test(l))??"UNSET",type,incident_id:incident,type_candidates:kinds,classes:names,class_basis:catalog.length?"catalogue-reference":declared.length?"issue-declaration":"none",cause_status:hasCause||catalog.length?"REPORTED_NOT_VERIFIED":"UNKNOWN",investigation:"EVIDENCE_REQUIRED",comment_count:n.comments?.totalCount??0,comments_read:comments.length,comment_evidence:comments.map(c=>({url:c.url,updated_at:c.updatedAt})),label_count:n.labels?.totalCount??labels.length,labels_read:labels.length};
}
const QUERY=`query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){issues(states:OPEN,first:50,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{number title body createdAt updatedAt labels(first:100){totalCount nodes{name}} comments(last:3){totalCount nodes{body url updatedAt}}}}}}`;
const metaKey=repo=>PREFIX+repo+":meta";
const pageKey=(repo,slot,p)=>PREFIX+repo+":"+slot+":"+p;
const fresh=120*60*1000;
export async function scanIssuePage(storage,repo,gh,now=Date.now()){
  let meta=await storage.get(metaKey(repo))??{};
  let scan=meta.scan;
  if(!scan){if(meta.complete&&now-meta.complete.finished_at<15*60*1000)return false;scan={slot:meta.complete?.slot===0?1:0,cursor:null,pages:0,count:0,expected:null,started_at:now,ids:[]};}
  const fail=async error=>{await storage.put(metaKey(repo),{...meta,scan:null,error,attempted_at:now});return true;};
  if(!gh)return fail("GitHub App unavailable");
  const result=await gh.graphql(QUERY,{after:scan.cursor});
  if(!result.ok)return fail(result.error??"GitHub read refused");
  const data=result.data?.repository?.issues;
  if(!data||!Array.isArray(data.nodes)||!Number.isSafeInteger(data.totalCount)||!data.pageInfo)return fail("Malformed GitHub inventory");
  if(scan.expected!==null&&scan.expected!==data.totalCount)return fail("Open issue count changed during scan; retry required");
  const ids=new Set(scan.ids),rows=[];
  for(const n of data.nodes){if(!Number.isSafeInteger(n.number)||ids.has(n.number))return fail("Duplicate or invalid issue identity");ids.add(n.number);rows.push(classifyIssue(repo,n,CATALOG.classes));}
  if(data.pageInfo.hasNextPage&&(!data.pageInfo.endCursor||data.pageInfo.endCursor===scan.cursor||!rows.length))return fail("Pagination did not advance");
  await storage.put(pageKey(repo,scan.slot,scan.pages),rows);
  scan={...scan,expected:data.totalCount,cursor:data.pageInfo.endCursor,pages:scan.pages+1,count:ids.size,ids:[...ids]};
  if(!data.pageInfo.hasNextPage){
    if(scan.count!==scan.expected)return fail("Inventory count mismatch");
    const {ids:unused,...complete}=scan;
    await storage.put(metaKey(repo),{complete:{...complete,finished_at:now},scan:null,error:null,attempted_at:now});
  }else await storage.put(metaKey(repo),{...meta,scan,error:null,attempted_at:now});
  return true;
}

const COMMENT_QUERY=`query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){number state updatedAt comments(first:50,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{id body url updatedAt}}}}}`;
const deepKey=(repo,n)=>PREFIX+repo+":deep:"+n;
const deepCursorKey=repo=>PREFIX+repo+":deep-cursor";
const deepFresh=24*60*60*1000;
export function deepOverlay(row,d,now){
  if(row.comments_read===row.comment_count)return {...row,source_review:"ALL_COMMENTS_READ"};
  if(!d||d.updated_at!==row.updated_at||d.expected!==row.comment_count)return {...row,source_review:"COMMENT_REVIEW_REQUIRED"};
  if(d.finished_at&&now-d.finished_at>deepFresh)return {...row,source_review:"COMMENT_REVIEW_STALE"};
  return {...row,classes:[...new Set([...row.classes,...(d.classes??[])])].sort(),class_basis:row.class_basis==="none"&&d.classes?.length?"issue-declaration":row.class_basis,cause_status:d.reported_cause?"REPORTED_NOT_VERIFIED":row.cause_status,comments_read:Math.max(row.comments_read,d.ids?.length??0),comment_evidence:[...new Map([...(row.comment_evidence??[]),...(d.evidence??[])].map(e=>[e.url,e])).values()].slice(0,20),source_review:d.error?"COMMENT_REVIEW_BLIND":d.finished_at?"ALL_COMMENTS_READ":"COMMENT_REVIEW_RUNNING",comment_review_error:d.error??null};
}
export async function deepIssuePage(storage,repo,gh,row,now=Date.now()){
  const key=deepKey(repo,row.number);
  let d=await storage.get(key);
  if(!d||d.updated_at!==row.updated_at||d.expected!==row.comment_count||d.finished_at&&now-d.finished_at>deepFresh)d={updated_at:row.updated_at,expected:row.comment_count,cursor:null,ids:[],classes:[],evidence:[],reported_cause:false};
  if(d.finished_at)return d;
  const fail=async error=>{const f={...d,error,attempted_at:now};await storage.put(key,f);return f;};
  if(!gh)return fail("GitHub App unavailable");
  const result=await gh.graphql(COMMENT_QUERY,{number:row.number,after:d.cursor});
  if(!result.ok)return fail(result.error??"Comment read refused");
  const issue=result.data?.repository?.issue,c=issue?.comments;
  if(issue?.state!=="OPEN"||issue.updatedAt!==row.updated_at||c?.totalCount!==row.comment_count)return fail("Issue changed; refresh inventory before concluding");
  if(!Array.isArray(c.nodes)||!c.pageInfo)return fail("Malformed comment page");
  const ids=new Set(d.ids),evidence=[...d.evidence],classes=new Set(d.classes);
  let reported=d.reported_cause;
  for(const n of c.nodes){
    if(typeof n.id!=="string"||ids.has(n.id))return fail("Duplicate or missing comment identity");
    ids.add(n.id);
    const x=classifyIssue(repo,{number:row.number,title:"",comments:{nodes:[n],totalCount:1}},CATALOG.classes);
    for(const name of x.classes)classes.add(name);
    if(x.cause_status==="REPORTED_NOT_VERIFIED")reported=true;
    if((x.classes.length||x.cause_status!=="UNKNOWN")&&evidence.length<20)evidence.push({url:n.url,updated_at:n.updatedAt});
  }
  if(c.pageInfo.hasNextPage&&(!c.pageInfo.endCursor||c.pageInfo.endCursor===d.cursor||!c.nodes.length))return fail("Comment pagination did not advance");
  if(!c.pageInfo.hasNextPage&&ids.size!==d.expected)return fail("Comment count mismatch");
  const next={...d,cursor:c.pageInfo.endCursor,ids:[...ids],classes:[...classes].sort(),reported_cause:reported,evidence,error:null,attempted_at:now,finished_at:c.pageInfo.hasNextPage?null:now};
  await storage.put(key,next);return next;
}
async function deepTick(storage,repo,gh,now){
  const m=await storage.get(metaKey(repo))??{},source=m.complete??m.scan;
  if(!source?.pages)return;
  const k=deepCursorKey(repo),pos=await storage.get(k)??{page:0,offset:0};
  // At most one inventory page and two comment-page requests per repository per minute.
  const page=pos.page%source.pages,rows=await storage.get(pageKey(repo,source.slot,page))??[];
  const candidates=rows.slice(pos.offset);
  let offset=pos.offset,calls=0;
  for(const row of candidates){
    if(calls>=2)break;
    if(row.comment_count<=row.comments_read){offset++;continue;}
    const prior=await storage.get(deepKey(repo,row.number));
    const x=deepOverlay(row,prior,now);
    if(x.source_review==="ALL_COMMENTS_READ"){offset++;continue;}
    if(prior?.error&&now-(prior.attempted_at??0)<5*60*1000){offset++;continue;}
    const d=await deepIssuePage(storage,repo,gh,row,now);calls++;
    if(d.finished_at||d.error)offset++;
    else break;
  }
  await storage.put(k,offset>=rows.length?{page:(page+1)%source.pages,offset:0}:{page,offset});
}

export async function tickIssueAudit(storage,env,readers,now=Date.now()){
  const idx=(await storage.get(PREFIX+"rotation"))??0;
  const other=REPOS.filter(r=>r!=="chidionyema/idp");
  const batch=["chidionyema/idp",other[idx%other.length],other[(idx+1)%other.length]];
  await storage.put(PREFIX+"rotation",(idx+2)%other.length);
  for(const repo of batch){
    if(!readers.has(repo))readers.set(repo,githubReader({repo,appId:env.FLEET_GH_APP_ID,privateKeyPem:env.FLEET_GH_APP_PEM}));
    const gh=readers.get(repo);
    try{await scanIssuePage(storage,repo,gh,now);await deepTick(storage,repo,gh,now);}catch(e){const meta=await storage.get(metaKey(repo))??{};await storage.put(metaKey(repo),{...meta,error:"Scan failed; inspect edge logs",attempted_at:now});console.error("issue audit failed",repo,String(e?.message??e).slice(0,120));}
  }
}
export function projectClassLedger(catalog,rows){
 const mapped=new Map();for(const row of rows)for(const id of row.classes??[]){const v=mapped.get(id)??[];v.push(row.key);mapped.set(id,v);}
 const records=(catalog.classes??[]).map(c=>({id:c.class,declared_status:c.status??"unspecified",owner:c.owner??null,first_seen:c.first_seen??null,gap:c.gap??null,compensating_action:c.compensating_action??null,falsifier:c.falsifier??null,instance_references:c.instances??[],observed_open_issues:(mapped.get(c.class)??[]).sort(),verification:"NOT_INDEPENDENTLY_VERIFIED_BY_ISSUE_AUDIT"}));
 const counts={};for(const r of records)counts[r.declared_status]=(counts[r.declared_status]??0)+1;
 return {revision:catalog.revision??null,source:"https://github.com/chidionyema/idp/blob/main/catalog/issue-classes.json",total:records.length,counts,records};
}
export function intelligenceEvent(report,now){
 return {source:"edge:issue-audit",kind:"issue-intelligence",subject:"estate",ts:now,interval_s:60,status:"DIRECT",value:{coverage:report.coverage,open_issues_observed:report.total_rows,unclassified:report.unclassified,unmapped:report.unmapped,unknown_cause:report.unknown_cause,comment_review_outstanding:report.comment_review_outstanding,unique_incident_identities:report.unique_incident_identities,duplicate_candidates:report.duplicate_incident_candidates,classes_total:report.class_ledger.total,class_status_counts:report.class_ledger.counts,class_dispositions:report.class_ledger.records.map(c=>({id:c.id,status:c.declared_status,owner:c.owner,observed_open_issue_count:c.observed_open_issues.length})),verified_root_causes:report.verified_root_causes,archive_receipt_at:report.historical_readback.observed_at,administrative_archives_observed:report.historical_readback.archive.length,repo_coverage:report.repos.map(r=>({repo:r.repo,status:r.status,seen:r.seen,expected:r.expected,finished_at:r.finished_at})),report_path:"/api/issue-audit",surface_path:"/issue-audit",authority:"observation_only_no_settlement"}};
}
export async function issueAuditReport(storage,now=Date.now()){
  const repos=[],rows=[];
  for(const repo of REPOS){
    const m=await storage.get(metaKey(repo))??{},c=m.complete,s=m.scan;
    const source=c??s;
    let seen=0,missing=false;
    if(source){for(let p=0;p<source.pages;p++){const page=await storage.get(pageKey(repo,source.slot,p));if(!Array.isArray(page)){missing=true;continue;}seen+=page.length;const keys=page.filter(r=>r.comments_read!==r.comment_count).map(r=>deepKey(repo,r.number));const records=keys.length?await storage.get(keys):new Map();for(const row of page)rows.push(deepOverlay(row,records.get(deepKey(repo,row.number)),now));}}
    const status=m.error||missing?"BLIND":c&&seen===c.count&&now-c.finished_at<=fresh?"SCANNED":c?"STALE":s?"SCANNING":"UNSCANNED";
    repos.push({repo,status,seen,expected:source?.expected??null,finished_at:c?.finished_at??null,scan_seen:s?.count??null,error:m.error??(missing?"Missing stored page":null)});
  }
  const counts={},groups=new Map();
  for(const row of rows){
    counts[row.type]=(counts[row.type]??0)+1;
    if(row.incident_id){const key=row.key.split("#")[0]+":"+row.incident_id;const g=groups.get(key)??[];g.push(row);groups.set(key,g);}
  }
  const duplicate_groups=[];
  for(const [identity,group] of groups){
    if(group.length<2)continue;
    group.sort((a,b)=>a.number-b.number);
    duplicate_groups.push({identity,canonical:group[0].key,records:group.map(r=>r.key)});
    for(const row of group)row.duplicate_candidate_of=row===group[0]?null:group[0].key;
  }
  return {scope:"incident-policy repositories plus Prospector, Estate Graph, Crew and Hermes v2; open issues only",coverage:repos.every(r=>r.status==="SCANNED")?"SCANNED_NOT_ATOMIC":"INCOMPLETE",generated_at:now,repos,counts,class_ledger:projectClassLedger(CATALOG,rows),historical_readback:HISTORICAL_READBACK,duplicate_groups,unique_incident_identities:groups.size,duplicate_incident_candidates:duplicate_groups.reduce((n,g)=>n+g.records.length-1,0),total_rows:rows.length,unknown_cause:rows.filter(r=>r.cause_status==="UNKNOWN").length,unclassified:rows.filter(r=>["UNCLASSIFIED","AMBIGUOUS"].includes(r.type)).length,unmapped:rows.filter(r=>!r.classes.length).length,verified_root_causes:0,full_comment_review:rows.filter(r=>r.source_review==="ALL_COMMENTS_READ").length,comment_review_outstanding:rows.filter(r=>r.source_review!=="ALL_COMMENTS_READ").length,rows};
}
