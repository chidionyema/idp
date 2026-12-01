// Test-only: resolve `typebox` to a stub, so the extension loads without a pi install.
import { register } from "node:module";
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec === "typebox") return { url: "data:text/javascript," + encodeURIComponent("const f=(...a)=>({a});export const Type=new Proxy({}, {get:()=>f});"), shortCircuit: true };
  return next(spec, ctx);
}`));
