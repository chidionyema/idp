import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
test("Meridian homepage explicitly offers consultancy, research and ventures", () => {
  const page = read("app/page.tsx");
  for (const label of ["CONSULTANCY", "LABORATORY", "VENTURES", "Mumchimp", "Genesis"]) {
    assert.ok(page.includes(label), "missing positioning: "+label);
  }
  assert.ok(page.includes("href=\"/consulting\""));
  assert.ok(!page.includes("github.com"), "customer homepage must never link to source control");
});
test("Portfolio keeps Genesis internal and verifies a commercial route", () => {
  const p = read("app/products/page.tsx");
  assert.ok(!p.includes("github.com"), "no source links in commercial portfolio");
  assert.ok(p.includes("https://mumchimp.com"));
  assert.ok(p.includes("RESEARCH + EXPERIMENTAL OPERATIONS"));
});
test("Consultancy describes paid service families, rather than only experiments", () => {
  const c = read("app/consulting/page.tsx");
  for (const label of ["technical advisory","Applied AI engineering","Autonomous operations","Research partnerships"]) assert.ok(c.includes(label));
});
test("Robots metadata uses the canonical deploy hostname", () => {
  assert.ok(read("app/robots.ts").includes("MERIDIAN_SITE_URL"));
  assert.ok(!read("app/robots.ts").includes("meridian.ai"));
});
test("The visual system includes responsive and reduced-motion handling", () => {
  const css = read("app/merian.css");
  assert.ok(css.includes("prefers-reduced-motion"));
  assert.ok(css.includes("max-width:620px"));
});

test("Commercial routes carry the same Meridian design system and contact remains accessible", () => {
  const contact = read("app/contact/page.tsx");
  const contactMeta = read("app/contact/layout.tsx");
  const insights = read("app/writing/page.tsx");
  const approach = read("app/case-studies/page.tsx");
  for (const source of [contact, insights, approach]) {
    assert.ok(source.includes('className="mi-interior"'), "a public route escaped the branded interior");
    assert.ok(source.includes("mi-page-hero"), "missing branded page hero");
  }
  assert.ok(contact.includes('aria-invalid={Boolean(errors.email)}'));
  assert.ok(contact.includes("validateContact(form)"), "client validation must match the API");
  assert.ok(contact.includes("aria-live"), "form status must be announced");
  assert.ok(contact.includes("Your message has not been sent"), "never claim an undelivered enquiry was accepted");
  assert.ok(contactMeta.includes("Contact | Meridian Intelligence"));
  assert.ok(!contactMeta.includes("Merdian Intelligence"), "old company identity leaked into metadata");
  assert.ok(insights.includes("mi-insights-row"));
  assert.ok(approach.includes("mi-proof-band"));
});

test("The visible Meridian identity is consistent across all customer surfaces", () => {
  for (const path of ["app/page.tsx", "app/layout.tsx", "app/products/page.tsx", "components/Logo.tsx", "components/Footer.tsx", "content/site.ts"]) {
    const source = read(path);
    assert.ok(!source.includes("Merdian"), "legacy spelling in " + path);
  }
  assert.ok(read("app/layout.tsx").includes("https://meridian-intelligence-uk.vercel.app"));
});

import { posterior, trajectory, admission } from "../lib/scientific-playground.mjs";
test("Common-source likelihood is calculated before Bayes normalisation",()=>{
  const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-10);
  for(const p of [.01,.2,.95])for(const s of [.5,.95,.99])for(const f of [.01,.1,.5])for(let k=1;k<=3;k++){
    near(posterior(p,s,f,0,k),p*s**k/(p*s**k+(1-p)*f**k));
    near(posterior(p,s,f,1,k),posterior(p,s,f,0,1));
    for(const rho of [0,.05,.5,.8,1]){const a=rho*s+(1-rho)*s**k,b=rho*f+(1-rho)*f**k;near(posterior(p,s,f,rho,k),p*a/(p*a+(1-p)*b));}
  }
  near(posterior(.2,.95,.1,.8,3),.743826236250025);
  assert.equal(posterior(.5,0,0,.5,3),null);
  assert.throws(()=>posterior(2,.95,.1,0,3),RangeError);
  assert.equal(admission(false),"Independent evidence required");
  assert.equal(admission(true),"Rejected: invariant breached");
});
test("Quadratic descent separates optimum, friction, constant loss and divergence",()=>{
  for(let j=0;j<=22;j++){const eta=j*.05;const raw=trajectory(eta,12,"raw");const adaptive=trajectory(eta,12,"adaptive");assert.ok(adaptive.slice(1).every((x,i)=>x<=adaptive[i]));assert.ok(Math.abs(raw[6]-25*(1-2*eta)**12)<1e-10);}
  assert.equal(trajectory(.5,6,"adaptive")[1],0);
  assert.ok(Math.abs(trajectory(.5,6,"static")[1]-.5625)<1e-12);
  assert.ok(trajectory(1,6,"raw").every(x=>x===25));
  assert.ok(trajectory(1.05,6,"raw")[6]>25);
  assert.throws(()=>trajectory(2,6,"raw"),RangeError);
});
test("Research playground is integrated and clearly qualified",()=>{
  const p=read("app/research/page.tsx");
  for(const marker of ['id="playground"','<ScientificPlayground/>','id="deep-learning"','id="evidence-lab"','Benchmarks pending'])assert.ok(p.includes(marker));
  assert.ok(read("app/page.tsx").includes('href="/research#playground"'));
  assert.ok(!read("components/ScientificPlayground.tsx").includes("ADMISSION ELIGIBLE"));
});


test("The public hero presents the approved autonomous learning triad and truthful preview access",()=>{
  const page=read("app/page.tsx");
  const hero=page.match(/<h1 id="mi-hero-title"[\s\S]*?<\/h1>/)?.[0]??"";
  for(const line of ["Intelligence that learns.","Intelligence that acts.","Intelligence that proves."]) assert.ok(hero.includes(line),line);
  assert.ok(page.includes("MERIDIAN INTELLIGENCE · AUTONOMOUS LEARNING SYSTEMS"));
  assert.ok(page.includes('href="/contact" className="mi-button mi-button-gold">Request Developer Access'));
  assert.ok(page.includes('href="/research#playground"'));
  assert.ok(page.includes("BYOK developer preview"));
  assert.ok(!hero.includes("MADE REAL"),"retired main headline must not return");
  for(const name of ["Meridian IDE","Meridian One Brain","Meridian Assurance"]) assert.ok(page.includes(name),name);
});
