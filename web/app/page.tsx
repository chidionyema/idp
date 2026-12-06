import VisionMap from "../components/VisionMap";
import Link from "next/link";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Meridian Intelligence · Intelligent systems and infrastructure",
  description: "Meridian Intelligence develops intelligent systems, software and computing infrastructure for people and organisations.",
};

const disciplines = [
  { n: "02.1", title: "AI strategy & architecture", text: "Architecture and model-economics assessment, risk register, implementation options, and a measurable investment decision.", marker: "ADVISE" },
  { n: "02.2", title: "AI engineering & delivery", text: "Integration architecture, secure delivery pipelines, observability, test harnesses, and documented operational handover.", marker: "BUILD" },
  { n: "02.3", title: "Autonomous systems", text: "Agent workflow design with bounded retries, human escalation, execution traces, and verifiable outcome criteria.", marker: "AUTOMATE" },
  { n: "02.4", title: "Research & experimentation", text: "Baseline-defined model evaluations, adversarial test cases, reproducible runs, and explicit failure reporting.", marker: "DISCOVER" },
];

// Deterministic geometric study, not a depiction of live model activity.
function IntelligenceStudy() {
  const project = (u: number, v: number) => {
    const radius = 1.62 + .58 * Math.cos(v);
    const x = radius * Math.cos(u);
    const y = radius * Math.sin(u);
    const z = .58 * Math.sin(v);
    return [300 + 104 * (.88 * x - .48 * y), 245 + 104 * (.28 * x + .51 * y - .81 * z)];
  };
  const curve = (fixed: number, along: boolean) => Array.from({length: 97}, (_, i) => {
    const t = i * Math.PI * 2 / 96;
    const [x,y] = along ? project(t,fixed) : project(fixed,t);
    return (i ? "L" : "M") + x.toFixed(2) + " " + y.toFixed(2);
  }).join(" ");
  return <figure className="mi-study" aria-labelledby="mi-study-caption">
    <div className="mi-study-head"><span>MERIDIAN / FIG. 01</span><span>GEOMETRIC STUDY</span></div>
    <svg viewBox="0 0 600 490" role="img" aria-label="A mathematical wireframe torus illustrating continuity and interconnected structure">
      <defs>
        <linearGradient id="mi-study-metal" x1="0" y1="0" x2="1" y2="1"><stop stopColor="var(--mi-c-098)"/><stop offset=".48" stopColor="var(--mi-c-099)"/><stop offset="1" stopColor="var(--mi-c-100)"/></linearGradient>
        <radialGradient id="mi-study-halo"><stop stopColor="var(--mi-c-101)" stopOpacity=".75"/><stop offset="1" stopColor="var(--mi-c-102)" stopOpacity="0"/></radialGradient>
        <pattern id="mi-study-grid" width="30" height="30" patternUnits="userSpaceOnUse"><path d="M30 0H0V30" fill="none" stroke="var(--mi-c-103)" strokeOpacity=".08"/></pattern>
      </defs>
      <rect x="0" y="0" width="600" height="490" fill="url(#mi-study-grid)"/>
      <ellipse cx="300" cy="245" rx="285" ry="220" fill="url(#mi-study-halo)"/>
      <g fill="none" stroke="var(--mi-c-104)" strokeOpacity=".23"><circle cx="300" cy="245" r="214" strokeDasharray="2 7"/><path d="M42 245H558M300 22V468"/><ellipse cx="300" cy="245" rx="263" ry="151" transform="rotate(-18 300 245)"/></g>
      <g fill="none" stroke="url(#mi-study-metal)" strokeWidth=".95">
        {Array.from({length:24},(_,i)=><path key={"u"+i} d={curve(i*Math.PI/12,true)} opacity={i%4===0?.85:.43}/>)}
        {Array.from({length:44},(_,i)=><path key={"v"+i} d={curve(i*Math.PI/22,false)} opacity={i%11===0?.9:.40}/>)}
      </g>
      <g fill="var(--mi-c-001)">{[0,1.6,3.2,4.8].map((u,i)=>{const [x,y]=project(u,0);return <g key={i}><circle cx={x} cy={y} r="4"/><circle cx={x} cy={y} r="10" fill="none" stroke="var(--mi-c-001)" opacity=".5"/></g>;})}</g>
      <g stroke="var(--mi-c-105)" strokeWidth="1" fill="none"><path d="M93 138H45V88M507 352H555V402"/></g>
      <g className="mi-study-annotation"><text x="45" y="77">STRUCTURE</text><text x="555" y="423" textAnchor="end">CONTINUITY</text><text x="300" y="466" textAnchor="middle">u / v</text></g>
    </svg>
    <figcaption id="mi-study-caption"><span>CONTINUITY / COMPOSITION / TRANSFORMATION</span><span>Conceptual illustration</span></figcaption>
  </figure>;
}

export default function HomePage() {
  return (
    <>
      <section className="mi-hero mi-editorial-hero" aria-labelledby="mi-hero-title">
        <div className="mi-shell">
          <div className="mi-editorial-kicker"><span>MERIDIAN INTELLIGENCE · TECHNOLOGY</span><span>UNITED KINGDOM / GLOBAL</span></div>
          <div className="mi-editorial-grid">
            <div className="mi-editorial-copy">
              <p className="mi-editorial-overline">SYSTEMS. SOFTWARE. INFRASTRUCTURE.</p>
              <h1 id="mi-hero-title" className="mi-hero-title" style={{fontSize:"clamp(2rem, 4.2vw, 4.5rem)",lineHeight:1.06,whiteSpace:"normal",overflowWrap:"break-word",letterSpacing:"-.035em",wordSpacing:"normal"}}>Intelligent systems,<br/>software and computing<br/><em>infrastructure.</em></h1>
              <p className="mi-editorial-intro">We build technology for intelligent computing: autonomous systems, AI assistants, agent infrastructure and software engineering tools.</p>
              <p className="mi-editorial-intro" style={{fontSize:"0.9rem",marginTop:"1rem"}}>BYOK developer preview — bring your own model credentials. Request access; installation availability is not yet verified.</p>
              <div className="mi-hero-actions">
                <a href="#mi-learning-products" className="mi-button mi-button-gold">Explore our technology <span aria-hidden="true">→</span></a>
                <Link href="/contact" className="mi-button mi-button-outline">Request Developer Access <span aria-hidden="true">→</span></Link>
                <Link href="/research#playground" className="mi-button mi-button-outline">Explore the scientific playground <span aria-hidden="true">→</span></Link>
                <Link href="/consulting" className="mi-button mi-button-outline">Work with us <span aria-hidden="true">→</span></Link>
              </div>
            </div>
            <IntelligenceStudy />
          </div>
          <div className="mi-editorial-footer"><span>INQUIRY / EXPERIMENT / EVIDENCE</span><a href="#mi-manifesto-title">Discover our approach <span aria-hidden="true">&darr;</span></a></div>
        </div>
      </section>
      <section className="mi-services mi-section" aria-labelledby="mi-learning-products"><div className="mi-shell"><div className="mi-section-intro"><span className="mi-eyebrow">PRODUCTS / TECHNOLOGY</span><p>INTELLIGENT SYSTEMS AND INFRASTRUCTURE</p></div><div className="mi-split-heading"><h2 id="mi-learning-products">What we build.</h2><p>Our technology portfolio. Each development programme is labelled by maturity; public availability requires separate verification.</p></div><div className="mi-services-grid">{[{title:"Autonomous Systems",stage:"Development programme",text:"Coordinated intelligent systems designed to execute complex work with bounded recovery and independently verified outcomes."},{title:"AI Assistant",stage:"Development programme",text:"Conversational intelligence for people and organisations, designed for text, voice and governed action."},{title:"Agent Cloud",stage:"Development programme",text:"Infrastructure designed for deploying and coordinating AI agents across computing environments."},{title:"Machine Intelligence",stage:"Research & development",text:"Specialised learning, reasoning and collective intelligence technologies."},{title:"Meridian IDE",stage:"Architecture preview",text:"A developer environment designed around portable learning and user-provided model credentials."},{title:"Meridian One Brain",stage:"In development",text:"Shared organisational knowledge across engineering tools and agents."},{title:"Meridian Assurance",stage:"Design partner discussions",text:"Governed execution, independent evaluation and verification."}].map(p=><Link className="mi-service-card" href="/contact" key={p.title}><div className="mi-service-top"><span>{p.stage}</span><span aria-hidden="true">→</span></div><div><h3>{p.title}</h3><p>{p.text}</p></div><div className="mi-service-rule"/></Link>)}</div><p><Link className="mi-text-action" href="/research#deep-learning">Explore the shared intelligence research programme <span aria-hidden="true">→</span></Link></p></div></section>

      <section className="mi-frontiers" aria-label="Current research">
        <div className="mi-shell mi-frontiers-inner">
          <div><span className="mi-eyebrow">THE LABORATORY / CURRENT AGENDA</span><h2>Six frontiers.<br/>One scientific method.</h2><Link href="/research#programmes" className="mi-text-action">Explore all research <span aria-hidden="true">→</span></Link></div>
          <div className="mi-frontiers-links">
            {["Multidimensional reasoning","Living knowledge","Behavioural twins","Adaptive intelligence","Verified autonomy","Mathematical synthesis"].map((name,i)=><Link key={name} href="/research#programmes"><span>0{i+1}</span>{name}<span aria-hidden="true">→</span></Link>)}
          </div>
        </div>
      </section>

      <section className="mi-manifesto" aria-labelledby="mi-manifesto-title">
        <div className="mi-shell mi-manifesto-grid">
          <p className="mi-eyebrow">01 / MANIFESTO</p>
          <div>
            <h2 id="mi-manifesto-title">Intelligence as a discipline.<br/><em>Science with purpose.</em></h2>
            <p>We develop intelligent systems and the infrastructure that supports them. Research guides our engineering; products and services bring that work into practical use.</p>
          </div>
          <div className="mi-manifesto-symbol" aria-hidden="true">M</div>
        </div>
      </section>

      <VisionMap />

      <section className="mi-services mi-section" aria-labelledby="mi-services-heading">
        <div className="mi-shell">
          <div className="mi-section-intro"><span className="mi-eyebrow">02 / CONSULTANCY</span><p>FOR ORGANISATIONS BUILDING WITH AI</p></div>
          <div className="mi-split-heading"><h2 id="mi-services-heading">Serious ambition.<br/><span>Serious engineering.</span></h2><div><p>From boardroom decisions to production architecture. We define acceptance criteria before delivery: architecture, cost and latency budgets, security boundaries, automated evaluation, and operational ownership.</p><Link className="mi-text-action" href="/consulting">Explore our consultancy <span aria-hidden="true">→</span></Link></div></div>
          <div className="mi-services-grid">
            {disciplines.map(d => <Link key={d.n} href="/consulting" className="mi-service-card">
              <div className="mi-service-top"><span>{d.n} / {d.marker}</span><span aria-hidden="true">→</span></div>
              <div><h3>{d.title}</h3><p>{d.text}</p></div>
              <div className="mi-service-rule"/>
            </Link>)}
          </div>
        </div>
      </section>

      <section className="mi-lab mi-section" aria-labelledby="mi-lab-heading">
        <div className="mi-shell mi-lab-layout">
          <div className="mi-lab-copy">
            <span className="mi-eyebrow">03 / THE LABORATORY</span>
            <h2 id="mi-lab-heading">Curiosity<br/>is an <em>operating</em><br/>principle.</h2>
            <p>Our laboratory investigates multidimensional reasoning, collective learning, behavioural simulation and the mathematics of dependable autonomy. Experiments are measured against explicit baselines; negative findings are part of the record.</p>
            <Link href="/research" className="mi-button mi-button-gold">Explore research <span aria-hidden="true">→</span></Link>
          </div>
          <div className="mi-lab-board">
            <div className="mi-lab-board-head"><span><i className="mi-live-dot"/> RESEARCH PROGRAMMES</span><span>MERIDIAN / LAB</span></div>
            <div className="mi-lab-programme"><span>03.1</span><div><h3>Autonomous intelligence</h3><p>Supervisory control, bounded recovery, and verified effects</p></div></div>
            <div className="mi-lab-programme"><span>03.2</span><div><h3>AI systems & evaluation</h3><p>Multidimensional reasoning, specialist models, and matched-budget evaluation</p></div></div>
            <div className="mi-lab-programme"><span>03.3</span><div><h3>Collective learning</h3><p>Living knowledge, behavioural twins, and cross-agent transfer</p></div></div>
            <div className="mi-lab-board-foot"><span>METHOD / HYPOTHESIS → EXPERIMENT → EVIDENCE</span></div>
          </div>
        </div>
      </section>

      <section className="mi-ventures mi-section" aria-labelledby="mi-ventures-heading">
        <div className="mi-shell">
          <div className="mi-section-intro"><span className="mi-eyebrow">04 / VENTURES + PRODUCTS</span><p>FROM THE LABORATORY TO THE MARKET</p></div>
          <div className="mi-split-heading"><h2 id="mi-ventures-heading">We don&apos;t only advise.<br/><span>We build businesses.</span></h2><div><p>Meridian connects research, client delivery, and venture development through the same evaluate–engineer–verify method. Each initiative is identified by its actual maturity.</p><Link className="mi-text-action" href="/products">Discover the portfolio <span aria-hidden="true">→</span></Link></div></div>
          <div className="mi-venture-grid">
            <article className="mi-venture mi-venture-mumchimp"><div className="mi-venture-top"><span>GROUP COMPANY / COMMERCE</span><span>04.1</span></div><div><div className="mi-venture-mark">m<span>.</span></div><h3>Mumchimp</h3><p>Research-backed business opportunities, built for people ready to act.</p></div><a href="https://mumchimp.com" target="_blank" rel="noopener noreferrer">Visit Mumchimp <span aria-hidden="true">↗</span></a></article>
            <article className="mi-venture mi-venture-genesis"><div className="mi-venture-top"><span>LABORATORY PRODUCT / AUTONOMY</span><span>04.2</span></div><div><div className="mi-venture-mark mi-genesis-mark">G<span>•</span></div><h3>Genesis</h3><p>The Autonomous Estate: an experimental operating system for coordinated AI agents and work.</p></div><Link href="/products">Explore the vision <span aria-hidden="true">→</span></Link></article>
            
          </div>
        </div>
      </section>

      <section className="mi-close" aria-labelledby="mi-close-heading">
        <div className="mi-shell mi-close-inner"><span className="mi-eyebrow">NEXT / WORK WITH MERIDIAN</span><h2 id="mi-close-heading">THE NEXT<br/>MOVE IS <em>YOURS.</em></h2><div className="mi-close-bottom"><p>Have an AI problem worth solving, a platform worth building or an idea worth testing? Bring it to Meridian.</p><Link href="/contact" className="mi-button mi-button-gold">Start a conversation <span aria-hidden="true">→</span></Link></div></div>
      </section>
    </>
  );
}
