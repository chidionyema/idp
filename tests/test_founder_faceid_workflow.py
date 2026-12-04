"""The founder's Face ID buttons are sent by a workflow, never typed by anyone (idp#9141).

Before this, the enrollment invite (platform/estate-live-state/scripts/mint-faceid-invite.mjs) and
the seal link (bin/idp-founder-seal-link.mjs) existed, but nothing that holds the estate's Telegram
and Cloudflare secrets ran them, so the founder could never receive either button.
"""

from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
WF = ROOT / ".github/workflows/founder-faceid.yml"


def _flow() -> dict:
    return yaml.safe_load(WF.read_text())


def test_both_buttons_are_one_dispatch_away():
    on = _flow()[True]  # PyYAML reads the bare key `on` as True
    opts = on["workflow_dispatch"]["inputs"]["action"]["options"]
    assert opts == ["enroll", "seal"]


def test_the_scripts_it_runs_exist():
    run = _flow()["jobs"]["button"]["steps"][1]["run"]
    for script in (
        "platform/estate-live-state/scripts/mint-faceid-invite.mjs",
        "bin/idp-founder-seal-link.mjs",
    ):
        assert script in run
        assert (ROOT / script).is_file(), script


def test_no_secret_and_no_link_is_printed():
    step = _flow()["jobs"]["button"]["steps"][1]
    run = step["run"]
    assert "set -x" not in run
    for name in ("SEED_CLOUDFLARE_ROOT_TOKEN", "TELEGRAM_BOT_TOKEN"):
        assert f'echo "${name}' not in run and f"echo ${name}" not in run
    # the seal link goes to Telegram, not to the run log
    assert "idp-founder-seal-link.mjs" in run and ">/dev/null" in run


def test_it_can_only_read_code_and_index_the_grant():
    # pull-requests: write posts the grant index line the seal gate reads; it cannot approve,
    # since the gate reads the grant itself, minted only by the founder's Face ID (idp#9141)
    perms = _flow()["permissions"]
    assert perms == {"contents": "read", "pull-requests": "write"}
