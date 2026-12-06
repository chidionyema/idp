import app from "./.open-next/worker.js";
export * from "./.open-next/worker.js";
import { contactAdmission, stampRevision } from "./lib/cloudflare-ingress.mjs";
export { ContactRateLimiter } from "./lib/cloudflare-ingress.mjs";

export default {
  async fetch(request, env, ctx) {
    const admission = await contactAdmission(request, env);
    if (admission.response) return stampRevision(admission.response, env.COMMIT_SHA);
    const response = await app.fetch(admission.request, env, ctx);
    return stampRevision(response, env.COMMIT_SHA);
  },
};
