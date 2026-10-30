// pi-harness-preflight — no session runs on a harness the estate cannot prove.
//
// WHY THIS EXISTS. The founder's Decision C (2026-10-30) is exact: "a session refuses to
// execute if the installed extension hash differs from origin/main". pi loads its extensions
// from ~/.pi/agent/extensions, and those bytes were copied there by hand -- four real
// capabilities existed only on one machine, the repo did not know they existed, and no session
// could say whether the harness it was running was the harness the estate published. A gate
// that cannot fail is not a gate, and a harness that cannot be proven is a harness nobody can
// reproduce.
//
// WHAT THIS IS. One session_start hook that runs bin/pi-harness-verify --quiet and reads its
// exit code. Zero = the installed harness is byte-identical to origin/main, the session runs.
// One = drift, and the session is refused: every tool is taken away, so an unproven harness
// cannot act. Two = the verifier could not answer (no repo, no ref); the session continues and
// says so loudly, because a fence a correct machine cannot satisfy is an outage (R38) -- the
// difference between "the harness is wrong" and "the harness could not be measured" is the
// difference between a refusal and an outage.
//
// THE VERIFIER IS ONE DOOR. bin/pi-harness-verify and bin/pi-harness-sync share the mapping in
// platform/estate/pi_harness/contract.py. This hook never hashes anything itself: it reads the
// door's verdict, so the gate and the sync can never disagree about what "the harness" means.
//
// FAIL-OPEN ON ITS OWN ERRORS, LOUDLY. Every failure path here returns without blocking and
// prints why. Fail-open is not silence.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const REPO = process.env.ESTATE_IDP_REPO ?? path.join(homedir(), "Documents", "code", "idp");
const VERIFY = path.join(REPO, "bin", "pi-harness-verify");
const REF = process.env.ESTATE_PI_HARNESS_REF ?? "origin/main";
const TIMEOUT_MS = 60_000;

/** Run the verifier and return its exit code. 2 means "could not answer". */
async function verify(): Promise<{ code: number; out: string }> {
  if (!existsSync(VERIFY)) {
    return { code: 2, out: `${VERIFY} is not there` };
  }
  return new Promise<{ code: number; out: string }>((resolve) => {
    let settled = false;
    const finish = (code: number, out: string) => {
      if (!settled) {
        settled = true;
        resolve({ code, out });
      }
    };
    execFile(
      "python3",
      [VERIFY, "--quiet", "--ref", REF],
      { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && typeof (err as { code?: unknown }).code === "number") {
          finish((err as { code: number }).code, `${stdout}${stderr}`.trim());
          return;
        }
        if (err) {
          finish(2, String(err));
          return;
        }
        finish(0, stdout.trim());
      },
    );
  });
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (event, ctx) => {
    const result = await verify();

    if (result.code === 0) {
      console.log(`[pi-harness-preflight] cleared: the installed harness matches ${REF}.`);
      return;
    }

    if (result.code === 2) {
      console.log(
        `[pi-harness-preflight] could not measure the harness (not refusing): ${result.out}`,
      );
      return;
    }

    // Drift. The harness on disk is not the harness the estate published, so the session is
    // refused: no tools, no actions on an unproven base.
    pi.setActiveTools([]);
    console.log(
      `[pi-harness-preflight] BLOCKED session: the installed harness differs from ${REF}. ` +
        `Run bin/pi-harness-sync, then start a new session.`,
    );
    console.log(result.out);
    ctx.ui?.notify?.(
      `pi harness drift: the installed extensions differ from ${REF}. This session has no tools until bin/pi-harness-sync runs.`,
      "error",
    );
    return;
  });
}
