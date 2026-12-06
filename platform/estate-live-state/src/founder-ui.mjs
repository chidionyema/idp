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

// Estate-wide learning portfolio: exact named discipline denominator, no implied certification.
// Shared snapshot projection for the authenticated Founder home and API.
export function projectLearningPortfolio(snap,verified,connected,now){
 const definitions=[
  ["supervised","Supervised learning","Classification, regression, boosting, neural networks","LightSpeed,Legion,Pennyd,Optimus,Prospector","LightSpeed queue-learning.mjs; Forge train.py","source-present"],
  ["unsupervised","Unsupervised learning","Clustering, dimensionality reduction, anomaly detection","KARMA,BEAST,Otto,LightSpeed,Solomon","LightSpeed queue-learning.mjs (anomalies and symptom grouping)","partial-source"],
  ["self-supervised","Self-supervised learning","Contrastive learning, representation learning, embeddings","Gortex,SYNAPSE,Forge,Conscience","Embedding retrieval exists; estate-specific self-supervised training not demonstrated","required"],
  ["reinforcement","Reinforcement learning","Contextual bandits, constrained and multi-agent RL","Legion,Chronos,Genesis,LightSpeed,Pennyd","Existing simulator and policy tournament are foundations, not trained RL","required"],
  ["probabilistic","Probabilistic learning","Bayesian inference, uncertainty, graphical models","IO,Conscience,Pennyd,Genesis,LightSpeed","LightSpeed queue-learning.mjs; control-theory.mjs","source-present"],
  ["temporal","Temporal learning","Time-series, state-space models, temporal transformers","Chronos,Otto,BEAST,Pennyd,LightSpeed","LightSpeed queue-learning.mjs; lane_registry.py","source-present"],
  ["graph","Graph learning","Graph embeddings, GNNs, link prediction","Gortex,SYNAPSE,Conscience,KARMA,All-Ways","Estate graph is a foundation; learned graph models not demonstrated","required"],
  ["causal","Causal learning","Interventions, causal discovery, structural models","KARMA,Genesis,IO,Optimus,All-Ways","model-evolution/evaluator.mjs; descriptive factorial research only","research-source"],
  ["meta","Meta-learning","Few-shot transfer, learning how to learn","Legion,Forge,All-Ways,Optimus","No independently evaluated meta-learner demonstrated","required"],
  ["continual","Continual learning","Online updates, replay, forgetting prevention","KARMA,Forge,LightSpeed,Pennyd,Gortex","LightSpeed rolling queue history; full replay/forgetting tests outstanding","partial-source"],
  ["evolutionary","Evolutionary computation","Genetic algorithms, evolutionary strategies","Optimus,Genesis,Chronos,All-Ways,LightSpeed","Policy simulation foundation; evolutionary learner not demonstrated","required"],
  ["scientific","Scientific ML","System identification, surrogate dynamics, physics-informed learning","Genesis,Otto,Chronos,IO,BEAST","control-theory.mjs identifyLinearDynamics; simulation only until proven","partial-source"],
  ["optimisation","Constrained optimisation","Bayesian optimisation, Pareto policy selection, resource allocation","LightSpeed,Genesis,Legion,Chronos,Pennyd,Prospector","LightSpeed adaptive batch sizing; broader optimisation outstanding","partial-source"]
 ];
 const trusted=verified===true&&connected===true&&Number.isFinite(now);
 const subjects=trusted&&snap?.subjects&&typeof snap.subjects==="object"?snap.subjects:{};
 const disciplines=definitions.map(([id,label,methods,owners,source,implementation])=>{
  const targets=owners.split(",").map(surface=>{
   const key="learning:"+id+":"+surface.toLowerCase();
   const r=subjects[key],v=r?.value,ts=r?.last_seen_ts??r?.ts;
   const ttl=Math.min(3600000,Number.isFinite(r?.interval_s)&&r.interval_s>0?r.interval_s*2000:900000);
   const observed=trusted&&r?.status==="DIRECT"&&Number.isFinite(ts)&&ts>0&&ts<=now&&now-ts<=ttl&&
    v?.schema==="meridian.learning.observation.v1"&&v.discipline===id&&v.surface===surface.toLowerCase()&&
    Number.isSafeInteger(v.observations)&&v.observations>=0&&typeof v.model_sha==="string"&&/^[a-f0-9]{40,64}$/.test(v.model_sha);
   return {surface,key,status:observed?"OBSERVED_NOT_CERTIFIED":"UNOBSERVED",observations:observed?v.observations:null,
    modelSha:observed?v.model_sha:null,observedAt:observed?ts:null,operationalCertified:false};
  });
  return {id,label,methods,source,implementation,targets,observedTargets:targets.filter(t=>t.status==="OBSERVED_NOT_CERTIFIED").length};
 });
 const targets=disciplines.flatMap(d=>d.targets);
 return {schema:"meridian.learning.portfolio.v1",connected:trusted,disciplines,disciplineCount:disciplines.length,
  targetCount:targets.length,observedTargets:targets.filter(t=>t.status==="OBSERVED_NOT_CERTIFIED").length,
  certifiedTargets:0,certification:"NOT_ESTABLISHED_BY_THIS_PROJECTION",
  existingProgrammes:[7940,9212,9277,8184,8185,8818,8844],authority:"OBSERVATION_ONLY"};
}
