"""The founder's seal page hands Telegram's in-app browser to Safari (idp#9221).

Tapping the founder's Telegram button opens the seal page in Telegram's browser, which refuses
WebAuthn; every tap ended in "Not approved". The node tests drive the page's own script.
"""

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_the_seal_page_hand_off_tests_pass():
    done = subprocess.run(
        ["node", "--test", "test/seal-page-telegram-handoff.test.mjs"],
        cwd=ROOT / "platform/estate-live-state",
        capture_output=True,
        text=True,
        timeout=90,
    )
    assert done.returncode == 0, done.stdout[-1500:] + done.stderr[-500:]
    assert "Telegram's in-app browser is handed to Safari" in done.stdout
