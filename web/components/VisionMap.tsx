"use client";
import { useState } from "react";
const axes = [
["Identity","Purpose and direction","A research-led intelligence company."],
["Science","Discovery and knowledge","Reproducible experiments and reusable intellectual capital."],
["Intelligence","Models and reasoning","Research into specialist models and reliable knowledge systems."],
["Autonomy","Coordinated systems","Engineering bounded, verifiable autonomous work."],
["Hardware","Physical intelligence","Exploring sensors, robotics and wearable computing."],
["Commerce","Products and services","Translating research into useful engineering and ventures."],
["Capital","Economic sustainability","Seeking efficient resource allocation and research partnerships."],
["Media","Education and exploration","Making scientific ideas accessible through education and experimental media."],
["Governance","Trust and assurance","Evidence, accountability and continuous improvement."]
] as const;
export default function VisionMap() {
 const [active,setActive]=useState(0);
 const points=axes.map((_,i)=>({x:180+125*Math.sin(i*2*Math.PI/9),y:180-125*Math.cos(i*2*Math.PI/9)}));
 return <section className="mi-section" aria-labelledby="vision-heading"><div className="mi-shell">
 <p className="mi-eyebrow">VISION / NINE DIMENSIONS</p><h2 id="vision-heading">One intelligence. Nine dimensions.</h2>
 <p>Our research and engineering ambitions form a connected system. Explore the vision below.</p>
 <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(100%, 280px),1fr))",gap:"2rem",alignItems:"center"}}>
 <svg viewBox="0 0 360 360" role="img" aria-label="Nine interconnected dimensions around Meridian Intelligence" style={{width:"100%",maxWidth:520,margin:"auto"}}>
 <circle cx="180" cy="180" r="125" fill="none" stroke="currentColor" opacity=".25"/>
 {points.map((p,i)=><g key={i}><line x1="180" y1="180" x2={p.x} y2={p.y} stroke="currentColor" opacity=".35"/><line x1={p.x} y1={p.y} x2={points[(i+2)%9].x} y2={points[(i+2)%9].y} stroke="currentColor" opacity=".12"/></g>)}
 <circle cx="180" cy="180" r="47" fill="#15232e" stroke="#c7a56a"/><text x="180" y="177" textAnchor="middle" fill="white" fontSize="12">MERIDIAN</text><text x="180" y="192" textAnchor="middle" fill="white" fontSize="9">INTELLIGENCE</text>
 {points.map((p,i)=><g key={i}><circle cx={p.x} cy={p.y} r="29" fill={active===i?"#c7a56a":"#15232e"} stroke="#c7a56a"/><text x={p.x} y={p.y+3} textAnchor="middle" fontSize="9" fill={active===i?"#15232e":"white"}>{axes[i][0]}</text></g>)}
 </svg><div><div role="group" aria-label="Explore vision dimensions" style={{display:"flex",flexWrap:"wrap",gap:8}}>{axes.map((a,i)=><button key={a[0]} type="button" aria-pressed={active===i} onClick={()=>setActive(i)} style={{padding:"8px 12px",border:"1px solid currentColor",borderRadius:4,background:active===i?"#c7a56a":"transparent",color:active===i?"#15232e":"inherit",cursor:"pointer"}}>{a[0]}</button>)}</div><div aria-live="polite" style={{marginTop:24}}><h3>{axes[active][1]}</h3><p>{axes[active][2]}</p><small>Strategic vision · not a deployment claim</small></div></div></div></div></section>;
}
