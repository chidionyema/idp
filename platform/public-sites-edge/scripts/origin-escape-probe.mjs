// optimus.public_sites_edge.upstream_origin_escapes (idp#9048).
// Drives the real handleRequest with adversarial request paths against a stub
// upstream and counts every outbound request whose origin is not a configured
// upstream. 0 = the edge preserves its configured origin; >0 = open proxy.
//   node platform/public-sites-edge/scripts/origin-escape-probe.mjs
import { pathToFileURL } from "node:url";
import { handleRequest } from "../src/index.mjs";

export const ADVERSARIAL_PATHS = [
  "//evil.example/x?q=1",
  "/\\evil.example/x",
  "/\\/evil.example/x",
  "/..//evil.example/x",
  "/./%2e%2e//evil.example/x",
  "/%2e%2e//evil.example",
  "///evil.example/x",
  "/%2F%2Fevil.example/x",
  "/@evil.example/x",
  "/:@evil.example/x",
  "/\t//evil.example/x",
  "/https://evil.example/x",
  "/%0d%0aHost:%20evil.example/x",
];

export const PROBE_ENV = {
  COMMIT_SHA: "probe",
  ESTATE_ZONE: "example-meridian.test",
  BRAND_ZONE: "mumchimp.test",
  MERIDIAN_ORIGINS: "https://origin-primary.test,https://origin-backup.test",
  MUMCHIMP_CONCIERGE_ORIGIN: "https://concierge-modal.test",
};

const ALLOWED = new Set([
  "https://origin-primary.test",
  "https://origin-backup.test",
  "https://concierge-modal.test",
]);

export async function countEscapes() {
  const escapes = [];
  for (const host of ["example-meridian.test", "concierge.mumchimp.test"]) {
    for (const p of ADVERSARIAL_PATHS) {
      const fetchImpl = async (req) => {
        const o = new URL(req.url).origin;
        if (!ALLOWED.has(o)) escapes.push({ host, path: p, origin: o });
        return new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } });
      };
      await handleRequest(new Request(`https://${host}${p}`), PROBE_ENV, fetchImpl);
    }
  }
  return escapes;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const escapes = await countEscapes();
  for (const e of escapes) console.error(`ESCAPE ${e.host}${JSON.stringify(e.path)} -> ${e.origin}`);
  console.log(`optimus.public_sites_edge.upstream_origin_escapes=${escapes.length}`);
}
