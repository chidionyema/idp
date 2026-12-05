#!/usr/bin/env node
// The invariant the custody grade exists for: it never reads green when nothing is ingested.
// Prints optimus.estate.aistudio_custody_fails_open=<n>, the number of broken states that grade OK (must be 0).
import { gradeCustody } from "./aistudio-apps-lib.mjs";

const sha = (c) => c.repeat(40);
const apps = [{ id: "aaaaaaaa", head: sha("1"), pushed_at: "2026-11-19T00:00:00Z" }, { id: "bbbbbbbb", head: sha("2"), pushed_at: "2026-11-19T00:00:00Z" }];
const broken = [
  gradeCustody({ apps: [], custody: {} }),                                  // the App sees no AI Studio app
  gradeCustody({ apps, custody: {} }),                                      // nothing mirrored
  gradeCustody({ apps, custody: { aaaaaaaa: sha("1") } }),                  // one app not mirrored
  gradeCustody({ apps, custody: { aaaaaaaa: sha("1"), bbbbbbbb: sha("9") } }), // one app mirrored at a stale head
];
const failsOpen = broken.filter((g) => g.verdict === "OK").length;
const healthy = gradeCustody({ apps, custody: { aaaaaaaa: sha("1"), bbbbbbbb: sha("2") } });
if (healthy.verdict !== "OK") { console.error("BLIND   the healthy case did not grade OK: the measurement is broken"); process.exit(2); }
console.log(`optimus.estate.aistudio_custody_fails_open=${failsOpen}`);
