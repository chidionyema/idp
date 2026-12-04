"""Founder Face ID enrolment and seal, end to end in a real browser (Chromium + CDP virtual authenticator).

    python3 platform/estate-live-state/scripts/faceid-browser-e2e.py <repo root> [port]

The worker and its Durable Objects run in memory behind scripts/faceid-e2e-rig.mjs with a clock the
scenarios move; Face ID is Chromium's virtual platform authenticator (user-verifying, resident key).
idp#9211: main passed 5 of these; the founder's own report (06:33Z) was the "unauthorized" case.

Scenarios mirror what the founder lives: the link is tapped late, and the page sits open before the tap.
Prints one PASS/FAIL line per scenario.
"""

import json, shutil, subprocess, sys, time, urllib.request


def urlopen_local(req, timeout=10):
    """urlopen, only ever against the local rig (http://localhost)."""
    url = req.full_url if isinstance(req, urllib.request.Request) else req
    if not url.startswith("http://localhost:"):
        raise ValueError(f"the E2E only talks to the local rig, not {url}")
    return urllib.request.urlopen(req, timeout=timeout)  # noqa: S310 -- asserted local http above


from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8787
RIG = f"{ROOT}/platform/estate-live-state/scripts/faceid-e2e-rig.mjs"
NODE = shutil.which("node") or "node"
BASE = f"http://localhost:{PORT}"


def post(path):
    return (
        urlopen_local(urllib.request.Request(BASE + path, method="POST", data=b""))  # noqa: S310
        .read()
        .decode()
    )


def invite():
    return json.loads(post("/__invite"))["invite"]


def advance(ms):
    post(f"/__advance?ms={ms}")


def status():
    return json.loads(urlopen_local(BASE + "/auth/passkey/status").read())


import base64, hashlib, datetime


def seal_blob(requested_at):
    head = "c" * 40
    targets = [{"pr": 9211, "head": head}]
    manifest = {
        "version": "idp-founder-approval-v1",
        "requestedAt": requested_at.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "baseSha": "a" * 40,
        "contentSha256": hashlib.sha256(f"9211@{head}".encode()).hexdigest(),
        "change": "E2E: approve the LightSpeed driver",
        "targets": targets,
    }
    blob = {"manifest": manifest, "enrollment_commit": "a" * 40, "ttl_seconds": 600}
    return base64.urlsafe_b64encode(json.dumps(blob).encode()).decode().rstrip("=")


def run(
    name,
    late_open_ms,
    sit_open_ms,
    pw,
    ua=None,
    reuse=False,
    seal_late_ms=None,
    expect_refusal=False,
    client_skew_ms=0,
    seal_ua=None,
):
    srv = subprocess.Popen(  # noqa: S603 -- fixed argv: node, this repo's rig, a port
        [NODE, RIG, ROOT, str(PORT)], stdout=subprocess.PIPE, text=True
    )
    for _ in range(100):
        try:
            urlopen_local(BASE + "/auth/passkey/status", timeout=1)
            break
        except Exception:
            time.sleep(0.1)
    try:
        b = pw.chromium.launch()
        ctx = b.new_context(user_agent=ua) if ua else b.new_context()
        page = ctx.new_page()
        cdp = ctx.new_cdp_session(page)
        cdp.send("WebAuthn.enable")
        cdp.send(
            "WebAuthn.addVirtualAuthenticator",
            {
                "options": {
                    "protocol": "ctap2",
                    "transport": "internal",
                    "hasResidentKey": True,
                    "hasUserVerification": True,
                    "isUserVerified": True,
                    "automaticPresenceSimulation": True,
                }
            },
        )
        # The phone's clock is off from the server's by client_skew_ms (negative: behind).
        page.clock.install(time=int(time.time() * 1000) + client_skew_ms)
        inv = invite()
        advance(late_open_ms)
        page.clock.fast_forward(late_open_ms)
        page.goto(f"{BASE}/login#invite={inv}")
        page.wait_for_timeout(500)
        headline = page.locator("#headline").inner_text()
        if sit_open_ms:
            advance(sit_open_ms)
            page.clock.fast_forward(sit_open_ms)
            page.wait_for_timeout(500)
        btn = page.locator("#inviteEnrollBtn")
        if ua:
            safari = page.locator("#safariBtn")
            href = safari.get_attribute("href") or ""
            ok = (
                safari.is_visible()
                and href.startswith("x-safari-http")
                and f"#invite={inv}" in href
                and not btn.is_visible()
            )
            print(
                f"{'PASS' if ok else 'FAIL'} {name}: page='{headline}' handoff carries the invite={f'#invite={inv}' in href}"
            )
            b.close()
            return ok
        if not btn.is_visible():
            print(
                f"{'REFUSED (as required)' if expect_refusal else 'FAIL'} {name}: page says '{headline}' (no Enable button)"
            )
            return False
        btn.click()
        page.wait_for_timeout(1500)
        msg = (
            page.locator("#status").inner_text()
            if page.locator("#status").count()
            else ""
        )
        st = status()
        ok = st["enrolled"]
        if ok and reuse:
            ctx2 = b.new_context()
            p2 = ctx2.new_page()
            p2.goto(f"{BASE}/login#invite={inv}")
            p2.wait_for_timeout(500)
            ok = not p2.locator("#inviteEnrollBtn").is_visible()
            print(
                f"{'PASS' if ok else 'FAIL'} {name}: second use of the same link says '{p2.locator('#headline').inner_text()}'"
            )
            b.close()
            return ok
        if ok and seal_ua:
            # founder 2026-12-04 12:20 and 12:35: the seal button opened in Telegram's browser and
            # Face ID said "not allowed by the user agent or the platform". The page must hand the
            # exact approval to Safari and never ask the webview for Face ID.
            sent_at = datetime.datetime.now(datetime.timezone.utc)
            blob = seal_blob(sent_at)
            ctx3 = b.new_context(user_agent=seal_ua)
            p3 = ctx3.new_page()
            p3.goto(f"{BASE}/seal#{blob}")
            p3.wait_for_timeout(800)
            safari = p3.locator("#safari")
            href = (safari.get_attribute("href") or "") if safari.count() else ""
            ok = (
                safari.count() == 1
                and safari.is_visible()
                and href.startswith("x-safari-http")
                and href.endswith("#" + blob)
                and not p3.locator("#go").is_visible()
            )
            said = p3.locator("#say").inner_text()
            print(
                f"{'PASS' if ok else 'FAIL'} {name}: Safari hand-off shown={safari.count() == 1 and safari.is_visible()} carries the approval={href.endswith('#' + blob)} page says '{said[:80]}'"
            )
            b.close()
            return ok
        if ok and seal_late_ms is not None:
            # the manifest is stamped when the link is sent; the founder taps seal_late_ms later
            sent_at = datetime.datetime.fromtimestamp(
                time.time() + (late_open_ms + sit_open_ms) / 1000, datetime.timezone.utc
            )
            advance(seal_late_ms)
            p3 = page
            p3.clock.fast_forward(seal_late_ms)
            p3.goto(f"{BASE}/seal#{seal_blob(sent_at)}")
            p3.wait_for_timeout(800)
            p3.locator("#go").click()
            p3.wait_for_timeout(1500)
            said = p3.locator("#say").inner_text()
            grants = json.loads(urlopen_local(BASE + "/__grants").read())
            ok = len(grants) == 1
            print(
                f"{'PASS' if ok else 'FAIL'} {name}: grants minted={len(grants)} page says '{said[:80]}'"
            )
            b.close()
            return ok
        print(
            f"{'PASS' if ok else 'FAIL'} {name}: enrolled={st['enrolled']} count={st['count']} page='{headline}' msg='{msg[:90]}'"
        )
        b.close()
        return ok
    finally:
        srv.terminate()


with sync_playwright() as pw:
    results = [
        run("tapped at once", 0, 0, pw),
        run("tapped 11 minutes after it was sent", 11 * 60_000, 0, pw),
        run("page left open 6 minutes before the tap", 0, 6 * 60_000, pw),
        run("tapped 3 hours later", 3 * 3600_000, 0, pw),
        run(
            "opened inside Telegram's browser",
            0,
            0,
            pw,
            ua="Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Telegram-iOS/11.4",
        ),
        run("the same link used twice", 0, 0, pw, reuse=True),
        run(
            "phone clock 2 minutes slow, page open 6 minutes",
            0,
            6 * 60_000,
            pw,
            client_skew_ms=-2 * 60_000,
        ),
        run("seal approved at once", 0, 0, pw, seal_late_ms=0),
        run(
            "seal opened inside Telegram's browser",
            0,
            0,
            pw,
            seal_ua="Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Telegram-iOS/11.4",
        ),
        run(
            "seal approved 2 hours after it was sent",
            0,
            0,
            pw,
            seal_late_ms=2 * 3600_000,
        ),
    ]
    print("-- expected refusal follows: a link past its 24 hours must not enrol")
    expired = run("tapped 25 hours later", 25 * 3600_000, 0, pw, expect_refusal=True)
    print(f"{'PASS' if not expired else 'FAIL'} a 25-hour-old link is refused")
    # what the founder saw at 06:33: an old link. The page must say it plainly, never "unauthorized".
    srv = subprocess.Popen(  # noqa: S603 -- fixed argv: node, this repo's rig, a port
        [NODE, RIG, ROOT, str(PORT)], stdout=subprocess.PIPE, text=True
    )
    for _ in range(100):
        try:
            urlopen_local(BASE + "/auth/passkey/status", timeout=1)
            break
        except Exception:
            time.sleep(0.1)
    try:
        b = pw.chromium.launch()
        page = b.new_page()
        page.goto(f"{BASE}/login#invite=an-old-link-from-yesterday-0000000000000")
        page.wait_for_timeout(600)
        shown = (
            page.locator("#headline").inner_text()
            + " | "
            + page.locator("#status").inner_text()
        )
        plain = (
            "unauthorized" not in shown.lower()
            and "HTTP" not in shown
            and shown.startswith("Invite link expired")
        )
        print(f"{'PASS' if plain else 'FAIL'} an old link reads: '{shown}'")
        results.append(plain)
        b.close()
    finally:
        srv.terminate()
    results.append(not expired)
print(f"{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
