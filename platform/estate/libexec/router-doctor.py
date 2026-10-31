#!/usr/bin/env python3
"""router-doctor -- diagnose the laptop router (bin/litellm-local, 127.0.0.1:4000) in seconds,
heal what a machine can heal, and print the one exact fix for what it cannot.

    router-doctor.py [heal|diagnose|watch]   heal is the default; diagnose never changes anything;
                                             watch = heal, silent when OK (launchd, every 120s)

Every known failure is an entry in the FAULTS registry: id, detector, bounded remedy, the
remedies that are FORBIDDEN for it, and the falsifier that proves the remedy. The forbidden list
is enforced at run time by the primitives themselves, not by a comment. Every check runs: a
failing check no longer hides the checks after it, and a check whose prerequisite failed is
skipped because its measurement would be meaningless. A fault healed again inside its cooldown
(10 minutes) is ESCALATED, not healed a second time -- a repeated heal is a symptom, not a fix.

Exit 0 = every check passed (or was healed); 1 = a fault is still there and its exact fix printed.

Why each check exists (2026-09-28, >24h outage): LiteLLM dropped the Max OAuth bearer and every
claude-* call got "401 x-api-key header is required"; the stopgaps left behind were a token pinned
in ~/.claude/settings.json (revoked on the next rotation), a token file on disk and a byte
forwarder on :4001 that bypassed LiteLLM and the efficiency gateway. Each is a check below.

Measured 2026-10-31: a false-positive lane check ran "bin/litellm-local install" every 120s and
restarted a router that was serving every call. That is why a restage is forbidden for every
fault except the two that are render faults, and why a repeat inside the cooldown escalates.
"""

import contextlib
import hashlib
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

HOME = pathlib.Path.home()
PORT = 4000
BASE = "http://127.0.0.1:%d" % PORT
LABEL = "com.estate.litellm-local"
FRONT_LABEL = "com.estate.litellm-front"
# Since 2026-10-02 :4000 is the front (platform/llm/front.py) and the router runs in slot 4001
# or 4002, named here; deploys switch slots with no gap. No file: the single router on :4000.
ACTIVE = HOME / ".estate/router-state/active"
STAGE = HOME / ".estate/litellm-local"
LOG = HOME / "Library/Logs/litellm-local.log"
# The router's LIVE state directory. bin/litellm-local renders config.runtime.yaml into it and
# writes lanes.json beside it (ROUTER_STATE="${ESTATE_ROUTER_STATE:-$HOME/.estate/router-state}").
# The copy under ~/.estate/litellm-local is a leftover: measured 2026-10-31, it is dated
# 2026-09-29 and holds nine lanes, while the live render holds 25. Reading the leftover is what
# made this doctor report a dropped lane every 120 s and "heal" it by reinstalling -- restarting
# -- a router that was serving every call.
STATE = pathlib.Path(
    os.environ.get("ESTATE_ROUTER_STATE") or (HOME / ".estate/router-state")
)
RUNCFG = STATE / "config.runtime.yaml"
LANES = STATE / "lanes.json"
# The founder's own Claude Code settings. The estate harness has its own (CLAUDE_CONFIG_DIR),
# and the doctor must not confuse the two: ~/.claude does not exist on this machine
# (measured 2026-10-31) and the effective config dir is ~/.estate/harness/cc.
SETTINGS = HOME / ".claude/settings.json"
ALERTS = HOME / ".estate/alerts/inbox.jsonl"
# The marker of the OAuth-forwarding patch in anthropic_beta_passthrough.py (PR #4789).
OAUTH_PATCH = "_pre.clean_headers = clean_headers"
# Install sources, most trusted first: the main runtime clone, then the shared checkout.
SOURCES = [HOME / ".estate/runtime/idp", HOME / "Documents/code/idp"]
PROBE_MODEL = "claude-haiku-4-5"
# Founder, 2026-09-28: the Claude Code model is opusplan (Opus plans, Sonnet executes) and "must
# never be changed again". A /model switch or a hand edit is reverted within one watch tick.
REQUIRED_MODEL = "opusplan"

# The per-fault heal state. Bounded: one small file, one entry per fault.
STATE_FILE = HOME / ".estate/router-doctor.state.json"
# A repeated heal of the same fault inside this window escalates instead of repeating.
COOLDOWN_S = 600.0

# ---- the primitives a remedy is made of ----------------------------------------------------------------
#
# A remedy is not a script: it is a set of primitives, and each fault forbids the ones that
# would make things worse. The forbidden set is checked inside the primitive, at the moment it
# would run, so a remedy that reaches for a forbidden primitive is refused -- not documented.
RESTAGE = (
    "restage"  # bin/litellm-local install: re-render the config and restart the router
)
KICKSTART = "kickstart"  # launchctl kickstart -k of one named unit
REWRITE = "rewrite-settings"  # rewrite a Claude Code settings file that already exists
REFRESH = (
    "refresh-token"  # make one Claude Code call so the client refreshes its own login
)
REMOVE = "remove-bypass"  # remove a token file or an idle side forwarder
DISPATCH = "dispatch"  # pick the remedy the failing body names

# The primitives the fault currently being healed forbids. Set by the dispatcher around every
# remedy call and read inside the primitive itself.
_FORBIDDEN = set()

MODE = (sys.argv[1] if len(sys.argv) > 1 else "heal").lower()
HEAL = MODE not in ("diagnose", "false", "0", "no")
WATCH = MODE == "watch"
LAST = (
    HOME / ".estate/router-doctor.last"
)  # the latest run, overwritten: bounded by design
T0 = time.time()
OUT = []


class Fix(Exception):
    """A failure no heal can clear; the message is the exact fix."""


def say(tag, name, detail=""):
    line = "%-7s %-18s %s" % (tag, name, detail)
    OUT.append(line)
    if not WATCH:
        print(line, flush=True)


def alert(level, msg):
    try:
        ALERTS.parent.mkdir(parents=True, exist_ok=True)
        with ALERTS.open("a") as f:
            f.write(
                json.dumps(
                    {
                        "ts": time.time(),
                        "source": "router-doctor",
                        "level": level,
                        "msg": msg,
                    }
                )
                + "\n"
            )
    except OSError:
        pass


def sh(argv, timeout=60, **kw):
    try:
        r = subprocess.run(  # noqa: S603 -- fixed argv built in this file, no shell
            argv,
            capture_output=True,
            text=True,
            timeout=timeout,
            stdin=subprocess.DEVNULL,
            **kw,
        )
        return r.returncode, (r.stdout + r.stderr).strip()
    except subprocess.TimeoutExpired:
        return 124, "timeout after %ss" % timeout


def http(path, body=None, headers=None, timeout=5):
    # BASE is the fixed http://127.0.0.1 router, never a caller-supplied URL.
    req = urllib.request.Request(  # noqa: S310
        BASE + path,
        data=json.dumps(body).encode() if body else None,
        headers=headers or {},
        method="POST" if body else "GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310
            return r.status, r.read().decode(errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace")
    except Exception as e:  # refused, timeout, reset
        return 0, str(e)


def uid():
    return os.getuid()


def install_source():
    """The first checkout whose passthrough module carries the OAuth patch."""
    for src in SOURCES:
        mod = src / "platform/llm/anthropic_beta_passthrough.py"
        if (
            (src / "bin/litellm-local").exists()
            and mod.exists()
            and OAUTH_PATCH in mod.read_text()
        ):
            return src
    raise Fix(
        "no checkout carries the Max OAuth forwarding patch -- merge "
        "https://github.com/chidionyema/idp/pull/4789, then rerun this intent"
    )


def reinstall(reason=""):
    """Re-render the router config and restart the router (the 'restage' primitive).

    Refused when the fault being healed forbids a restage: a restage restarts a router that is
    serving traffic, and that restart is what turned one false-positive check into a 120-second
    restart loop (measured 2026-10-31).
    """
    if RESTAGE in _FORBIDDEN:
        raise Fix(
            "a restage (bin/litellm-local install) is forbidden for this fault: %s"
            % reason
        )
    src = install_source()
    rc, out = sh([str(src / "bin/litellm-local"), "install"], timeout=180)
    return "install from %s rc=%d: %s" % (src, rc, out.splitlines()[-1] if out else "")


def kickstart(label, timeout=20):
    """Restart one named launchd unit (the 'kickstart' primitive)."""
    if KICKSTART in _FORBIDDEN:
        raise Fix(
            "a kickstart is forbidden for this fault: it would restart a unit that is not the problem"
        )
    return sh(
        ["launchctl", "kickstart", "-k", "gui/%d/%s" % (uid(), label)], timeout=timeout
    )


@contextlib.contextmanager
def forbidden_primitives(primitives):
    """Run a remedy with these primitives forbidden."""
    global _FORBIDDEN
    previous = _FORBIDDEN
    _FORBIDDEN = set(primitives)
    try:
        yield
    finally:
        _FORBIDDEN = previous


def wait_live(secs=45):
    end = time.time() + secs
    while time.time() < end:
        if http("/health/liveliness", timeout=2)[0] == 200:
            return True
        time.sleep(1)
    return False


def claude_config_dir() -> pathlib.Path:
    """Where the live Claude Code keeps its configuration.

    $CLAUDE_CONFIG_DIR wins (that is what the client itself reads), then the estate harness's
    own export in ~/.estate/env/harness.sh (installed by bin/idp-harness-install), then the
    default ~/.claude. Measured 2026-10-31: launchd runs this doctor with only PATH, so the
    environment answer is absent and ~/.claude does not exist -- the hardcoded path made the
    doctor report a missing settings file and a missing login on a machine that has both.
    """
    env = os.environ.get("CLAUDE_CONFIG_DIR")
    if env:
        return pathlib.Path(os.path.expanduser(env))
    harness = HOME / ".estate/env/harness.sh"
    try:
        text = harness.read_text()
    except OSError:
        text = ""
    m = re.search(r'CLAUDE_CONFIG_DIR="?([^"\n]+)"?', text)
    if m:
        raw = m.group(1).strip().replace("$HOME", str(HOME))
        return pathlib.Path(os.path.expanduser(raw))
    return HOME / ".claude"


def active_settings() -> pathlib.Path:
    """The settings file the live Claude Code actually reads."""
    return claude_config_dir() / "settings.json"


def keychain_services() -> list:
    """The keychain service names Claude Code may have stored its OAuth token under.

    The client names the service after its config dir: "Claude Code-credentials" for the
    default one, "Claude Code-credentials-<sha256(config dir)[:8]>" for a custom one.
    Measured 2026-10-31 on this machine: the plain service is ABSENT and the live one is
    "Claude Code-credentials-9e3a8f0a" (sha256 of ~/.estate/harness/cc, first 8 hex) --
    the old lookup probed only the plain name and reported "no login" for a valid login.
    """
    dirs = []
    for d in (claude_config_dir(), HOME / ".claude"):
        if d not in dirs:
            dirs.append(d)
    services = ["Claude Code-credentials"]
    for d in dirs:
        suffix = hashlib.sha256(str(d).encode()).hexdigest()[:8]
        svc = "Claude Code-credentials-" + suffix
        if svc not in services:
            services.append(svc)
    return services


def keychain_token():
    for svc in keychain_services():
        rc, out = sh(
            ["security", "find-generic-password", "-s", svc, "-w"],
            timeout=10,
        )
        if rc != 0 or not out.strip():
            continue
        try:
            return json.loads(out).get("claudeAiOauth", {})
        except ValueError:
            raise Fix(
                "the Claude Code credentials under %s are not JSON -- run: claude  then  /login"
                % svc
            )
    raise Fix(
        "no Claude Code login in the keychain (looked for %s) -- run: claude  then  /login"
        % ", ".join(keychain_services())
    )


# ---- checks: each returns (ok, detail); heal_<name> returns what it did ------------------------


def router_labels():
    """The launchd agents that serve :4000: front + active slot, or the single router."""
    try:
        return [FRONT_LABEL, "%s-%d" % (LABEL, int(ACTIVE.read_text().strip()))]
    except (OSError, ValueError):
        return [LABEL]


def launchd_status():
    """(label, state) for every launchd agent that serves the router."""
    out = []
    for label in router_labels():
        plist = HOME / ("Library/LaunchAgents/%s.plist" % label)
        if not plist.exists():
            out.append((label, "no plist"))
            continue
        rc, text = sh(["launchctl", "print", "gui/%d/%s" % (uid(), label)], timeout=10)
        if rc != 0:
            out.append((label, "not loaded"))
            continue
        state = re.search(r"\bstate = (\S+)", text)
        out.append((label, state.group(1) if state else "?"))
    return out


def check_launchd():
    bad = [(label, state) for label, state in launchd_status() if state != "running"]
    if bad:
        return False, "not running: " + ", ".join("%s (%s)" % (l, s) for l, s in bad)
    return True, "running: %s" % ", ".join(label for label, _ in launchd_status())


def heal_launchd():
    """Kickstart the agents that are not running. Never a restage.

    A restage here is the measured defect this registry exists to stop: it restarted a router
    that was serving every call, every 120 seconds, because of a false-positive lane check.
    """
    did = []
    rcs = []
    for label, state in launchd_status():
        if state == "running":
            continue
        rc, _ = kickstart(label)
        rcs.append(rc)
        did.append("kickstart %s rc=%d" % (label, rc))
    if not did:
        raise Fix("no launchd agent is failing -- rerun the diagnosis")
    if all(rc != 0 for rc in rcs):
        raise Fix(
            "launchctl kickstart did not load the agent -- run: launchctl bootstrap gui/%d "
            "~/Library/LaunchAgents/<label>.plist" % uid()
        )
    return "; ".join(did)


def listening():
    """True when something accepts TCP on the router port -- alive, however slow it answers."""
    try:
        socket.create_connection(("127.0.0.1", PORT), timeout=5).close()
        return True
    except OSError:
        return False


def check_live():
    code, body = http("/health/liveliness", timeout=3)
    if code == 200:
        return True, "HTTP 200 "
    # A slow answer under laptop load is not a dead router: restarting it cuts every live
    # session (29 of 35 restarts on 2026-09-28 were this). Only a refused port is healed.
    if code == 0 and listening():
        return True, "slow (%s) but listening -- not restarted" % body[:40]
    return False, "HTTP %s %s" % (code, body[:80])


def heal_live():
    """A dead port is the one fault a restart fixes: kickstart the front and the active slot.

    A slow router is never restarted -- check_live says so, because 29 of 35 restarts on
    2026-09-28 were a router that was slow, not dead.
    """
    did = []
    for label in router_labels():
        rc, _ = kickstart(label)
        did.append("kickstart %s rc=%d" % (label, rc))
    if wait_live(20):
        return "; ".join(did)
    raise Fix(
        "the router did not answer after a kickstart of %s -- read the last 60 lines of %s"
        % (", ".join(router_labels()), LOG)
    )


def check_patch():
    mod = STAGE / "modules/anthropic_beta_passthrough.py"
    if not mod.exists():
        return False, "staged passthrough module missing"
    return OAUTH_PATCH in mod.read_text(), "Max OAuth forwarding patch staged"


def heal_patch():
    return reinstall("the staged Max OAuth forwarding patch is missing or unpatched")


def lane_names(text: str) -> list:
    """Lane names in a rendered or source YAML, with the YAML quoting removed.

    The source config quotes some names ("claude-*") and the rendered config does not
    (claude-*): comparing the raw strings reported a lane as dropped while it was served.
    A trailing comment is not part of the name either.
    """
    names = []
    for m in re.finditer(r"model_name:\s*(.*)$", text, re.M):
        raw = m.group(1).strip()
        if raw[:1] in ("'", '"'):
            q = raw[0]
            end = raw.find(q, 1)
            if end > 0:
                names.append(raw[1:end])
                continue
        raw = raw.split("#", 1)[0].strip()
        if raw:
            names.append(raw)
    return names


def dropped_lanes(source: str, runtime: str, refused=()) -> list:
    """Lanes the source config declares that the rendered runtime config does not serve (#7352).

    A lane whose credential is ABSENT is not dropped: the renderer refuses it WITH A REASON
    and records that in lanes.json, so it is a declared capability that is visibly
    unavailable. Only a lane that is neither served nor refused is dropped at render.
    """
    want = lane_names(source)
    have = set(lane_names(runtime))
    refused = {str(r) for r in refused}
    return sorted({n for n in want if n not in have and n not in refused})


def lane_truth():
    """(declared, served, refused) from the router's own machine-readable truth.

    lanes.json is written by bin/litellm-local beside the rendered config it describes;
    the source config declares what the estate asked for. Neither is guessed.
    """
    served, declared, refused = [], [], {}
    try:
        d = json.loads(LANES.read_text())
    except (OSError, ValueError):
        d = {}
    served = [str(x) for x in (d.get("served") or [])]
    declared = [str(x) for x in (d.get("declared") or [])]
    for r in d.get("refused") or []:
        if isinstance(r, dict) and r.get("lane"):
            refused[str(r["lane"])] = str(r.get("reason") or "no reason given")
    src = STAGE / "config.yaml"
    if src.exists():
        try:
            declared = lane_names(src.read_text())
        except OSError:
            pass
    return declared, served, refused


def check_lanes():
    """The rendered config the RUNNING router reads, never a leftover in the stage directory."""
    if not RUNCFG.exists():
        return False, "no rendered config at %s (the router renders it there)" % RUNCFG
    text = RUNCFG.read_text()
    missing = [
        n
        for n in ("claude-*", "efficiency_gateway", "anthropic_beta_passthrough")
        if n not in text
    ]
    declared, served, refused = lane_truth()
    served_set = set(served)
    dropped = sorted(set(declared) - served_set - set(refused))
    if missing or dropped:
        return (
            False,
            "missing: %s; dropped (declared but neither served nor refused): %s"
            % (
                missing,
                dropped,
            ),
        )
    return (
        True,
        "claude-* lane + efficiency gateway; %d lanes served, %d refused with a reason"
        % (
            len(served_set),
            len(refused),
        ),
    )


def heal_lanes():
    return reinstall("the rendered config does not serve a declared lane")


def check_settings():
    """Two files, two contracts.

    The estate harness's Claude Code (CLAUDE_CONFIG_DIR) must point at the router and pin no
    token: it is estate traffic. The founder's own ~/.claude/settings.json must keep the
    opusplan model and pin no token; its base URL may be the router or absent (founder,
    2026-10-29: Claude Code runs direct on the Max login until the front is proven on a real
    call -- the doctor must not rewrite a decision it does not own).
    """
    problems = []
    checked = []
    for path, contract in ((active_settings(), "harness"), (SETTINGS, "personal")):
        try:
            d = json.loads(path.read_text())
        except FileNotFoundError:
            continue
        except (OSError, ValueError) as e:
            problems.append("%s unreadable: %s" % (path, e))
            continue
        checked.append(path)
        env = d.get("env") or {}
        base = env.get("ANTHROPIC_BASE_URL")
        if contract == "personal":
            if d.get("model") != REQUIRED_MODEL:
                problems.append(
                    "%s model=%r, must be %s" % (path, d.get("model"), REQUIRED_MODEL)
                )
            if "ANTHROPIC_MODEL" in env:
                problems.append(
                    "%s ANTHROPIC_MODEL=%r overrides the model"
                    % (path, env["ANTHROPIC_MODEL"])
                )
            if base not in (None, BASE):
                problems.append(
                    "%s ANTHROPIC_BASE_URL=%r (the router is %s)" % (path, base, BASE)
                )
        elif base != BASE:
            problems.append("%s ANTHROPIC_BASE_URL=%r, must be %s" % (path, base, BASE))
        for k in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"):
            if k in env:
                problems.append("%s %s pinned (dies on token rotation)" % (path, k))
    if not checked:
        return False, "no Claude Code settings at %s or %s" % (
            active_settings(),
            SETTINGS,
        )
    return not problems, "; ".join(
        problems
    ) or "base_url=router, no pinned token (%s)" % ", ".join(str(p) for p in checked)


def heal_settings():
    """Rewrite the settings files that exist. A file that is not there is not created: the
    doctor must not write a Claude Code configuration the founder did not have. The old heal
    copied ~/.claude/settings.json before rewriting it and crashed when it was absent
    (measured 2026-10-31: ~/.claude does not exist on this machine)."""
    did = []
    for path, contract in ((active_settings(), "harness"), (SETTINGS, "personal")):
        try:
            d = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        shutil.copy2(path, str(path) + ".bak-router-doctor")
        env = d.setdefault("env", {})
        if contract == "personal":
            d["model"] = REQUIRED_MODEL
            env.pop("ANTHROPIC_MODEL", None)
            if env.get("ANTHROPIC_BASE_URL") not in (None, BASE):
                env["ANTHROPIC_BASE_URL"] = BASE
        else:
            env["ANTHROPIC_BASE_URL"] = BASE
        env.pop("ANTHROPIC_API_KEY", None)
        env.pop("ANTHROPIC_AUTH_TOKEN", None)
        path.write_text(json.dumps(d, indent=2) + "\n")
        did.append(str(path))
    if not did:
        raise Fix(
            "no Claude Code settings file to rewrite at %s or %s"
            % (active_settings(), SETTINGS)
        )
    return (
        "%s rewritten (backup kept); running sessions keep the old env until restarted"
        % ", ".join(did)
    )


def check_bypass():
    """Nothing may sit beside the router: a token file or a side forwarder is a bypass."""
    found = []
    for f in ("oauth.token", "byte_forwarder.py"):
        if (STAGE / f).exists():
            found.append(str(STAGE / f))
    rc, out = sh(["pgrep", "-fl", "byte_forwarder"], timeout=5)
    if rc == 0 and out:
        found.append(
            "forwarder pid(s) " + " ".join(l.split()[0] for l in out.splitlines())
        )
    return not found, "; ".join(found) or "no token file, no side forwarder"


def heal_bypass():
    did = []
    for f in ("oauth.token", "byte_forwarder.py", "forwarder.log"):
        p = STAGE / f
        if p.exists():
            p.unlink()
            did.append("rm " + f)
    rc, out = sh(["pgrep", "-f", "byte_forwarder"], timeout=5)
    for pid in out.split() if rc == 0 else []:
        # A session still connected through it would lose its next call; leave it to exit on restart.
        _, conns = sh(
            ["lsof", "-nP", "-a", "-p", pid, "-iTCP", "-sTCP:ESTABLISHED"], timeout=5
        )
        if "ESTABLISHED" in conns:
            did.append("pid %s still serving a session (restart that session)" % pid)
        else:
            os.kill(int(pid), 15)
            did.append("killed idle forwarder %s" % pid)
    return ", ".join(did)


def check_token():
    oauth = keychain_token()
    left = (oauth.get("expiresAt", 0) / 1000.0) - time.time()
    return left > 60, "Max token %s" % (
        "valid %dm" % (left // 60) if left > 60 else "EXPIRED"
    )


def heal_token():
    # Claude Code refreshes its own token on use; one tiny call through the router makes it.
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")
    }
    env["ANTHROPIC_BASE_URL"] = BASE
    # The CLI reads its own config dir; launchd gives the doctor only PATH, so the doctor
    # resolves it and hands it over -- otherwise the refresh writes a login nobody reads.
    env["CLAUDE_CONFIG_DIR"] = str(claude_config_dir())
    rc, out = sh(
        ["claude", "-p", "reply ok", "--model", PROBE_MODEL],
        timeout=90,
        cwd=str(HOME),
        env=env,
    )
    return "claude -p rc=%d" % rc


# Known upstream answers -> (heal, exact fix). Order matters: first match wins.
E2E_CAUSES = [
    (
        "x-api-key header is required",
        heal_patch,
        "LiteLLM dropped the Max bearer again -- the OAuth patch is not active. "
        "Check `rg -n clean_headers %s/modules/anthropic_beta_passthrough.py` and the LiteLLM "
        "version (pinned 1.98.0); if LiteLLM moved, re-point the patch at its clean_headers"
        % STAGE,
    ),
    ("revoked", heal_token, "Max login revoked -- run: claude  then  /login"),
    (
        "expired",
        heal_token,
        "Max login expired and did not refresh -- run: claude  then  /login",
    ),
    (
        "spends a key the router holds",
        heal_lanes,
        "the claude-* lane gained an api_key in llm/config.base.yaml -- remove it (lane must stay "
        "keyless: callers bring their own Max token), bin/idp-vendor-render, rerun this intent",
    ),
    (
        "anthropic-beta",
        heal_patch,
        "a new Claude Code beta is being filtered -- the beta passthrough in "
        "anthropic_beta_passthrough.py is not active; reinstall from main",
    ),
    (
        "rate_limit",
        None,
        "Max plan rate limit at Anthropic -- nothing local to fix; wait for the window",
    ),
    (
        "overloaded",
        None,
        "Anthropic is overloaded -- see https://status.anthropic.com ; nothing local",
    ),
]


def check_e2e():
    token = keychain_token().get("accessToken", "")
    code, body = http(
        "/v1/messages",
        timeout=30,
        body={
            "model": PROBE_MODEL,
            "max_tokens": 1,
            "messages": [{"role": "user", "content": "ping"}],
        },
        headers={
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            "authorization": "Bearer " + token,
        },
    )
    check_e2e.last = body
    if code == 200 and '"type":"message"' in body.replace(" ", ""):
        return True, "real Claude call through the router: 200"
    return False, "HTTP %s %s" % (code, re.sub(r"\s+", " ", body)[:220])


def e2e_cause():
    body = getattr(check_e2e, "last", "")
    for needle, heal, fix in E2E_CAUSES:
        if needle in body:
            return heal, fix
    # No heal for an unknown failure: a restart every watch tick would cut every live session.
    return None, (
        "unrecognised failure -- read the last 40 lines of %s; the probe body is "
        "above. Add the new cause to E2E_CAUSES in router-doctor.py once fixed" % LOG
    )


def heal_e2e():
    heal, fix = e2e_cause()
    if heal is None:
        raise Fix(fix)
    return heal()


class Fault:
    """One known failure of the laptop router, and the machine contract that heals it."""

    def __init__(
        self,
        id,
        check,
        remedy=None,
        forbidden=(),
        uses="",
        falsifier="",
        fix="",
        depends=(),
        severity="fault",
        cooldown=COOLDOWN_S,
        resolve=None,
    ):
        self.id = id
        self.check = check
        self.remedy = remedy
        self.forbidden = tuple(forbidden)
        self.uses = uses
        self.falsifier = falsifier
        self.fix = fix
        self.depends = tuple(depends)
        self.severity = severity
        self.cooldown = cooldown
        self.resolve = resolve

    def plan(self):
        """(remedy, fix): the bounded remedy for this fault, or None when nothing can heal it."""
        if self.resolve is not None:
            remedy, fix = self.resolve()
            return remedy, fix
        return self.remedy, self.fix


# The registry. Every entry names the falsifier that proves its remedy is the right one, and the
# primitives that remedy must never use.
FAULTS = (
    Fault(
        id="launchd",
        check=check_launchd,
        remedy=heal_launchd,
        forbidden=(RESTAGE,),
        uses=KICKSTART,
        falsifier="test_the_launchd_fault_is_healed_by_a_kickstart_and_never_by_a_restage",
        fix="the launchd agent will not load -- run: launchctl bootstrap gui/%d "
        "~/Library/LaunchAgents/<label>.plist" % uid(),
    ),
    Fault(
        id="liveliness",
        check=check_live,
        remedy=heal_live,
        forbidden=(RESTAGE,),
        uses=KICKSTART,
        falsifier="test_the_liveliness_fault_is_healed_by_a_kickstart_and_never_by_a_restage",
        fix="the router will not come up -- read the last 60 lines of %s" % LOG,
    ),
    Fault(
        id="oauth-patch",
        check=check_patch,
        remedy=heal_patch,
        forbidden=(KICKSTART,),
        uses=RESTAGE,
        falsifier="test_the_oauth_patch_fault_is_healed_by_a_restage_and_never_by_a_kickstart",
        fix="the Max OAuth forwarding patch is not staged -- merge PR #4789, then rerun",
    ),
    Fault(
        id="lanes",
        check=check_lanes,
        remedy=heal_lanes,
        forbidden=(KICKSTART,),
        uses=RESTAGE,
        falsifier="test_the_lanes_fault_is_healed_by_a_restage_and_never_by_a_kickstart",
        fix="the claude-* lane or the efficiency gateway is missing from the rendered config -- "
        "bin/idp-vendor-render in a clean worktree of main, then rerun",
    ),
    Fault(
        id="settings",
        check=check_settings,
        remedy=heal_settings,
        forbidden=(RESTAGE,),
        uses=REWRITE,
        falsifier="test_the_settings_fault_is_healed_by_rewriting_the_file_and_never_by_a_restage",
        fix="the Claude Code settings must point at %s and pin no token" % BASE,
    ),
    Fault(
        id="bypass",
        check=check_bypass,
        remedy=heal_bypass,
        forbidden=(RESTAGE,),
        uses=REMOVE,
        severity="warn",
        falsifier="test_the_bypass_fault_is_healed_by_removing_the_bypass_and_never_by_a_restage",
        fix="a session is still on the side forwarder -- restart that session, then rerun",
    ),
    Fault(
        id="max-token",
        check=check_token,
        remedy=heal_token,
        forbidden=(RESTAGE,),
        uses=REFRESH,
        falsifier="test_the_token_fault_is_healed_by_refreshing_the_login_and_never_by_a_restage",
        fix="run: claude  then  /login",
    ),
    Fault(
        id="e2e",
        check=check_e2e,
        resolve=e2e_cause,
        forbidden=(RESTAGE,),
        uses=DISPATCH,
        depends=("liveliness", "lanes", "max-token"),
        falsifier="test_the_e2e_fault_dispatches_to_the_cause_specific_remedy_and_never_to_a_generic_one",
        fix="a real Claude call through the router failed -- read the last 40 lines of %s"
        % LOG,
    ),
)

FAULT_BY_REMEDY = {f.remedy: f for f in FAULTS if f.remedy}

# Kept for callers that read the old shape (name, check, heal, fix).
CHECKS = [(f.id, f.check, f.remedy, f.fix) for f in FAULTS]


def forbidden_for(fault, remedy):
    """The primitives this remedy must not use.

    When a fault dispatches to another fault's remedy (the e2e fault dispatches to the cause's
    remedy), the remedy's OWN fault carries the contract: the e2e fault may not forbid the
    restage that the oauth-patch fault needs.
    """
    owner = FAULT_BY_REMEDY.get(remedy)
    if owner is not None and owner is not fault:
        return owner.forbidden
    return fault.forbidden


def load_state():
    try:
        data = json.loads(STATE_FILE.read_text())
    except (OSError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    faults = data.get("faults")
    if not isinstance(faults, dict):
        faults = {}
    data["faults"] = faults
    return data


def save_state(state):
    try:
        STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = STATE_FILE.with_name(STATE_FILE.name + ".tmp")
        tmp.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n")
        tmp.replace(STATE_FILE)
    except OSError:
        pass


def fault_entry(state, fault_id):
    faults = state.setdefault("faults", {})
    entry = faults.get(fault_id)
    if not isinstance(entry, dict):
        entry = {}
        faults[fault_id] = entry
    return entry


def run_check(fault):
    """(ok, detail) for one fault. A check that raises is a fault, never a crash."""
    try:
        ok, detail = fault.check()
        return bool(ok), str(detail)
    except Fix as f:
        return False, str(f)
    except Exception as e:  # noqa: BLE001 -- a raising check is a fault, not a crash
        return False, "the check raised %s: %s" % (type(e).__name__, e)


def main():
    say("doctor", "mode=%s" % MODE, BASE)
    state = load_state()
    now = time.time()
    healed = []
    failed = []
    for fault in FAULTS:
        blocked = [d for d in fault.depends if d in failed]
        if blocked:
            say("skip", fault.id, "prerequisite failed: %s" % ", ".join(blocked))
            continue
        t = time.time()
        ok, detail = run_check(fault)
        if ok:
            say("ok", fault.id, "%s (%.1fs)" % (detail, time.time() - t))
            continue
        say("FAIL", fault.id, detail)
        remedy, fix = fault.plan()
        if not HEAL:
            if fault.severity == "warn":
                say("warn", fault.id, fix or detail)
            else:
                say("FIX:", fault.id, fix or detail)
                failed.append(fault.id)
            continue
        if remedy is None:
            say("FIX:", fault.id, fix or detail)
            alert("error", "%s: %s" % (fault.id, fix or detail))
            failed.append(fault.id)
            continue
        forbidden = forbidden_for(fault, remedy)
        entry = fault_entry(state, fault.id)
        # The cooldown is measured from the last ATTEMPT, not the last success: a remedy that
        # raises Fix every 120 seconds is the same restart loop, wearing a different name.
        last = float(entry.get("last_attempt") or entry.get("last_heal") or 0.0)
        if last and (now - last) < fault.cooldown:
            say(
                "ESCALATED",
                fault.id,
                "attempted %ds ago, cooldown %ds: not repeating the heal -- %s"
                % (int(now - last), int(fault.cooldown), fault.fix or detail),
            )
            alert(
                "error",
                "%s escalated: attempted again inside the %ds cooldown"
                % (fault.id, int(fault.cooldown)),
            )
            if fault.severity != "warn":
                failed.append(fault.id)
            continue
        entry["last_attempt"] = time.time()
        entry["heals"] = int(entry.get("heals") or 0) + 1
        entry["last_detail"] = detail
        save_state(state)
        try:
            with forbidden_primitives(forbidden):
                did = remedy()
        except Fix as f:
            say("FIX:", fault.id, str(f))
            alert("error", "%s: %s" % (fault.id, f))
            if fault.severity != "warn":
                failed.append(fault.id)
            continue
        entry["last_heal"] = time.time()
        save_state(state)
        ok2, detail2 = run_check(fault)
        if ok2:
            say("HEALED", fault.id, "%s -> %s" % (did, detail2))
            healed.append(fault.id)
            continue
        if fault.severity == "warn":
            say("warn", fault.id, "%s -> %s" % (did, detail2))
            continue
        say("FIX:", fault.id, fault.fix or detail2)
        alert("error", "%s: %s" % (fault.id, fault.fix or detail2))
        failed.append(fault.id)
    for name in healed:
        alert("info", "self-healed: %s" % name)
    save_state(state)
    if failed:
        return finish("BROKEN", 1)
    return finish("HEALED+OK" if healed else "OK", 0)


def finish(verdict, rc):
    say("doctor", verdict, "%.1fs" % (time.time() - T0))
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S")
    try:
        LAST.write_text("%s\n%s\n" % (stamp, "\n".join(OUT)))
    except OSError:
        pass
    if WATCH and verdict != "OK":
        print(stamp + "\n" + "\n".join(OUT), flush=True)
    return rc


if __name__ == "__main__":
    sys.exit(main())
