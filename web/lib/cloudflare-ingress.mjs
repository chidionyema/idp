// Global per-client sliding window. Durable Object storage serialises attempts
// across isolates and locations; never trust a visitor-supplied forwarded address.
const WINDOW_MS=600_000;
const LIMIT=5;
const json=(status,error,headers={})=>Response.json({ok:false,error},{status,headers:{"cache-control":"no-store",...headers}});
export class ContactRateLimiter {
  constructor(state) { this.storage=state.storage; }
  async fetch() {
    const now=Date.now();
    const result=await this.storage.transaction(async tx=>{
      const recent=((await tx.get("hits"))??[]).filter(t=>t>now-WINDOW_MS);
      if(recent.length>=LIMIT) return {allowed:false,retryAfter:Math.max(1,Math.ceil((recent[0]+WINDOW_MS-now)/1000))};
      recent.push(now); await tx.put("hits",recent); return {allowed:true};
    });
    return Response.json(result);
  }
}
export async function contactAdmission(request,env) {
  if(new URL(request.url).pathname!=="/api/contact" || request.method!=="POST") return {request};
  const ip=request.headers.get("cf-connecting-ip");
  if(!ip || !env.CONTACT_RATE) return {response:json(503,"rate_limit_unavailable")};
  try {
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(ip));
    const key=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
    const response=await env.CONTACT_RATE.get(env.CONTACT_RATE.idFromName(key)).fetch("https://rate.internal/");
    if(!response.ok) throw Error("limiter unavailable");
    const verdict=await response.json();
    if(verdict.allowed!==true) {
      if(verdict.allowed!==false || !Number.isInteger(verdict.retryAfter) || verdict.retryAfter<1) throw Error("invalid limiter response");
      return {response:json(429,"rate_limited",{"Retry-After":String(verdict.retryAfter)})};
    }
    const headers=new Headers(request.headers);
    headers.set("x-forwarded-for",ip);
    headers.set("x-real-ip",ip);
    return {request:new Request(request,{headers})};
  } catch {return {response:json(503,"rate_limit_unavailable")};}
}
export function stampRevision(response,revision) {
  const headers=new Headers(response.headers);
  headers.set("x-meridian-revision",revision??"unknown");
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}
