import Link from "next/link";
import type { Metadata } from "next";
import { site } from "@/content/site";
import { ResearchQA } from "@/components/ResearchQA";
import styles from "./research.module.css";
import { ScientificPlayground } from "@/components/ScientificPlayground";

export const metadata: Metadata = {
  title: "Research laboratory",
  description: "Meridian Intelligence investigates multidimensional reasoning, collective learning, behavioural simulation, mathematical synthesis and verified autonomy.",
};
// Public research agenda; project records are provenance, not peer-reviewed results.
const programmes = [
  { title: "Multidimensional reasoning", question: "When does exploring several independent formulations produce better decisions than a single reasoning path?", method: "Compare structured reasoning, branching search and multi-agent deliberation under matched token, time and tool budgets. Measure accuracy, cost and failure modes.", stage: "Experimental design", area: "01 / Cognition" },
  { title: "Living knowledge and collective learning", question: "Can a validated lesson improve another agent's performance on its first encounter with a related task?", method: "Compare shared memory with event-driven lesson delivery; use held-out tasks, traceable evidence and explicit retractions.", stage: "Active investigation", area: "02 / Knowledge" },
  { title: "Behavioural twins of AI agents", question: "Can inexpensive executable surrogates reproduce meaningful patterns of agent behaviour?", method: "Evaluate trace-derived models on unseen sequences and separate behavioural fidelity from policy alignment and actual task success.", stage: "Experimental design", area: "03 / Simulation" },
  { title: "Adaptive specialist intelligence", question: "Which situations benefit from adapting a model or learned state rather than retrieving more context?", method: "Compare frozen baselines, retrieval, inference-time search and bounded adaptation under matched resources. Separate weight updates from contextual learning.", stage: "Experimental design", area: "04 / Learning" },
  { title: "Verified autonomy and control", question: "Can coordinated agents continue useful work when infrastructure, authority or observations fail?", method: "Study supervisory control, bounded recovery, authenticated evidence and end-to-end effect verification using adversarial cases.", stage: "Prototype investigation", area: "05 / Systems" },
  { title: "Mathematical synthesis and scientific discovery", question: "Which structures survive translation between different domains and representations?", method: "Define representation-preserving transformations, compare candidate abstractions and search for counterexamples before generalising.", stage: "Research hypothesis", area: "06 / Mathematics" },
];
const records = [
  { title: "Knowledge recovery and indexing", kind: "Bounded experiment", a: "19", al: "Text sources", b: "6,081", bl: "Source lines", detail: "Seven original assets were preserved and hashed. The index supports lexical retrieval with links to source material.", limit: "A sample corpus, not full historical coverage or proof of semantic understanding." },
  { title: "Executable transformation prototype", kind: "Adversarial audit", a: "6/6", al: "Supplied tests passed", b: "4/4", bl: "Challenges exposed defects", detail: "Challenges exposed gaps in executable identity, obligation binding, verification and experiment isolation.", limit: "Research only. Production admission withheld. These counts describe the tested prototype." },
];
export default function ResearchPage() {
  return <div className={`mi-interior ${styles.lab}`}>
    <section className={styles.hero} aria-labelledby="research-title">
      <div className={`mi-shell ${styles.heroGrid}`}>
        <div className={styles.heroCopy}>
          <span className="mi-eyebrow">MERIDIAN / RESEARCH LABORATORY</span>
          <h1 id="research-title" aria-label="Intelligence is an open question."><span>Intelligence</span><span>is an <em>open</em></span><span>question.</span></h1>
          <p>Our research asks how intelligence can accumulate knowledge, coordinate independent systems and translate scientific insight into dependable action. We pursue mathematical foundations and empirical tests together.</p>
          <div className={styles.actions}><a className="mi-button mi-button-gold" href="#programmes">Research programmes <span aria-hidden="true">&#8595;</span></a><Link className="mi-button mi-button-outline" href="/consulting">Work with the lab <span aria-hidden="true">&#8594;</span></Link></div>
        </div>
        <figure className={styles.figure}>
          <svg viewBox="0 0 440 440" role="img" aria-labelledby="research-figure-title research-figure-desc">
            <title id="research-figure-title">Intelligence as a cycle of inquiry</title>
            <desc id="research-figure-desc">A conceptual network of observation, composition, experimentation and verification.</desc>
            {[176,120,67].map(r=><circle key={r} cx="220" cy="220" r={r} className={styles.ring}/>)}
            {[0,30,60,90,120,150].map(a=><ellipse key={a} cx="220" cy="220" rx="175" ry="70" transform={`rotate(${a} 220 220)`} className={styles.orbit}/>)}
            <path d="M220 44 L396 220 L220 396 L44 220 Z M220 44 V396 M44 220 H396" className={styles.axis}/>
            {[[220,44],[396,220],[220,396],[44,220],[344,96],[96,344],[96,96],[344,344]].map(([x,y],i)=><circle key={i} cx={x} cy={y} r={i<4?5:3} className={styles.node}/>)}
            <circle cx="220" cy="220" r="25" className={styles.core}/><circle cx="220" cy="220" r="9" className={styles.node}/>
            <g className={styles.svgLabels}><text x="220" y="25" textAnchor="middle">OBSERVE</text><text x="411" y="205" textAnchor="end">COMPOSE</text><text x="220" y="425" textAnchor="middle">TEST</text><text x="29" y="205">VERIFY</text></g>
          </svg>
          <figcaption>FIG. 01 / Conceptual model of inquiry, not operational telemetry.</figcaption>
        </figure>
      </div>
    </section>
    <section id="programmes" className={`mi-shell ${styles.section}`} aria-labelledby="programme-title">
      <div className={styles.sectionHead}><span className="mi-eyebrow">01 / CURRENT RESEARCH AGENDA</span><h2 id="programme-title">Six frontiers.<br/>One scientific method.</h2></div>
      <p className={styles.agendaIntro}>Updated 2 December 2026. These programmes state our current questions and proposed methods, not validated performance claims. Publication of findings follows evidence review and protection of unpublished intellectual property.</p><div className={styles.programmes}>{programmes.map(r=><article key={r.title} className={styles.programme}><div className={styles.recordMeta}><span>{r.area}</span><span>{r.stage}</span></div><h3>{r.title}</h3><p className={styles.question}>{r.question}</p><p>{r.method}</p></article>)}</div>
    </section>
    <section className={`mi-shell ${styles.section}`} aria-labelledby="evidence-title">
      <div className={styles.sectionHead}><span className="mi-eyebrow">02 / RESEARCH RECORD</span><h2 id="evidence-title">What we have tested.</h2><p>Selected earlier internal experiments (30 November 2026). These are retained as historical records, not presented as the latest findings.</p></div>
      <div className={styles.evidenceGrid}>{records.map(r=><article key={r.title} className={styles.evidence}><div className={styles.recordMeta}><time dateTime="2026-11-30">30 NOV 2026</time><span>{r.kind}</span></div><h3>{r.title}</h3><div className={styles.metrics}><div><strong>{r.a}</strong><span>{r.al}</span></div><div><strong>{r.b}</strong><span>{r.bl}</span></div></div><p>{r.detail}</p><p className={styles.limit}>{r.limit}</p></article>)}</div>
    </section>
    <section className={`mi-shell ${styles.section}`} aria-labelledby="methods-title"><div className={styles.sectionHead}><span className="mi-eyebrow">03 / ENGINEERING METHODS</span><h2 id="methods-title">Research in practice.</h2></div><div className={styles.methods}>{site.research.map(r=><article key={r.title}><span className="mi-eyebrow">{r.kind}</span><h3>{r.title}</h3><p>{r.blurb}</p><Link href={r.href || "/contact"}>{r.href ? "Read the note" : "Discuss the research"} <span aria-hidden="true">&#8594;</span></Link></article>)}</div></section>
    <section id="deep-learning" className={`mi-shell ${styles.section}`} aria-labelledby="deep-learning-title"><div className={styles.sectionHead}><span className="mi-eyebrow">04 / DEEP LEARNING LABORATORY</span><h2 id="deep-learning-title">Specialised intelligence. Deterministic boundaries.</h2></div><p>Neural intelligence proposes. Mathematical evidence evaluates. Architectural invariants govern. Verified experience informs subsequent learning. These six models are research directions, not deployed products.</p><div className={styles.programmes}><article className={styles.programme}><span className="mi-eyebrow">M-01 / PROPOSED MODEL</span><h3>Structural intelligence</h3><p>Graph representation and contrastive learning; transfer validated corrections to unseen architectures.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">M-02 / PROPOSED MODEL</span><h3>Negative foresight</h3><p>Time-series prediction of degradation and resource exhaustion.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">M-03 / PROPOSED MODEL</span><h3>Epistemic intelligence</h3><p>Calibrated classification of unsupported claims and contradictory evidence.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">M-04 / PROPOSED MODEL</span><h3>Semantic intelligence</h3><p>Specialised embeddings and reranking for code, intent and knowledge.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">M-05 / PROPOSED MODEL</span><h3>Operational world model</h3><p>Learned state transitions and counterfactual simulation.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">M-06 / PROPOSED MODEL</span><h3>Native language model</h3><p>Small adapted open-weight model for resource-efficient continuity.</p></article></div><h3>Governed learning lifecycle</h3><p>Experience acquisition → data science and lineage → versioned datasets → training → independent evaluation → evidence admission → bounded inference → operational feedback. Candidate tools include PyTorch, PEFT, DuckDB, Polars and ONNX Runtime; dependencies and licences require review before deployment.</p></section>
    <section id="playground" className={`mi-shell ${styles.section}`} aria-labelledby="playground-title"><div className={styles.sectionHead}><span className="mi-eyebrow">05 / SCIENTIFIC PLAYGROUND</span><h2 id="playground-title">Explore the mathematics.</h2><p>Deterministic browser demonstrations, not live telemetry or production certification.</p></div><ScientificPlayground/></section>
    <section id="evidence-lab" className={`mi-shell ${styles.section}`} aria-labelledby="protocols-title"><div className={styles.sectionHead}><span className="mi-eyebrow">06 / EXPERIMENTAL PROTOCOLS</span><h2 id="protocols-title">Evidence before claims.</h2><p>Proposed evaluation protocols. Benchmarks pending; no results or certificates are claimed.</p></div><div className={styles.programmes}><article className={styles.programme}><span className="mi-eyebrow">PROPOSED EXPERIMENT</span><h3>Structural transfer</h3><p>Repository-disjoint holdout; compare retrieval baselines and unseen failure-class outcomes.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">PROPOSED EXPERIMENT</span><h3>Persistent memory</h3><p>Paired tasks against stateless resets; count repeated failures.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">PROPOSED EXPERIMENT</span><h3>Multi-agent assurance</h3><p>Seeded defects against single-agent review; measure false acceptance and rejection.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">PROPOSED EXPERIMENT</span><h3>Intelligent routing</h3><p>Matched acceptance tasks; cost per independently verified outcome.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">PROPOSED EXPERIMENT</span><h3>Dreaming</h3><p>Chronological holdout; measure proactive failure anticipation recall.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">PROPOSED EXPERIMENT</span><h3>Intent conservation</h3><p>Compare contract preservation with unconstrained prompt chaining.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">PROPOSED EXPERIMENT</span><h3>Harness interchangeability</h3><p>Cross-harness continuation; measure validated knowledge retention.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">PROPOSED EXPERIMENT</span><h3>Control systems</h3><p>Fault injection against uncoordinated retries; measure recovery and stability.</p></article>
<article className={styles.programme}><span className="mi-eyebrow">PROPOSED EXPERIMENT</span><h3>Deep learning</h3><p>Out-of-time generalisation against statistical baselines.</p></article></div></section>
    <section className="mi-proof-band"><div className="mi-shell"><span className="mi-eyebrow">OUR SCIENTIFIC METHOD</span><div className="mi-proof-grid"><div><h3>Hypothesise.</h3><p>Define the question and comparison before an experiment.</p></div><div><h3>Falsify.</h3><p>Seek evidence against our assumptions and retain negative findings.</p></div><div><h3>Translate.</h3><p>Turn supported findings into engineering decisions and new questions.</p></div></div></div></section>
    <section className="mi-section mi-research-section"><div className="mi-shell mi-research-qa"><span className="mi-eyebrow">07 / PUBLISHED NOTES</span><h2>Ask better questions.</h2><p>Search our technical articles. Results point to written sources, not independent verification.</p><ResearchQA /></div></section>
  </div>;
}
