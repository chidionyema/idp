#!/usr/bin/env node
// 1 unless the lifeboat's web-task door compiles a packet, refuses without its own secret, and returns a proposal
// as PROPOSED_UNTRUSTED (idp#8430). Prints optimus.web_agent.task_door_not_serving=0|1. In-process: it proves the
// door's logic; the live probe is /health web_task on the edge (sync:web-task-door). BLIND (exit 2) if unmeasurable.
import { createHash } from "node:crypto";
import worker from "../src/index.js";

const SECRET = "optimus-secret";
const content = "export const x = 1;\n";
const blob = createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex");
const sha = (t) => createHash("sha256").update(t).digest("hex");
const body = { taskId: "OPT-001", instructionId: "FIR-06", issue: 8430, sourceSha: "a".repeat(40), owner: "optimus", acceptance: "proposal only", files: [{ path: "src/x.ts", blobSha: blob, mode: "100644", content, sha256: sha(content) }] };
const call = (path, payload, key) => worker.fetch(new Request(`https://lifeboat.test${path}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(payload) }), { LIFEBOAT_KEY: SECRET });
let bad = 0;
const open = await call("/v1/web-task", body, "wrong");
if (open.status !== 401) bad += 1; // a wrong key must never compile
const made = await call("/v1/web-task", body, SECRET);
const packet = (await made.json()).packet;
if (made.status !== 200 || packet?.schema !== "MERIDIAN-TASK-V1") { console.error("BLIND   the door did not compile a valid task"); process.exit(2); }
const next = "export const x = 2;\n";
const v = await call("/v1/web-task/validate", { packet, proposal: { schema: "MERIDIAN-PATCH-V1", task_id: packet.task_id, base_sha: packet.source_sha, files: [{ path: "src/x.ts", mode: "100644", content: next, sha256: sha(next) }] } }, SECRET);
if ((await v.json()).result?.status !== "PROPOSED_UNTRUSTED") bad += 1;
console.log(`optimus.web_agent.task_door_not_serving=${bad > 0 ? 1 : 0}`);
