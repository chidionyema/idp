import test from "node:test";
import assert from "node:assert/strict";
import {ContactRateLimiter,contactAdmission,stampRevision} from "../lib/cloudflare-ingress.mjs";
test("distributed quota denies sixth attempt; expiry releases capacity",async()=>{
  const map=new Map();
  const storage={transaction:fn=>fn({get:k=>map.get(k),put:(k,v)=>map.set(k,v)})};
  const limiter=new ContactRateLimiter({storage});
  for(let i=0;i<5;i++) assert.equal((await (await limiter.fetch()).json()).allowed,true);
  assert.equal((await (await limiter.fetch()).json()).allowed,false);
  map.set("hits",[Date.now()-600_001]);
  assert.equal((await (await limiter.fetch()).json()).allowed,true);
});
test("contact rejects missing authoritative ingress or limiter",async()=>{
  const req=new Request("https://site.invalid/api/contact",{method:"POST",body:"{}"});
  assert.equal((await contactAdmission(req,{})).response.status,503);
});
test("contact uses trusted client IP, refuses untrusted forwarding",async()=>{
  const req=new Request("https://site.invalid/api/contact",{method:"POST",body:"{}",headers:{"cf-connecting-ip":"192.0.2.5","x-forwarded-for":"spoofed"}});
  const env={CONTACT_RATE:{idFromName:k=>k,get:()=>({fetch:async()=>Response.json({allowed:true})})}};
  const out=await contactAdmission(req,env);
  assert.equal(out.request.headers.get("x-forwarded-for"),"192.0.2.5");
  assert.equal(await out.request.text(),"{}");
});
test("native runtime stamps exact revision",async()=>{
  const out=stampRevision(new Response("ok"),"a".repeat(40));
  assert.equal(out.headers.get("x-meridian-revision"),"a".repeat(40));
  assert.equal(await out.text(),"ok");
});
