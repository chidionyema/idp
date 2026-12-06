import VisionMap from "../components/VisionMap";
import { LiveEstateActivity } from "../components/LiveEstateActivity";
import { MeridianAssistant } from "../components/MeridianAssistant";
import { resolveHeartbeatHref } from "../lib/public-heartbeat.mjs";
import Link from "next/link";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Meridian Intelligence · Autonomous Learning Systems",
  description: "Meridian Intelligence researches and engineers autonomous learning systems that turn human intent into independently verified outcomes and durable organisational knowledge.",
};

const disciplines = [
  { key: "advise", title: "AI strategy & architecture", text: "Architecture and model-economics assessment, risk registers, implementation options, and clear investment decisions.", marker: "ADVISE" },
  { key: "build", title: "AI engineering & delivery", text: "Production integration, hardened delivery pipelines, observability, test harnesses, and clean operational handover.", marker: "BUILD" },
  { key: "automate", title: "Autonomous systems", text: "Agent workflow design with bounded retries, human escalation, execution traces, and verifiable outcome criteria.", marker: "AUTOMATE" },
  { key: "discover", title: "Research & experimentation", text: "Baseline-defined model evaluations, adversarial test suites, reproducible runs, and explicit failure reporting.", marker: "DISCOVER" },
];

const frontiers = [
  "Multidimensional reasoning",
  "Living knowledge",
  "Behavioural twins",
  "Adaptive intelligence",
  "Verified autonomy",
  "Mathematical synthesis",
];

const learningProducts = [
  { title: "Meridian IDE", stage: "Architecture preview", text: "A developer environment built around portable learning and your own model credentials." },
  { title: "Meridian One Brain", stage: "In development", text: "Shared organisational memory across engineering tools, teams, and autonomous agents." },
  { title: "Meridian Assurance", stage: "Design partners", text: "Governed execution, independent evaluation, and cryptographic verification." },
];

export default function HomePage() {
  const heartbeatHref = resolveHeartbeatHref(process.env);
  return (
    <>
      <section className="mi-hero mi-editorial-hero" aria-labelledby="mi-hero-title">
        <div className="mi-shell">
          <div className="mi-editorial-kicker">
            <span>MERIDIAN INTELLIGENCE · AUTONOMOUS LEARNING SYSTEMS</span>
            {heartbeatHref ? (
              <a
                href={heartbeatHref}
                target="_blank"
                rel="noopener noreferrer"
                className="mi-kicker-pulse"
              >
                <i className="mi-live-dot" aria-hidden="true" />
                Estate Heartbeat <span aria-hidden="true">↗</span>
              </a>
            ) : (
              <span>UNITED KINGDOM · GLOBAL</span>
            )}
          </div>
          <div className="mi-editorial-grid">
            <div className="mi-editorial-copy">
              <p className="mi-editorial-overline">RESEARCH · ENGINEERING · VENTURES</p>
              <h1 id="mi-hero-title" className="mi-hero-title" style={{fontSize:"clamp(2rem, 4.2vw, 4.5rem)",lineHeight:1.06,whiteSpace:"normal",overflowWrap:"break-word",letterSpacing:"-.035em",wordSpacing:"normal"}}>Intelligence that learns.<br/>Intelligence that acts.<br/><em>Intelligence that proves.</em></h1>
              <p className="mi-editorial-intro">We investigate the foundations of intelligence and engineer autonomous learning systems that turn human intent into verified outcomes and lasting organisational knowledge.</p>
              <p className="mi-editorial-preview">BYOK developer preview. Bring your own model credentials and request early access.</p>
              <div className="mi-hero-actions">
                <Link href="/contact" className="mi-button mi-button-gold">Request Developer Access <span aria-hidden="true">→</span></Link>
                <Link href="/research#playground" className="mi-button mi-button-outline">Explore the scientific playground <span aria-hidden="true">→</span></Link>
                <Link href="/consulting" className="mi-button mi-button-outline">Work with us <span aria-hidden="true">→</span></Link>
              </div>
            </div>
            <LiveEstateActivity initialHeartbeatHref={heartbeatHref} />
          </div>
          <div className="mi-editorial-footer"><span>INQUIRY · EXPERIMENT · EVIDENCE</span><a href="#mi-manifesto-title">Discover our approach <span aria-hidden="true">&darr;</span></a></div>
        </div>
      </section>

      <section className="mi-frontiers" aria-label="Current research">
        <div className="mi-shell mi-frontiers-inner">
          <div><span className="mi-eyebrow">THE LABORATORY · CURRENT AGENDA</span><h2>Six frontiers.<br/>One scientific method.</h2><Link href="/research#programmes" className="mi-text-action">Explore all research <span aria-hidden="true">→</span></Link></div>
          <div className="mi-frontiers-links">
            {frontiers.map((name)=><Link key={name} href="/research#programmes"><span aria-hidden="true">·</span>{name}<span aria-hidden="true">→</span></Link>)}
          </div>
        </div>
      </section>

      <section className="mi-manifesto" aria-labelledby="mi-manifesto-title">
        <div className="mi-shell mi-manifesto-grid">
          <p className="mi-eyebrow">MANIFESTO</p>
          <div>
            <h2 id="mi-manifesto-title">Intelligence as a discipline.<br/><em>Science with purpose.</em></h2>
            <p>Meridian works where deep research meets commercial engineering. We test ideas under real constraints and build companies from what holds up. The laboratory creates the edge. Consulting brings it to clients. Ventures take it into new markets.</p>
          </div>
          <div className="mi-manifesto-symbol" aria-hidden="true">M</div>
        </div>
      </section>

      <VisionMap />

      <section className="mi-services mi-section" aria-labelledby="mi-services-heading">
        <div className="mi-shell">
          <div className="mi-section-intro"><span className="mi-eyebrow">CONSULTANCY</span><p>FOR ORGANISATIONS BUILDING WITH AI</p></div>
          <div className="mi-split-heading"><h2 id="mi-services-heading">Serious ambition.<br/><span>Serious engineering.</span></h2><div><p>From executive decisions to production systems. We set clear acceptance criteria before writing code: architecture, cost and latency budgets, security boundaries, automated evaluation, and full operational handover.</p><Link className="mi-text-action" href="/consulting">Explore our consultancy <span aria-hidden="true">→</span></Link></div></div>
          <div className="mi-services-grid">
            {disciplines.map(d => <Link key={d.key} href="/consulting" className="mi-service-card">
              <div className="mi-service-top"><span>{d.marker}</span><span aria-hidden="true">→</span></div>
              <div><h3>{d.title}</h3><p>{d.text}</p></div>
              <div className="mi-service-rule"/>
            </Link>)}
          </div>
        </div>
      </section>

      <section className="mi-lab mi-section" aria-labelledby="mi-lab-heading">
        <div className="mi-shell mi-lab-layout">
          <div className="mi-lab-copy">
            <span className="mi-eyebrow">THE LABORATORY</span>
            <h2 id="mi-lab-heading">Curiosity<br/>is an <em>operating</em><br/>principle.</h2>
            <p>Our laboratory investigates multidimensional reasoning, collective learning, behavioural simulation, and the mathematics of dependable autonomy. Every experiment runs against an explicit baseline, and negative results stay in the record.</p>
            <Link href="/research" className="mi-button mi-button-gold">Explore research <span aria-hidden="true">→</span></Link>
          </div>
          <div className="mi-lab-board">
            <div className="mi-lab-board-head"><span><i className="mi-live-dot"/> RESEARCH PROGRAMMES</span><span>MERIDIAN LAB</span></div>
            <div className="mi-lab-programme"><span>CONTROL</span><div><h3>Autonomous intelligence</h3><p>Supervisory control, bounded recovery, and verified effects</p></div></div>
            <div className="mi-lab-programme"><span>RIGOUR</span><div><h3>AI systems & evaluation</h3><p>Multidimensional reasoning, specialist models, and matched-budget evaluation</p></div></div>
            <div className="mi-lab-programme"><span>MEMORY</span><div><h3>Collective learning</h3><p>Living knowledge, behavioural twins, and cross-agent transfer</p></div></div>
            <div className="mi-lab-board-foot"><span>METHOD · HYPOTHESIS → EXPERIMENT → EVIDENCE</span></div>
          </div>
        </div>
      </section>

      <section className="mi-ventures mi-section" aria-labelledby="mi-ventures-heading">
        <div className="mi-shell">
          <div className="mi-section-intro"><span className="mi-eyebrow">VENTURES & PRODUCTS</span><p>FROM THE LABORATORY TO THE MARKET</p></div>
          <div className="mi-split-heading"><h2 id="mi-ventures-heading">We don&apos;t stop at advice.<br/><span>We build businesses.</span></h2><div><p>Meridian connects research, client delivery, and venture building under one evaluate, engineer, and verify discipline. Every initiative states its true stage clearly.</p><Link className="mi-text-action" href="/products">Discover the portfolio <span aria-hidden="true">→</span></Link></div></div>
          <div className="mi-venture-grid">
            <article className="mi-venture mi-venture-mumchimp"><div className="mi-venture-top"><span>GROUP COMPANY</span><span>COMMERCE</span></div><div><div className="mi-venture-mark">m<span>.</span></div><h3>Mumchimp</h3><p>Research-backed business opportunities, built for people ready to act.</p></div><a href="https://mumchimp.com" target="_blank" rel="noopener noreferrer">Visit Mumchimp <span aria-hidden="true">↗</span></a></article>
            <article className="mi-venture mi-venture-genesis"><div className="mi-venture-top"><span>LABORATORY PRODUCT</span><span>AUTONOMY</span></div><div><div className="mi-venture-mark mi-genesis-mark">G<span>•</span></div><h3>Genesis</h3><p>The Autonomous Estate: an operating system for coordinated AI agents and verified engineering work.</p></div><Link href="/products">Explore the vision <span aria-hidden="true">→</span></Link></article>
          </div>
        </div>
      </section>

      <section className="mi-services mi-section" aria-labelledby="mi-learning-products">
        <div className="mi-shell">
          <div className="mi-section-intro"><span className="mi-eyebrow">AUTONOMOUS LEARNING SYSTEMS</span><p>THREE PRODUCT DIRECTIONS · ONE RESEARCH CORE</p></div>
          <div className="mi-split-heading"><h2 id="mi-learning-products">Intelligence that compounds.</h2><div><p>Three product directions shaped by our core laboratory research, developed alongside design partners.</p></div></div>
          <div className="mi-services-grid mi-services-grid-three">
            {learningProducts.map(p=><Link className="mi-service-card" href="/contact" key={p.title}><div className="mi-service-top"><span>{p.stage}</span><span aria-hidden="true">→</span></div><div><h3>{p.title}</h3><p>{p.text}</p></div><div className="mi-service-rule"/></Link>)}
          </div>
          <p><Link className="mi-text-action" href="/research#deep-learning">Explore the shared intelligence research programme <span aria-hidden="true">→</span></Link></p>
        </div>
      </section>

      <section className="mi-close" aria-labelledby="mi-close-heading">
        <div className="mi-shell mi-close-inner"><span className="mi-eyebrow">WORK WITH MERIDIAN</span><h2 id="mi-close-heading">THE NEXT<br/>MOVE IS <em>YOURS.</em></h2><div className="mi-close-bottom"><p>Have an AI problem worth solving, a platform worth building, or an idea worth testing? Bring it to Meridian.</p><Link href="/contact" className="mi-button mi-button-gold">Start a conversation <span aria-hidden="true">→</span></Link></div></div>
      </section>
      <MeridianAssistant initialHeartbeatHref={heartbeatHref} />
    </>
  );
}
