#!/usr/bin/env node
// The invariant the custody verdict exists for: custody that is empty, unreadable, forged or still
// holding work to operate never grades OK (idp#9317).
// Prints optimus.estate.drive_custody_fails_open=<n>, the number of such states that grade OK (must be 0).
import { gradeCustody, STATUSES } from "./drive-custody.mjs";

const res = (counts) => {
  const c = Object.fromEntries(STATUSES.map((s) => [s, counts[s] ?? 0]));
  return { artifacts: Object.values(c).reduce((a, b) => a + b, 0), counts: c };
};
const broken = [
  gradeCustody(null),                                                        // no result file
  gradeCustody({}),                                                          // a file with no shape
  gradeCustody(res({})),                                                     // custody read, nothing in it
  gradeCustody(res({ CANDIDATE: 1, REFERENCE: 6 })),                         // a bundle nobody landed
  gradeCustody(res({ NEEDS_DECISION: 1 })),                                  // a bundle that waits on the founder
  gradeCustody(res({ FAILING: 1 })),                                         // a bundle whose proof fails
  gradeCustody(res({ UNPROVEN: 1 })),                                        // nothing failed is not something passed
  gradeCustody(res({ UNPACKABLE: 1 })),                                      // a zip that cannot be read
  gradeCustody({ artifacts: 5, counts: res({ REFERENCE: 6 }).counts }),      // counts that do not add up
];
const failsOpen = broken.filter((g) => g.verdict === "OK").length;
const healthy = gradeCustody(res({ REFERENCE: 6 }));
if (healthy.verdict !== "OK") { console.error("BLIND   the healthy case did not grade OK: the measurement is broken"); process.exit(2); }
console.log(`optimus.estate.drive_custody_fails_open=${failsOpen}`);
