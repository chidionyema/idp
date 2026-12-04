/*
 * Which deployed portal the phone suite drives, and whether the estate has retired it (idp#9231).
 *
 * The mobile suite drives the DEPLOYED portal (PLAYWRIGHT_URL), not the pull request's build. Its
 * origin was the OKE cluster, retired with no replacement, so Cloudflare answered 525 on /face and
 * /fleet and every change to backstage/ went red on an outage it could not cause or fix. The
 * estate's resource ledger (catalog/estate-resources.json, id backstage-portal) is the one place
 * that says the portal is retired; while it says RETIRED and the suite points at that host,
 * playwright.mobile.config.ts runs retired-portal.check.ts, which proves the host has no origin.
 * Re-home the portal (status OPERATIONAL, or PLAYWRIGHT_URL elsewhere) and the phone suite runs
 * again with no edit here. An unreadable ledger never counts as retired: the phone suite runs.
 */
import fs from 'fs';
import path from 'path';

const LEDGER = path.join(__dirname, '..', '..', '..', '..', 'catalog', 'estate-resources.json');

type Resource = { id: string; status: string; where: string; what: string };

export function retiredPortal(
  baseURL: string | undefined,
  read: (p: string) => string = p => fs.readFileSync(p, 'utf8'),
): string | null {
  if (!baseURL) return null;
  let portal: Resource | undefined;
  try {
    const ledger = JSON.parse(read(LEDGER)) as { resources: Resource[] };
    portal = ledger.resources.find(r => r.id === 'backstage-portal');
  } catch {
    return null;
  }
  if (!portal || portal.status !== 'RETIRED') return null;
  const host = new URL(baseURL).host;
  return portal.where.includes(`//${host}`)
    ? `${host} is RETIRED in catalog/estate-resources.json (backstage-portal): ${portal.what}`
    : null;
}

