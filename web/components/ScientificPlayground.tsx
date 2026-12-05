"use client";
import { useState } from "react";
import { posterior, trajectory, admission } from "@/lib/scientific-playground.mjs";

const panel = {border:"1px solid currentColor",padding:"clamp(16px, 3vw, 28px)",minWidth:0} as const;
const layout = {display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(100%, 260px),1fr))",gap:24} as const;
const control = {display:"grid",gap:6,margin:"12px 0"} as const;
function Range({label,value,min,max,step,onChange}:{label:string;value:number;min:number;max:number;step:number;onChange:(v:number)=>void}) {
  return <label style={control}><span>{label}: <strong>{Number(value.toFixed(2))}</strong></span><input type="range" min={min} max={max} step={step} value={value} onChange={e=>onChange(Number(e.target.value))} style={{width:"100%",accentColor:"#2563eb"}}/></label>;
}
export function ScientificPlayground(){
  const [prior,setPrior]=useState(20),[sens,setSens]=useState(95),[fpr,setFpr]=useState(10),[rho,setRho]=useState(0),[breach,setBreach]=useState(false);
  const [eta,setEta]=useState(.15),[iterations,setIterations]=useState(6);
  const reports=[0,1,2,3].map(k=>posterior(prior/100,sens/100,fpr/100,rho,k));
  const modes=["raw","static","adaptive"] as const;
  const names=["Unconstrained","Static constraint","Adaptive descent"];
  const colours=["#b91c1c","#9a6700","#047857"];
  const losses=modes.map(m=>trajectory(eta,iterations,m));
  const maxLoss=Math.max(25,...losses.flat());
  const x=(i:number)=>52+400*i/iterations,y=(v:number)=>202-176*v/maxLoss;
  const pct=(v:number|null)=>v===null?"Undefined":(100*v).toFixed(2)+"%";
  return <div style={{display:"grid",gap:24}}>
    <article style={panel} aria-labelledby="verifier-heading">
      <span className="mi-eyebrow">01 / EPISTEMIC ASSURANCE</span>
      <h3 id="verifier-heading">When agreement is not independent evidence.</h3>
      <p>Interactive conditional common-source mixture. Each verifier has identical sensitivity and false-positive probability. With probability rho, all reports share one Bernoulli draw; otherwise they are conditionally independent. This is one explicit correlation model, not a measurement of Meridian agents.</p>
      <div style={layout}><div>
        <Range label="Prior confidence (%)" value={prior} min={1} max={95} step={1} onChange={setPrior}/>
        <Range label="Sensitivity (%)" value={sens} min={50} max={99} step={1} onChange={setSens}/>
        <Range label="False-positive probability (%)" value={fpr} min={1} max={50} step={1} onChange={setFpr}/>
        <Range label="Conditional correlation (rho)" value={rho} min={0} max={1} step={.05} onChange={setRho}/>
        <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>{[0,.8,1].map(r=><button type="button" key={r} className="mi-button mi-button-outline" aria-pressed={rho===r} onClick={()=>setRho(r)}>{r===0?"Independent":r===1?"Full echo":"Correlated"}</button>)}</div>
        <label style={{display:"flex",gap:8,marginTop:16,alignItems:"center"}}><input type="checkbox" checked={breach} onChange={e=>setBreach(e.target.checked)}/> Architectural invariant breached (hypothetical)</label>
      </div><div aria-live="polite">
        {reports.map((v,k)=><div key={k} style={{margin:"12px 0"}}><div style={{display:"flex",justifyContent:"space-between",gap:8}}><span>{k===0?"Prior":k+" positive report"+(k===1?"":"s")}</span><strong>{pct(v)}</strong></div><div aria-hidden="true" style={{height:10,background:"#dbeafe"}}><div style={{height:"100%",width:(v===null?0:v*100)+"%",background:"#2563eb"}}/></div></div>)}
        <p role="status"><strong>{admission(breach)}</strong></p><p>Likelihood: rho × q + (1 − rho) × q^k for k positive reports, with q equal to sensitivity or false-positive probability. Bayes’ theorem updates confidence; no posterior supplies execution authority or a formal proof.</p>
      </div></div>
    </article>
    <article style={panel} aria-labelledby="descent-heading">
      <span className="mi-eyebrow">02 / OPTIMISATION &amp; CONTROL</span>
      <h3 id="descent-heading">Learning without unnecessary constraints.</h3>
      <p>Scalar quadratic objective L(w) = (w − 2)², starting at w = −3. The static policy caps the learning rate at 0.425. The adaptive policy uses the proposed rate if 0 &lt; eta &lt; 1, otherwise substitutes 0.45, checking contraction. The exact minimum is absorbing. This is not a general neural-network stability certificate.</p>
      <div style={layout}><div>
        <Range label="Learning rate" value={eta} min={.05} max={1.1} step={.05} onChange={setEta}/>
        <Range label="Iterations" value={iterations} min={1} max={12} step={1} onChange={setIterations}/>
        <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>{[.15,.5,1,1.05].map(v=><button type="button" key={v} className="mi-button mi-button-outline" aria-pressed={eta===v} onClick={()=>setEta(v)}>{v}</button>)}</div>
        <p>{eta===1?"Unconstrained loss remains constant.":eta>1?"Unconstrained loss grows.":eta===.5?"Unconstrained and adaptive reach the exact minimum in one step.":"Unconstrained loss contracts."}</p>
        <div aria-live="polite">{losses.map((l,i)=><p key={names[i]}><strong>{names[i]}:</strong> final loss {l[iterations].toPrecision(5)}; first step {l[1].toPrecision(5)}</p>)}</div>
      </div><figure style={{margin:0,minWidth:0,background:"#fff",color:"#111827",padding:8}}>
        <svg viewBox="0 0 480 238" role="img" aria-label="Loss trajectory plot. Exact final and initial step losses are stated beside the plot." style={{width:"100%",height:"auto"}}>
          {[0,.25,.5,.75,1].map(t=><g key={t}><line x1="52" x2="452" y1={y(maxLoss*t)} y2={y(maxLoss*t)} stroke="#cbd5e1"/><text x="48" y={y(maxLoss*t)+4} textAnchor="end" fontSize="10" fill="#111827">{(maxLoss*t).toPrecision(3)}</text></g>)}
          {losses.map((l,i)=><polyline key={names[i]} fill="none" stroke={colours[i]} strokeWidth="2.5" strokeDasharray={i===0?"7 4":i===1?"2 3":undefined} points={l.map((v,j)=>x(j)+","+y(v)).join(" ")}/>)}
          <text x="52" y="224" fontSize="11" fill="#111827">0</text><text x="452" y="224" textAnchor="end" fontSize="11" fill="#111827">{iterations}</text>
        </svg><figcaption>Linear axis, full loss range; red dashed: unconstrained, ochre dotted: static, green solid: adaptive.</figcaption>
      </figure></div>
    </article>
  </div>;
}
