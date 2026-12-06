"""An installation token is stdout and nothing else (run 47633313285, d278826).

`tok=$(bin/idp-github-app token LANE 2>&1)` folded the helper's stderr (an OCI session notice)
into the token. The two-line value then failed `echo "tok=$tok" >> $GITHUB_OUTPUT` with
"Invalid format '***'" and left the verifier sending an invalid Authorization header. No workflow
may capture the token with stderr merged, and each capture must be validated as one token line.
"""

import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[1]
WORKFLOWS = sorted((ROOT / ".github" / "workflows").glob("*.yml"))
CAPTURE = re.compile(r"\$\(\s*bin/idp-github-app\s+token\b[^)]*\)")


def captures():
    for wf in WORKFLOWS:
        for n, line in enumerate(wf.read_text().splitlines(), 1):
            if CAPTURE.search(line):
                yield wf, n, line


def test_there_are_captures_to_grade():
    assert list(captures()), "no workflow mints an App token: the scan is blind"


def test_no_capture_merges_stderr_into_the_token():
    bad = [f"{wf.name}:{n}" for wf, n, line in captures() if "2>&1" in line]
    assert not bad, f"stderr merged into the token: {bad}"


def test_a_capture_that_keeps_stderr_apart_is_validated_as_one_token_line():
    # vault-seed.yml captures stdout only and never writes the step output; the ones that do
    # divert stderr must prove the value is one token line before it reaches GITHUB_OUTPUT.
    unvalidated = []
    for wf, n, line in captures():
        if "2>" not in line:
            continue
        window = "\n".join(wf.read_text().splitlines()[n : n + 2])
        if '[[ "$tok" =~ ^[A-Za-z0-9_]+$ ]]' not in window:
            unvalidated.append(f"{wf.name}:{n}")
    assert not unvalidated, f"token not validated as a single line: {unvalidated}"
