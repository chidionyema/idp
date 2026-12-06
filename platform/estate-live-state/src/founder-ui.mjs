import TOKENS from "../../../packages/estate-ui-kit/tokens.json" with {type:"json"};
// Cloudflare HTML consumers derive their variables from the same source as the kit.
export function founderTokens(t=TOKENS){
 const val=x=>x.$value;
 const vars=o=>Object.entries(o).filter(([k,v])=>!k.startsWith("$")&&v?.$value!==undefined).map(([k,v])=>"--ui-"+k+":"+val(v)+";").join("");
 return ":root,[data-theme=dark]{"+vars(t.color.dark)+"} [data-theme=light]{"+vars(t.color.light)+"} :root{"+["font","type","space","radius","size"].map(k=>Object.entries(t[k]).filter(([n,v])=>!n.startsWith("$")&&v?.$value!==undefined).map(([n,v])=>"--ui-"+k+"-"+n+":"+val(v)+";").join("")).join("")+"}";
}
export const FOUNDER_TOKENS=founderTokens();
export function homeIntelligence(snap,verified,connected,now){
 const r=snap?.subjects?.["issue-intelligence:estate"],v=r?.value,ts=r?.last_seen_ts??r?.ts;
 if(!verified||!connected||r?.status!=="DIRECT"||!v||!Number.isFinite(ts)||now-ts>120000||ts-now>60000)return null;
 if(!Number.isInteger(v.classes_total)||!v.class_status_counts||Object.values(v.class_status_counts).some(n=>!Number.isInteger(n)||n<0)||Object.values(v.class_status_counts).reduce((a,b)=>a+b,0)!==v.classes_total)return null;
 return {classes:v.classes_total,unresolved:(v.class_status_counts.open??0)+(v.class_status_counts.unspecified??0),issues:Number.isInteger(v.open_issues_observed)?v.open_issues_observed:null,duplicates:Number.isInteger(v.duplicate_candidates)?v.duplicate_candidates:null,coverage:v.coverage,ts};
}
