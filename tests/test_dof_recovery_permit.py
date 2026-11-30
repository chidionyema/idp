"""bin/dof-gate: the authentic patch-bound trusted recovery permit (idp#7800, idp#8856).

The refusal has always named one exit ("obtain an authentic patch-bound trusted recovery permit")
and nothing implemented it, so a red service whose repair sat outside its repairScope deadlocked
main (2026-11-30: #8856 open, security-scan red, its fix outside estate-doors' scope). These
tests run the real gate against a real git history and BASE's real verifier, with a P-256 key
standing in for the founder's passkey. Each refusal case is a cheat the door must not admit.
"""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import importlib.machinery
import importlib.util
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
_loader = importlib.machinery.SourceFileLoader(
    "dof_gate_permit", str(ROOT / "bin" / "dof-gate")
)
_spec = importlib.util.spec_from_loader("dof_gate_permit", _loader)
gate = importlib.util.module_from_spec(_spec)
_loader.exec_module(gate)

REGISTRY = json.loads((ROOT / "catalog" / "dof-registry.json").read_text())
INCIDENTS = [{"id": "estate-doors", "issue": 8856}]
RP = "passkey.example.com"
NODE = shutil.which("node")

KEYS = r"""
import { generateKeyPairSync } from 'node:crypto';
const k = () => { const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { spki: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
           pkcs8: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url') }; };
process.stdout.write(JSON.stringify({ founder: k(), stranger: k() }));
"""

SIGN = r"""
import { createHash, createPrivateKey, sign } from 'node:crypto';
const [pkcs8, rp, challenge, cred] = process.argv.slice(2);
const sha = b => createHash('sha256').update(b).digest();
const key = createPrivateKey({ key: Buffer.from(pkcs8, 'base64url'), format: 'der', type: 'pkcs8' });
const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin: 'https://' + rp, challenge, crossOrigin: false }));
const auth = Buffer.concat([sha(Buffer.from(rp)), Buffer.from([0x05]), Buffer.alloc(4)]);
process.stdout.write(JSON.stringify({ credentialId: cred, authenticatorData: auth.toString('base64url'),
  clientDataJSON: client.toString('base64url'),
  signature: sign('sha256', Buffer.concat([auth, sha(client)]), key).toString('base64url') }));
"""

needs_node = pytest.mark.skipif(
    NODE is None, reason="the passkey verifier is a node module"
)


def run(cwd: Path, *args: str) -> str:
    return subprocess.run(
        args, cwd=cwd, capture_output=True, text=True, check=True, timeout=20
    ).stdout.strip()


def node(cwd: Path, src: str, *args: str) -> dict:
    script = cwd / "drv.mjs"
    script.write_text(src)
    try:
        return json.loads(run(cwd, NODE, str(script), *args))
    finally:
        script.unlink()


def now(minutes_ago: int = 0) -> str:
    t = dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=minutes_ago)
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"


@pytest.fixture
def estate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict:
    repo = tmp_path / "idp"
    repo.mkdir()
    git = lambda *a: run(repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", *a)  # noqa: E731
    git("init", "-q", "-b", "main")
    (repo / "README.md").write_text("estate\n")
    git("add", "-A")
    git("commit", "-qm", "enrol")
    enrolled = git("rev-parse", "HEAD")
    keys = node(repo, KEYS)
    cred = (
        base64.urlsafe_b64encode(hashlib.sha256(b"founder-cred").digest())
        .decode()
        .rstrip("=")
    )
    keyring = {
        "credentialId": cred,
        "publicKeySpki": keys["founder"]["spki"],
        "rpId": RP,
        "origin": f"https://{RP}",
        "enrollmentCommit": enrolled,
    }
    (repo / "catalog").mkdir()
    (repo / "catalog" / "founder-passkey.json").write_text(json.dumps(keyring))
    (repo / "bin").mkdir()
    shutil.copy(
        ROOT / "bin" / "idp-passkey-verify.mjs", repo / "bin" / "idp-passkey-verify.mjs"
    )
    (repo / "bin" / "dof-gate").write_text("# the judge\n")
    git("add", "-A")
    git("commit", "-qm", "base")
    base = git("rev-parse", "HEAD")
    git("checkout", "-qb", "lane/recovery")
    (repo / "bin" / "dof-gate").write_text("# the judge, repaired\n")
    (repo / ".trivyignore.yaml").write_text("vulnerabilities: []\n")
    git("add", "-A")
    git("commit", "-qm", "recovery")
    head = git("rev-parse", "HEAD")
    monkeypatch.chdir(repo)
    return {
        "repo": repo,
        "git": git,
        "base": base,
        "head": head,
        "keys": keys,
        "cred": cred,
    }


def approve(
    e: dict,
    *,
    who: str = "founder",
    minutes_ago: int = 0,
    issue: int = 8856,
    incident: str = "estate-doors",
    head: str | None = None,
) -> tuple[dict, dict]:
    """The founder's act: open the link, Face ID. Returns (posted carrier, the relay's list)."""
    req = gate.permit_request(
        e["base"], head or e["head"], issue, incident, now(minutes_ago)
    )
    assert req["ok"], req
    signed = node(
        e["repo"], SIGN, e["keys"][who]["pkcs8"], RP, req["challenge"], e["cred"]
    )
    return req, {req["challenge"]: [signed]}


def permit(e: dict, carrier: dict, relay: dict, incidents: list = INCIDENTS):
    return gate.recovery_permit(
        e["base"],
        incidents,
        carriers=lambda issue: [carrier],  # posted on the incident's thread by anyone
        assertions=lambda rp, ch: relay.get(ch, []),
    )


def judged(e: dict, head: str) -> list:
    out = []
    for sha in run(
        e["repo"], "git", "rev-list", "--reverse", f"{e['base']}..{head}"
    ).splitlines():
        changed = run(
            e["repo"],
            "git",
            "diff-tree",
            "--root",
            "--no-commit-id",
            "--name-only",
            "-r",
            sha,
        ).splitlines()
        out.append(
            {
                "sha": sha,
                **gate.evaluate(
                    REGISTRY,
                    INCIDENTS,
                    "fix: recovery\n\nGenesis-Resolves: estate-doors",
                    changed,
                ),
            }
        )
    return out


@needs_node
def test_without_a_permit_the_recovery_is_refused(estate):
    decisions = judged(estate, estate["head"])
    assert not decisions[0]["admitted"], "the fixture must reproduce the deadlock first"
    assert gate.apply_permit(decisions, None) == decisions


@needs_node
def test_the_founders_passkey_admits_exactly_the_approved_commits(estate):
    req, relay = approve(estate)
    p = permit(estate, req["manifest"], relay)
    assert p and p["commits"] == [estate["head"]], p
    out = gate.apply_permit(judged(estate, estate["head"]), p)
    assert all(d["admitted"] for d in out), out
    assert out[0]["reason"].startswith("founder passkey recovery permit"), out
    assert out[0]["refused_by_scope"], (
        "the refusal the permit overrode stays on the record"
    )


@needs_node
def test_the_link_shows_the_founder_what_is_signed(estate):
    req, _ = approve(estate)
    payload = req["approve_url"].split("#p=", 1)[1]
    lines = (
        base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))
        .decode()
        .split("\n")
    )
    assert lines[0] == "idp-founder-approval-v1"
    assert lines[2] == estate["base"] and lines[-1] == f"PR #8856 @ {estate['head']}"
    assert req["comment"].startswith("<!-- dof-recovery-permit {")
    assert gate.PERMIT_MARK.search(req["comment"])


@needs_node
def test_a_commit_pushed_after_the_approval_is_not_admitted(estate):
    req, relay = approve(estate)
    (estate["repo"] / "bin" / "dof-gate").write_text("# the judge, quietly loosened\n")
    estate["git"]("commit", "-qam", "after approval")
    later = estate["git"]("rev-parse", "HEAD")
    out = gate.apply_permit(
        judged(estate, later), permit(estate, req["manifest"], relay)
    )
    assert out[0]["admitted"] and not out[1]["admitted"], out


@needs_node
def test_a_strangers_key_is_not_the_founder(estate):
    req, relay = approve(estate, who="stranger")
    assert permit(estate, req["manifest"], relay) is None


@needs_node
def test_a_hand_edited_manifest_is_not_the_signed_one(estate):
    req, relay = approve(estate)
    forged = {**req["manifest"], "contentSha256": "0" * 64}
    assert permit(estate, forged, relay) is None


@needs_node
def test_a_permit_for_another_incident_does_not_open_this_one(estate):
    req, relay = approve(estate, issue=9999, incident="other-door")
    assert permit(estate, req["manifest"], relay) is None


@needs_node
def test_a_stale_approval_has_expired(estate):
    req, relay = approve(estate, minutes_ago=20)
    assert permit(estate, req["manifest"], relay) is None


@needs_node
def test_no_enrolled_key_on_base_means_no_one_can_sign(estate):
    req, relay = approve(estate)
    estate["base"] = run(
        estate["repo"], "git", "rev-parse", "HEAD~2"
    )  # before the keyring
    assert permit(estate, req["manifest"], relay) is None


@needs_node
def test_an_unreadable_relay_or_carrier_is_no_permit(estate):
    req, _ = approve(estate)

    def down(*_a):
        raise OSError("525")

    assert (
        gate.recovery_permit(estate["base"], INCIDENTS, carriers=down, assertions=down)
        is None
    )
    assert (
        gate.recovery_permit(
            estate["base"],
            INCIDENTS,
            carriers=lambda i: [req["manifest"]],
            assertions=down,
        )
        is None
    )


@needs_node
def test_a_blind_inventory_has_no_issue_to_carry_a_permit(estate):
    req, relay = approve(estate)
    blind = [{"id": "dof-probe", "issue": None}]
    assert permit(estate, req["manifest"], relay, incidents=blind) is None


def test_without_node_there_is_no_verifier_and_no_permit(monkeypatch):
    monkeypatch.setattr(shutil, "which", lambda _n: None)
    assert gate._node("x.mjs", [], ".") is None
