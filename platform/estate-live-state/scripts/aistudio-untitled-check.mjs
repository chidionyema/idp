#!/usr/bin/env node
// How many real AI Studio repo names the mirror cannot name an app id for (idp#9260).
// AI Studio names an app ais-<8 hex>-<slug>, and an app that has no title yet ais-<8 hex> alone.
// Prints optimus.estate.aistudio_untitled_apps_skipped=N. 0 when every shape is an app; BLIND when the
// control shape (a titled app) is not recognised, so a broken measurement can never read as a pass.
import { appId } from "./aistudio-apps-lib.mjs";

const shapes = ["ais-8e741d78-relayops-gateway", "ais-4ce54b9b", "ais-c25dad3e"]; // titled, untitled, untitled (founder repos, 2026-12-05)
if (appId(shapes[0]) !== "8e741d78") { console.error("BLIND   the titled control shape was not recognised: the measurement is broken"); process.exit(2); }
console.log(`optimus.estate.aistudio_untitled_apps_skipped=${shapes.filter((n) => appId(n) === null).length}`);
