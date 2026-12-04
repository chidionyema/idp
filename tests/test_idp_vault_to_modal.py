"""bin/idp-vault-to-modal: a vault JSON entry becomes one Modal secret, never printed (idp#9144).

Falsifiers for the class mumchimp-deploy run 47271413022 died of: the app declared
`mumchimp-store-api-env` and nothing created it.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOOL = ROOT / "bin" / "idp-vault-to-modal"
WORKFLOWS = (
    ROOT / ".github" / "workflows" / "mumchimp-deploy.yml",
    ROOT / "platform" / "prospector" / "workflow" / "mumchimp-deploy.yml",
)
SECRET_VALUES = {
    "Jwt__SigningKeyPem": "-----BEGIN PRIVATE KEY-----\nMIIBvalueline\n-----END PRIVATE KEY-----",
    "Store__InternalApiKey": "a" * 64,
    "Store__EntitlementsApiKey": "b" * 64,
    "Stripe__ApiKey": "sk_live_" + "c" * 24,
    "Stripe__WebhookSecret": "whsec_" + "d" * 24,
}


def run(
    tmp_path: Path, data: object, *extra: str, gha: bool = False
) -> tuple[subprocess.CompletedProcess, Path]:
    src = tmp_path / "entry.json"
    src.write_text(
        json.dumps(data) if not isinstance(data, str) else data, encoding="utf-8"
    )
    argv_log = tmp_path / "modal-argv.json"
    fake = tmp_path / "modal"
    fake.write_text(
        f"#!{sys.executable}\nimport json, sys\nopen({str(argv_log)!r}, 'w').write(json.dumps(sys.argv[1:]))\n",
        encoding="utf-8",
    )
    fake.chmod(0o755)
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("GITHUB_ACTIONS", "IDP_VAULT_TO_MODAL_DRY")
    }
    env["MODAL_BIN"] = str(fake)
    if gha:
        env["GITHUB_ACTIONS"] = "true"
    cmd = [
        sys.executable,
        str(TOOL),
        "prospector-store-api-env",
        "mumchimp-store-api-env",
        "--from-file",
        str(src),
    ]
    proc = subprocess.run(
        cmd + list(extra),
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=False,
    )
    return proc, argv_log


REQ = [a for k in SECRET_VALUES for a in ("--require", k)] + [
    "--stripe-key",
    "Stripe__ApiKey",
]


def test_carries_every_key_with_force_and_prints_no_value(tmp_path):
    proc, argv_log = run(
        tmp_path, SECRET_VALUES, *REQ, "--const", "Jwt__Issuer=store-api"
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    argv = json.loads(argv_log.read_text())
    assert argv[:4] == ["secret", "create", "--force", "mumchimp-store-api-env"]
    pairs = dict(a.split("=", 1) for a in argv[4:])
    assert pairs == {**SECRET_VALUES, "Jwt__Issuer": "store-api"}
    assert (
        "ok      vault-to-modal  mumchimp-store-api-env carried 6 keys" in proc.stdout
    )
    for v in SECRET_VALUES.values():
        for part in v.splitlines():
            assert part not in proc.stdout + proc.stderr


def test_const_never_overrides_the_vault(tmp_path):
    proc, argv_log = run(
        tmp_path,
        {**SECRET_VALUES, "Jwt__Issuer": "vault"},
        "--const",
        "Jwt__Issuer=store-api",
    )
    assert proc.returncode == 0, proc.stdout
    pairs = dict(a.split("=", 1) for a in json.loads(argv_log.read_text())[4:])
    assert pairs["Jwt__Issuer"] == "vault"


def test_colon_keys_become_env_names(tmp_path):
    proc, argv_log = run(
        tmp_path, {"Stripe:ApiKey": "sk_test_x1"}, "--require", "Stripe__ApiKey"
    )
    assert proc.returncode == 0, proc.stdout
    assert "Stripe__ApiKey=sk_test_x1" in json.loads(argv_log.read_text())


def test_missing_required_key_fails_names_only_and_writes_nothing(tmp_path):
    data = {k: v for k, v in SECRET_VALUES.items() if k != "Stripe__WebhookSecret"}
    proc, argv_log = run(tmp_path, data, *REQ)
    assert proc.returncode == 1
    assert (
        "FAIL    vault-to-modal  prospector-store-api-env lacks Stripe__WebhookSecret"
        in proc.stdout
    )
    assert not argv_log.exists()
    for v in data.values():
        assert v.splitlines()[0] not in proc.stdout


def test_empty_required_value_is_missing(tmp_path):
    proc, argv_log = run(
        tmp_path, {**SECRET_VALUES, "Store__InternalApiKey": "  "}, *REQ
    )
    assert proc.returncode == 1 and "lacks Store__InternalApiKey" in proc.stdout
    assert not argv_log.exists()


def test_malformed_stripe_key_refused(tmp_path):
    proc, argv_log = run(
        tmp_path, {**SECRET_VALUES, "Stripe__ApiKey": "pk_live_abc"}, *REQ
    )
    assert proc.returncode == 1 and "not a Stripe server key" in proc.stdout
    assert "pk_live_abc" not in proc.stdout
    assert not argv_log.exists()


def test_not_json_and_not_object_refused(tmp_path):
    proc, _ = run(tmp_path, "not json")
    assert proc.returncode == 1 and "not one JSON object" in proc.stdout
    proc, _ = run(tmp_path, ["a"])
    assert proc.returncode == 1 and "not an object" in proc.stdout


def test_every_value_line_masked_on_actions(tmp_path):
    proc, _ = run(tmp_path, SECRET_VALUES, *REQ, gha=True)
    assert proc.returncode == 0, proc.stdout
    masks = {
        ln[len("::add-mask::") :]
        for ln in proc.stdout.splitlines()
        if ln.startswith("::add-mask::")
    }
    for v in SECRET_VALUES.values():
        for part in v.splitlines():
            assert part in masks


def test_modal_failure_is_fail_with_values_scrubbed(tmp_path):
    src = tmp_path / "entry.json"
    src.write_text(json.dumps(SECRET_VALUES), encoding="utf-8")
    fake = tmp_path / "modal"
    fake.write_text(
        f"#!{sys.executable}\nimport sys\nprint(' '.join(sys.argv)); sys.exit(3)\n",
        encoding="utf-8",
    )
    fake.chmod(0o755)
    env = {k: v for k, v in os.environ.items() if k != "GITHUB_ACTIONS"}
    env["MODAL_BIN"] = str(fake)
    proc = subprocess.run(
        [sys.executable, str(TOOL), "e", "s", "--from-file", str(src)],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 1 and "modal secret create s exited 3" in proc.stdout
    for v in SECRET_VALUES.values():
        assert v.splitlines()[0] not in proc.stdout


def test_deploy_workflows_carry_the_secret_before_modal_deploy():
    for wf in WORKFLOWS:
        text = wf.read_text(encoding="utf-8")
        carry = text.find(
            "bin/idp-vault-to-modal prospector-store-api-env mumchimp-store-api-env"
        )
        deploy = text.find(
            "modal deploy prospector/store_platform/deploy/modal/modal_app.py"
        )
        exchange = text.find("gtrevorrow/oci-token-exchange-action@")
        assert -1 < exchange < carry < deploy, wf
        for key in SECRET_VALUES:
            assert f"--require {key}" in text, (wf, key)
        assert "--stripe-key Stripe__ApiKey" in text, wf
        assert (
            "--const Jwt__Issuer=store-api" in text
            and "--const Jwt__Audience=store-web" in text
        ), wf
