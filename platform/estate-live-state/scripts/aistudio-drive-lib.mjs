// Pulls the founder's Google AI Studio folder from Google Drive into private Git custody.
// AI Studio keeps every app and prompt in Drive; exporting to GitHub is a manual button, so
// this reads Drive directly. Runs in GitHub Actions on a schedule; never on a device.
// Library: run() pulls the folder into outDir; the CLI is scripts/aistudio-drive.mjs.
import { mkdir, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

const API = "https://www.googleapis.com/drive/v3";
const FOLDER = "application/vnd.google-apps.folder";
const EXPORTS = {
  "application/vnd.google-apps.document": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
  "application/vnd.google-apps.spreadsheet": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
  "application/vnd.google-apps.presentation": ["application/vnd.openxmlformats-officedocument.presentationml.presentation", ".pptx"],
};

export const safeName = (n) => {
  const s=String(n).replace(/[\/\\\x00-\x1f\x7f]/g,"_").replace(/^\.+$/,"_").slice(0,180)||"_";
  return /^\.git(?:$|modules$|attributes$|ignore$)/i.test(s) ? "_"+s : s;
};

export function plan(files) {
  // files: [{id,name,mimeType,path}] -> [{id, rel, mode: "media"|"export"|"skip", exportMime}]
  return files.map((f) => {
    if (f.mimeType === FOLDER) return null;
    if (EXPORTS[f.mimeType]) {
      const [mime, ext] = EXPORTS[f.mimeType];
      return { ...f, rel: f.path + ext, mode: "export", exportMime: mime };
    }
    if (String(f.mimeType).startsWith("application/vnd.google-apps.")) return { ...f, rel: f.path, mode: "skip" };
    return { ...f, rel: f.path, mode: "media" };
  }).filter(Boolean);
}

async function api(token, url, fetchFn, raw = false) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetchFn(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
    if (res.ok) return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await new Promise((r) => setTimeout(r, attempt * 5000)); continue; }
    throw new Error(`DRIVE_HTTP_${res.status} ${url.split("?")[0]}`);
  }
}

async function list(token,q,fetchFn) {
  const out=[], ids=new Set(), pages=new Set();
  let page="";
  do {
    if(pages.has(page)||pages.size>=1000)throw Error("DRIVE_PAGINATION_INCOMPLETE");
    pages.add(page);
    const u=API+"/files?q="+encodeURIComponent(q)+"&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&fields="+
      encodeURIComponent("nextPageToken,incompleteSearch,files(id,name,mimeType,createdTime,modifiedTime,version,headRevisionId,md5Checksum,sha256Checksum,size,shortcutDetails)")+
      (page?"&pageToken="+encodeURIComponent(page):"");
    const r=await api(token,u,fetchFn);
    if(r.incompleteSearch===true||!Array.isArray(r.files))throw Error("DRIVE_INCOMPLETE_SEARCH");
    for(const f of r.files){
      if(!/^[A-Za-z0-9_-]+$/.test(f.id??"")||typeof f.name!=="string"||typeof f.mimeType!=="string"||ids.has(f.id))throw Error("DRIVE_INVALID_OR_DUPLICATE_ITEM");
      ids.add(f.id);out.push(f);
    }
    if(r.nextPageToken!=null&&typeof r.nextPageToken!=="string")throw Error("DRIVE_INVALID_PAGE_TOKEN");
    page=r.nextPageToken||"";
  }while(page);
  return out;
}
export async function walk(token,root,fetchFn,prefix="",visited=new Set()) {
  if(visited.has(root))throw Error("DRIVE_FOLDER_CYCLE");
  visited.add(root);
  const kids=await list(token,"'"+root+"' in parents and trashed=false",fetchFn);
  const out=[],used=new Set();
  for(const k of kids.sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id))){
    const base=safeName(k.name);let n=base;
    if(used.has(n))n=base+"~"+k.id.slice(0,8);
    if(used.has(n))n=base+"~"+k.id;
    if(used.has(n))throw Error("DRIVE_PATH_COLLISION");
    used.add(n);
    const path=prefix?prefix+"/"+n:n;
    out.push({...k,path});
    if(k.mimeType===FOLDER)out.push(...await walk(token,k.id,fetchFn,path,visited));
  }
  return out;
}
async function inventory(token,names,fetchFn) {
  const byId=new Map();
  for(const name of names){
    const escaped=name.replace(/\\/g,"\\\\").replace(/'/g,"\\'");
    for(const r of await list(token,"name='"+escaped+"' and mimeType='"+FOLDER+"' and trashed=false",fetchFn))byId.set(r.id,r);
  }
  const roots=[...byId.values()].sort((a,b)=>a.id.localeCompare(b.id));
  const items=[], rootPaths=new Set(), seen=new Set();
  for(const root of roots){
    let base=roots.length>1?safeName(root.name)+"~"+root.id.slice(0,8):safeName(root.name);
    if(rootPaths.has(base))base=safeName(root.name)+"~"+root.id;
    if(rootPaths.has(base))throw Error("DRIVE_ROOT_COLLISION");
    rootPaths.add(base);
    for(const f of await walk(token,root.id,fetchFn,base)){
      if(seen.has(f.id))throw Error("DRIVE_DUPLICATE_FILE_ID");
      seen.add(f.id);items.push(f);
    }
  }
  return {roots,items:items.sort((a,b)=>a.path.localeCompare(b.path)||a.id.localeCompare(b.id))};
}
const fingerprint=i=>JSON.stringify({roots:i.roots.map(r=>r.id),items:i.items.map(f=>[f.id,f.path,f.mimeType,f.createdTime??null,f.modifiedTime??null,f.version??null,f.headRevisionId??null,f.size??null,f.md5Checksum??null,f.sha256Checksum??null])});
const sha256=b=>createHash("sha256").update(b).digest("hex");
export async function run({token,outDir,names,expectedRootIds=[],fetchFn=fetch}) {
  const observedAt=new Date().toISOString();
  if(!Array.isArray(expectedRootIds)||expectedRootIds.some(id=>!/^[A-Za-z0-9_-]+$/.test(id))||new Set(expectedRootIds).size!==expectedRootIds.length)throw Error("INVALID_EXPECTED_ROOTS");
  const before=await inventory(token,names,fetchFn);
  const roots=before.roots;
  const result={files:0,skipped:0,newest:null,roots:roots.length,expected_roots:expectedRootIds.length,roots_verified:false,native_workspace_verified:false,observed_at:observedAt};
  if(!roots.length)return {...result,verdict:"NO_AISTUDIO_FOLDER_VISIBLE"};
  if(!expectedRootIds.length||expectedRootIds.some(id=>!roots.some(r=>r.id===id)))return {...result,verdict:"DRIVE_ROOTS_UNVERIFIED"};
  result.roots_verified=true;
  const planned=plan(before.items);
  if(!planned.length)return {...result,verdict:"NO_AISTUDIO_FILES_VISIBLE"};
  const paths=new Set(before.items.filter(f=>f.mimeType===FOLDER).map(f=>f.path));
  await rm(outDir,{recursive:true,force:true});
  const manifest=[];
  for(const f of planned){
    let rel=f.rel;
    if(paths.has(rel))rel+="~"+f.id;
    if(paths.has(rel))throw Error("DRIVE_EXPORT_PATH_COLLISION");
    paths.add(rel);
    const entry={id:f.id,name:f.name,path:rel,mimeType:f.mimeType,createdTime:f.createdTime??null,modifiedTime:f.modifiedTime??null,version:f.version??null,headRevisionId:f.headRevisionId??null,source_md5:f.md5Checksum??null,source_sha256:f.sha256Checksum??null,representation:f.mode==="export"?f.exportMime:f.mode==="media"?"original-bytes":"metadata-only",stored:false};
    if(f.mode==="skip"){entry.reason="UNSUPPORTED_NATIVE_TYPE";manifest.push(entry);continue;}
    try{
      const url=f.mode==="export"?API+"/files/"+f.id+"/export?mimeType="+encodeURIComponent(f.exportMime):API+"/files/"+f.id+"?alt=media&supportsAllDrives=true";
      const bytes=await api(token,url,fetchFn,true);
      const digest=sha256(bytes);
      if(f.mode==="media"&&((f.sha256Checksum&&digest!==f.sha256Checksum.toLowerCase())||(f.md5Checksum&&createHash("md5").update(bytes).digest("hex")!==f.md5Checksum.toLowerCase())||(f.size!=null&&String(bytes.length)!==String(f.size))))throw Error("MEDIA_DIGEST_OR_LENGTH_MISMATCH");
      const dest=join(outDir,rel);
      await mkdir(dirname(dest),{recursive:true});
      await writeFile(dest,bytes,{flag:"wx"});
      Object.assign(entry,{bytes:bytes.length,sha256:digest,stored:true});
    }catch(e){entry.reason=String(e.message??"CAPTURE_FAILED").split(" ")[0];}
    manifest.push(entry);
  }
  const after=await inventory(token,names,fetchFn);
  if(fingerprint(before)!==fingerprint(after))return {...result,verdict:"DRIVE_CHANGED_DURING_CAPTURE"};
  manifest.sort((a,b)=>a.path.localeCompare(b.path));
  await mkdir(outDir,{recursive:true});
  const body=JSON.stringify({schema:"meridian.aistudio.drive-custody.v2",coverage:"current observed Drive roots and file representations; native history not certified",native_workspace_verified:false,roots:roots.map(r=>({id:r.id,name:r.name,createdTime:r.createdTime??null,modifiedTime:r.modifiedTime??null})),expected_root_ids:[...expectedRootIds].sort(),files:manifest},null,2)+"\n";
  await writeFile(join(outDir,".aistudio-manifest.json"),body,{flag:"wx"});
  const files=manifest.filter(f=>f.stored).length,skipped=manifest.length-files;
  return {...result,verdict:skipped?"PARTIAL_CUSTODY":"OK",files,skipped,newest:manifest.map(m=>m.modifiedTime).filter(Boolean).sort().pop()||null,manifest_sha256:sha256(Buffer.from(body))};
}
