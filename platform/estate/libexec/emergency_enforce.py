"""Narrow emergency activation of the instruction boundary, then normal Greenlane delivery.

No arbitrary command, bypass flag, service restart, main push or hand deployment is exposed.
The founder authorized this emergency activation in the session recorded on idp#7480.
"""

from __future__ import annotations
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys
import time

HOME = Path(pwd.getpwuid(os.getuid()).pw_dir)
STATE = HOME / ".estate"
SOURCE = "platform/estate/bin/estate-execute"
MODULE = "platform/estate/libexec/instruction_boundary.py"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def command(argv, cwd=None, env=None):
    p = subprocess.run(  # noqa: S603 -- fixed-action argv; runtime/source digests checked here
        argv, cwd=cwd, env=env, capture_output=True, text=True
    )
    if p.returncode:
        raise RuntimeError(
            "command failed: " + str(argv) + "\n" + p.stdout + "\n" + p.stderr
        )
    return p


def atomic(dest, data, mode=0o600):
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".instruction-boundary.tmp")
    if tmp.exists():
        raise RuntimeError("stale activation temporary file: " + str(tmp))
    with tmp.open("xb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    tmp.chmod(mode)
    os.replace(tmp, dest)


def stage(root, policy_file, context_file):
    binary = STATE / "bin/estate-execute"
    if (STATE / "state/response-policy.json").exists():
        raise RuntimeError(
            "response policy already exists; inspect it instead of overwriting"
        )
    for rel in (SOURCE, MODULE, "tests/test_instruction_boundary.py"):
        if not (root / rel).is_file():
            raise RuntimeError("candidate missing " + rel)
    tests = command(
        [
            sys.executable,
            "-m",
            "unittest",
            "discover",
            "-s",
            "tests",
            "-p",
            "test_instruction_boundary.py",
            "-v",
        ],
        cwd=root,
    )
    log = tests.stdout + tests.stderr
    count = re.search(r"Ran (\d+) tests?", log)
    if not count or int(count.group(1)) == 0 or "\nOK" not in log:
        raise RuntimeError("non-empty passing conformance suite required")
    # Deliver code through the existing converger. Emergency activation changes only
    # the policy state; it never patches or repoints a managed executable.
    target_module = binary.resolve().parent.parent / "libexec/instruction_boundary.py"
    before = binary.read_bytes()
    if before != (root / SOURCE).read_bytes():
        raise RuntimeError(
            "installed executor has not converged to this candidate; no runtime patch applied"
        )
    module_bytes = (root / MODULE).read_bytes()
    if not target_module.is_file() or target_module.read_bytes() != module_bytes:
        raise RuntimeError(
            "installed boundary module has not converged to this candidate"
        )
    slot = (
        STATE
        / "emergency"
        / ("instruction-boundary-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()))
    )
    slot.mkdir(parents=True, exist_ok=False)
    compile(before, str(binary), "exec")
    compile(module_bytes, str(target_module), "exec")
    policy = json.loads(policy_file.read_text())
    context = json.loads(context_file.read_text())
    spec = importlib.util.spec_from_file_location(
        "staged_instruction_boundary", root / MODULE
    )
    b = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(b)
    b.validate_context(context, policy)
    proof = b.verify_live_claim(context)
    (slot / "module.py").write_bytes(module_bytes)
    (slot / "policy.json").write_text(json.dumps(policy, sort_keys=True))
    (slot / "context.json").write_text(json.dumps(context, sort_keys=True))
    (slot / "tests.log").write_text(log)
    manifest = {
        "version": 1,
        "scope": "shared estate-execute on this host; no claim of universal native-tool coverage",
        "claim": context["claim"],
        "agent": context["agent"],
        "claim_proof": proof,
        "root": str(root),
        "slot": str(slot),
        "before_sha256": sha(before),
        "binary_target": str(binary.resolve()),
        "module_target": str(target_module.resolve()),
        "module_sha256": sha(module_bytes),
        "policy_sha256": sha((slot / "policy.json").read_bytes()),
        "context_sha256": sha((slot / "context.json").read_bytes()),
        "tests_sha256": sha(log.encode()),
        "test_count": int(count.group(1)),
        "source_sha256": sha((root / SOURCE).read_bytes()),
        "binary_mode": binary.stat().st_mode & 0o777,
    }
    raw = json.dumps(manifest, sort_keys=True, indent=2).encode()
    (slot / "manifest.json").write_bytes(raw)
    print(
        json.dumps(
            {
                "stage": "ready",
                "manifest": str(slot / "manifest.json"),
                "manifest_sha256": sha(raw),
                "tests": manifest["test_count"],
            }
        )
    )
    return manifest


def activate(manifest_path, expected):
    raw = manifest_path.read_bytes()
    if not re.fullmatch(r"[0-9a-f]{64}", expected) or sha(raw) != expected:
        raise RuntimeError("activation manifest digest mismatch")
    m = json.loads(raw)
    slot = Path(m["slot"])
    root = Path(m["root"])
    if slot.resolve().parent != (STATE / "emergency").resolve():
        raise RuntimeError("manifest is outside emergency state")
    binary = STATE / "bin/estate-execute"
    module = Path(m["module_target"])
    if str(binary.resolve()) != m["binary_target"]:
        raise RuntimeError("managed executor target changed since staging")
    checks = [
        (binary, m["before_sha256"]),
        (module, m["module_sha256"]),
        (slot / "module.py", m["module_sha256"]),
        (slot / "policy.json", m["policy_sha256"]),
        (slot / "context.json", m["context_sha256"]),
        (slot / "tests.log", m["tests_sha256"]),
        (root / SOURCE, m["source_sha256"]),
        (root / MODULE, m["module_sha256"]),
    ]
    if any(sha(p.read_bytes()) != wanted for p, wanted in checks):
        raise RuntimeError(
            "runtime or candidate changed since staging; refusing stale activation"
        )
    if (STATE / "state/response-policy.json").exists():
        raise RuntimeError("activation target is already occupied")
    context = json.loads((slot / "context.json").read_text())
    spec = importlib.util.spec_from_file_location(
        "activation_instruction_boundary", slot / "module.py"
    )
    b = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(b)
    b.verify_live_claim(context)
    # Activate only policy state. There is no agent-controlled disable/rollback command.
    atomic(STATE / "state/response-policy.json", (slot / "policy.json").read_bytes())
    env = dict(os.environ)
    env.pop("ESTATE_CONTEXT_JSON", None)
    refused = subprocess.run(  # noqa: S603 -- fixed-action argv; runtime/source digests checked here
        [str(binary), "files.list", "path=" + str(root)],
        env=env,
        capture_output=True,
        text=True,
    )
    if refused.returncode != 3:
        raise RuntimeError(
            "live unanchored action was not refused; inspect " + str(slot)
        )
    env["ESTATE_CONTEXT_JSON"] = json.dumps(context)
    accepted = command(
        [str(binary), "files.list", "path=" + str(root / "tests")], env=env
    )
    issued = [
        l[len("[estate-response] ") :]
        for l in accepted.stderr.splitlines()
        if l.startswith("[estate-response] ")
    ]
    if not issued:
        raise RuntimeError("real anchored action issued no receipt")
    report = json.loads(issued[-1])
    (slot / "report.json").write_text(json.dumps(report, indent=2))
    verified = command(
        [str(binary), "--verify-report", str(slot / "report.json")], env=env
    )
    tampered = json.loads(json.dumps(report))
    tampered["outcome"]["operational"] = True
    (slot / "tampered.json").write_text(json.dumps(tampered))
    bad = subprocess.run(  # noqa: S603 -- fixed-action argv; runtime/source digests checked here
        [str(binary), "--verify-report", str(slot / "tampered.json")],
        env=env,
        capture_output=True,
        text=True,
    )
    spoof_env = dict(env)
    spoof_env.pop("ESTATE_CONTEXT_JSON", None)
    spoof_env["HOME"] = "/private/tmp"
    spoof = subprocess.run(  # noqa: S603 -- fixed-action argv; runtime/source digests checked here
        [str(binary), "files.list", "path=" + str(root)],
        env=spoof_env,
        capture_output=True,
        text=True,
    )
    result = {
        "activated": True,
        "scope": m["scope"],
        "instruction_id": context["instruction_id"],
        "claim": context["claim"],
        "manifest": str(manifest_path),
        "manifest_sha256": expected,
        "report": str(slot / "report.json"),
        "unanchored_exit": refused.returncode,
        "accepted_exit": accepted.returncode,
        "verification": json.loads(verified.stdout),
        "tampered_exit": bad.returncode,
        "home_spoof_exit": spoof.returncode,
        "runtime_sha256": sha(binary.read_bytes()),
        "policy_sha256": m["policy_sha256"],
        "limitations": [
            "Does not control native tools or direct-provider chat outside estate-execute.",
            "Ledger integrity is not authenticity against a privileged ledger writer.",
            "Execution success is not operational service certification.",
        ],
    }
    (slot / "acceptance.json").write_text(json.dumps(result, indent=2))
    (slot / "refusal.log").write_text(refused.stderr)
    if bad.returncode != 1 or spoof.returncode != 3:
        raise RuntimeError(
            "live rejection acceptance failed; guard remains active; inspect "
            + str(slot)
        )
    print(json.dumps(result, sort_keys=True))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=("stage", "activate"))
    ap.add_argument("--root", type=Path, required=True)
    ap.add_argument("--policy", type=Path)
    ap.add_argument("--context", type=Path)
    ap.add_argument("--manifest", type=Path)
    ap.add_argument("--sha256", default="")
    a = ap.parse_args()
    if a.action == "stage":
        if not a.policy or not a.context:
            ap.error("stage requires --policy and --context")
        stage(a.root.resolve(), a.policy, a.context)
    else:
        if not a.manifest:
            ap.error("activate requires --manifest and --sha256")
        activate(a.manifest, a.sha256)


if __name__ == "__main__":
    main()
