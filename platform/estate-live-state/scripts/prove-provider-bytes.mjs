// Compare provider-returned module bytes, never a self-reported digest.
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {pathToFileURL} from "node:url";
import {resolve,basename} from "node:path";
const digest=x=>createHash("sha256").update(x).digest("hex");
export async function remoteBytes(response,entry,expected){
 if(!response.ok)throw Error("REMOTE_CONTENT_HTTP_"+response.status);
 const type=response.headers.get("content-type")??"";
 let bytes;
 if(/^multipart\/(?:form-data|mixed)\s*;/i.test(type)){
  const form=await new Response(response.body,{headers:{"content-type":type.replace(/^multipart\/mixed/i,"multipart/form-data")}}).formData();
  const parts=[...form.entries()].filter(([name])=>name!=="metadata");
  if(parts.length!==1||typeof parts[0][1]==="string"||(parts[0][0]!==entry&&parts[0][1].name!==entry))throw Error("REMOTE_MODULE_SET_UNVERIFIED");
  bytes=Buffer.from(await parts[0][1].arrayBuffer());
 }else if(/^(?:application\/(?:javascript|octet-stream|ecmascript)|text\/(?:javascript|plain|ecmascript))(?:;|$)/i.test(type))bytes=Buffer.from(await response.arrayBuffer());
 else throw Error("REMOTE_CONTENT_FORMAT_UNVERIFIED");
 const got=digest(bytes);if(got!==expected)throw Error("REMOTE_ARTIFACT_DIGEST_MISMATCH");
 return {schema:"meridian.release.provider-byte-witness.v1",artifact_sha256:got,bytes:bytes.length,source:"cloudflare-content-v2",operational_certified:false};
}
async function main(){
 const [script,entry,expected]=process.argv.slice(2),account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
 if(!["estate-live-state","estate-live-state-staging"].includes(script)||!/^[a-f0-9]{64}$/.test(expected??"")||!/^[a-f0-9]{32}$/.test(account??"")||!token)throw Error("PROVIDER_WITNESS_INPUTS_INVALID");
 if(digest(await readFile(entry))!==expected)throw Error("LOCAL_ARTIFACT_DIGEST_MISMATCH");
 const r=await fetch("https://api.cloudflare.com/client/v4/accounts/"+account+"/workers/scripts/"+script+"/content/v2",{headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(20000)});
 console.log(JSON.stringify({...await remoteBytes(r,basename(entry),expected),script}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
