import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = function(p) { return readFileSync(new URL("../" + p, import.meta.url), "utf8"); };
test("Meridian homepage explicitly offers consultancy, research and ventures", function() {
  const page = read("app/page.tsx");
  for (const label of ["CONSULTANCY", "LABORATORY", "VENTURES", "Mumchimp", "Genesis"]) {
    assert.ok(page.includes(label), "missing positioning: "+label);
  }
  assert.ok(page.includes('href="/consulting"'));
  assert.ok(!page.includes("github.com"), "customer homepage must never link to source control");
});
test("Portfolio keeps Genesis internal and verifies a commercial route", function() {
  const p = read("app/products/page.tsx");
  assert.ok(!p.includes("github.com"), "no source links in commercial portfolio");
  assert.ok(p.includes("https://mumchimp.com"));
  assert.ok(p.includes("RESEARCH + EXPERIMENTAL OPERATIONS"));
});
test("Consultancy describes paid service families, rather than only experiments", function() {
  const c = read("app/consulting/page.tsx");
  for (const label of ["technical advisory","Applied AI engineering","Autonomous operations","Research partnerships"]) assert.ok(c.includes(label));
});
test("Robots metadata uses the canonical deploy hostname", function() {
  assert.ok(read("app/robots.ts").includes("MERIDIAN_SITE_URL"));
  assert.ok(!read("app/robots.ts").includes("meridian.ai"));
});
test("The visual system includes responsive and reduced-motion handling", function() {
  const css = read("app/merian.css");
  assert.ok(css.includes("prefers-reduced-motion"));
  assert.ok(css.includes("max-width:620px"));
});

test("Commercial routes carry the same Meridian design system and contact remains accessible", function() {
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

test("The visible Meridian identity is consistent across all customer surfaces", function() {
  for (const path of ["app/page.tsx", "app/layout.tsx", "app/products/page.tsx", "components/Logo.tsx", "components/Footer.tsx", "content/site.ts"]) {
    const source = read(path);
    assert.ok(!source.includes("Merdian"), "legacy spelling in " + path);
  }
  assert.ok(read("app/layout.tsx").includes("MERIDIAN_SITE_URL"));
  assert.ok(!read("app/layout.tsx").includes(".vercel.app"));
});

import { posterior, trajectory, admission } from "../lib/scientific-playground.mjs";
test("Common-source likelihood is calculated before Bayes normalisation",function(){
  const near=function(a,b){assert.ok(Math.sign(1e-10-Math.abs(a-b))===1);};
  for(const p of [.01,.2,.95])for(const s of [.5,.95,.99])for(const f of [.01,.1,.5])for(const k of [1,2,3]){
    near(posterior(p,s,f,0,k),p*s**k/(p*s**k+(1-p)*f**k));
    near(posterior(p,s,f,1,k),posterior(p,s,f,0,1));
    for(const rho of [0,.05,.5,.8,1]){const a=rho*s+(1-rho)*s**k,b=rho*f+(1-rho)*f**k;near(posterior(p,s,f,rho,k),p*a/(p*a+(1-p)*b));}
  }
  near(posterior(.2,.95,.1,.8,3),.743826236250025);
  assert.equal(posterior(.5,0,0,.5,3),null);
  assert.throws(function(){return posterior(2,.95,.1,0,3);},RangeError);
  assert.equal(admission(false),"Independent evidence required");
  assert.equal(admission(true),"Rejected: invariant breached");
});
test("Quadratic descent separates optimum, friction, constant loss and divergence",function(){
  for(const j of Array.from({length:23},function(_,i){return i;})){const eta=j*.05;const raw=trajectory(eta,12,"raw");const adaptive=trajectory(eta,12,"adaptive");assert.ok(adaptive.slice(1).every(function(x,i){return Math.sign(adaptive[i]-x)!==-1;}));assert.ok(Math.sign(1e-10-Math.abs(raw[6]-25*(1-2*eta)**12))===1);}
  assert.equal(trajectory(.5,6,"adaptive")[1],0);
  assert.ok(Math.sign(1e-12-Math.abs(trajectory(.5,6,"static")[1]-.5625))===1);
  assert.ok(trajectory(1,6,"raw").every(function(x){return x===25;}));
  assert.ok(Math.sign(trajectory(1.05,6,"raw")[6]-25)===1);
  assert.throws(function(){return trajectory(2,6,"raw");},RangeError);
});
test("Research playground is integrated and clearly qualified",function(){
  const p=read("app/research/page.tsx");
  for(const marker of ['id="playground"',String.fromCharCode(60)+'ScientificPlayground/'+String.fromCharCode(62),'id="deep-learning"','id="evidence-lab"','Benchmarks pending'])assert.ok(p.includes(marker));
  assert.ok(!read("components/ScientificPlayground.tsx").includes("ADMISSION ELIGIBLE"));
});

test("Research sections have unique deep-learning, playground and evidence-lab anchors", function() {
  const page = read("app/research/page.tsx");
  for (const id of ["deep-learning", "playground", "evidence-lab"]) assert.equal(page.split('id="' + id + '"').length - 1, 1, id);
});

test("Public homepage has the product-led headline and truthful developer preview", function() {
  const page = read("app/page.tsx");
  const headline = page.split('id="mi-hero-title"')[1].split(String.fromCharCode(60)+'/h1'+String.fromCharCode(62))[0];
  for (const marker of ["Intelligent systems,","software and computing","infrastructure."]) assert.ok(headline.includes(marker),marker);
  for (const marker of ["MERIDIAN INTELLIGENCE · TECHNOLOGY","Autonomous Systems","AI Assistant","Agent Cloud","Machine Intelligence","Meridian IDE","Meridian One Brain","Meridian Assurance","BYOK developer preview","Request Developer Access",'href="/research#playground"']) assert.ok(page.includes(marker),marker);
  assert.ok(!headline.includes("MADE REAL"));
});


test("canonical metadata configuration crosses the build/runtime boundary in preview and deployment",()=>{
  const release=readFileSync(new URL("../../.github/workflows/merdian-public-release.yml",import.meta.url),"utf8");
  const edge=readFileSync(new URL("../../.github/workflows/public-sites-edge.yml",import.meta.url),"utf8");
  assert.match(release,/wrangler dev[^\n]+--var "MERIDIAN_SITE_URL:\$MERIDIAN_SITE_URL"/);
  assert.match(edge,/wrangler deploy[^\n]+--var "MERIDIAN_SITE_URL:https:\/\/\$zone"/);
  assert.match(release,/MERIDIAN_CANARY_ORIGINS=http:\/\/127\.0\.0\.1:8792 node scripts\/merdian-public-canary\.mjs/);
});
