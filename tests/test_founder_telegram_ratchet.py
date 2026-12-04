"""Ratchet: no new file may name the Telegram API. The one door to the founder is estate-founder-gate."""

from __future__ import annotations

import json
import pathlib
import shutil
import subprocess

ROOT = pathlib.Path(__file__).resolve().parent.parent
ALLOW = ROOT / "catalog" / "founder-telegram-senders.json"
NEEDLE = "api.telegram.org"
SKIP = ("docs/", "rescued_patches2/")
SELF = {
    "catalog/founder-telegram-senders.json",
    "tests/test_founder_telegram_ratchet.py",
    "bin/estate-founder-gate",
}


def offenders(files, read, allowed):
    """Files that name the API and are neither allowed nor exempt. Pure, so the falsifier can feed it."""
    bad = []
    for name in files:
        if name in SELF or name.startswith(SKIP) or name in allowed:
            continue
        try:
            text = read(name)
        except (OSError, UnicodeDecodeError):
            continue
        if NEEDLE in text:
            bad.append(name)
    return sorted(bad)


def test_falsifier_a_new_sender_is_caught_and_an_allowed_one_is_not():
    files = ["bin/new-notifier", "bin/estate-fleet-telegram", "docs/x.md", "README.md"]
    text = {
        "bin/new-notifier": f"https://{NEEDLE}/bot",
        "bin/estate-fleet-telegram": f"https://{NEEDLE}/bot",
        "docs/x.md": NEEDLE,
        "README.md": "no",
    }
    assert offenders(files, text.__getitem__, {"bin/estate-fleet-telegram"}) == [
        "bin/new-notifier"
    ]
    assert offenders(files, text.__getitem__, set()) == [
        "bin/estate-fleet-telegram",
        "bin/new-notifier",
    ]


def test_allowlist_is_sorted_unique_and_every_entry_exists():
    senders = json.loads(ALLOW.read_text())["senders"]
    assert senders == sorted(set(senders)) and senders
    missing = [s for s in senders if not (ROOT / s).exists()]
    assert missing == [], f"allowlist names files that are gone, shrink it: {missing}"


def tracked_offenders(allowed):
    """Every tracked file that names the API outside `allowed`."""
    listing = subprocess.run(  # noqa: S603
        [shutil.which("git") or "git", "-C", str(ROOT), "ls-files"],
        capture_output=True,
        text=True,
        check=True,  # noqa: S607
    ).stdout.splitlines()
    return offenders(listing, lambda n: (ROOT / n).read_text(encoding="utf-8"), allowed)


def test_no_file_outside_the_allowlist_names_the_telegram_api():
    bad = tracked_offenders(set(json.loads(ALLOW.read_text())["senders"]))
    assert bad == [], (
        "build the URL from the door of your runtime (bin/estate-fleet-telegram api_url, "
        f"platform/lifeboat/src/telegram.js telegramMethodUrl), not the API: {bad}"
    )


def main(argv):
    """GOV-016 runs this in law-gate. --optimus prints the offender count; --allow-none is the
    falsifier (an empty allowlist must refuse, so the gate is proven able to fail)."""
    allowed = (
        set()
        if "--allow-none" in argv
        else set(json.loads(ALLOW.read_text())["senders"])
    )
    bad = tracked_offenders(allowed)
    if "--optimus" in argv:
        print(f"optimus.founder_gate.senders_outside_the_door {len(bad)}")
        return 0
    for name in bad:
        print(f"REFUSE  {name} names the Telegram API outside the door of its runtime")
    print(
        f"{'ok' if not bad else 'FAIL'}    telegram-door  {len(bad)} sender(s) outside the door"
    )
    return 1 if bad else 0


if __name__ == "__main__":
    import sys

    sys.exit(main(sys.argv[1:]))
