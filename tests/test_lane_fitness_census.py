"""The lane-fitness auth census applies the writer's rule (idp#8283, DBG-063).

Measured 2026-12-04: lane-fitness failed on 6 of 6 scheduled runs (29 Nov to 3 Dec) because the
census exited 1 on an UNSET deepseek key, while crates/meridian-fitness and admission treat an
unset optional key as a notice. A red schedule that never goes green certifies nothing, and the
founder cannot tell a refused key from an optional one that was never configured.

The embedded script is run exactly as the workflow runs it, with the provider HTTPS call stubbed:
no network, no secret value.

    python3 tests/test_lane_fitness_census.py --optimus
        -> optimus.legion.lane_census_matches_writer=1   (0 on the census before this change)
"""

from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import textwrap

import pytest
import yaml

ROOT = pathlib.Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github" / "workflows" / "lane-fitness.yml"
KEYS = {"DEEPSEEK_API_KEY": "k", "MINIMAX_API_KEY": "k", "OPENROUTER_API_KEY": "k"}
ALL_200 = {"deepseek": 200, "minimax": 200, "openrouter": 200}

STUB = """\
import io, urllib.error, urllib.request
CODES = {codes!r}
class R:
    def __init__(self, c): self.status = c
    def __enter__(self): return self
    def __exit__(self, *a): pass
def urlopen(req, timeout=0):
    host = req.full_url
    name = [n for n in CODES if n in host or HOSTS[n] in host][0]
    c = CODES[name]
    if c == "oserror": raise OSError("stub")
    if c != 200: raise urllib.error.HTTPError(host, c, "stub", {{}}, io.BytesIO())
    return R(c)
HOSTS = {hosts!r}
urllib.request.urlopen = urlopen
"""


def _script() -> str:
    wf = yaml.safe_load(WORKFLOW.read_text())
    step = next(
        s
        for s in wf["jobs"]["census"]["steps"]
        if s.get("name", "").startswith("lane auth census")
    )
    return textwrap.dedent(step["run"].split("<<'PY'\n", 1)[1].rsplit("PY", 1)[0])


def _hosts() -> dict:
    import tomllib

    return {
        n: tomllib.loads(
            (ROOT / f"platform/llm/pennyd/providers/{n}.toml").read_text()
        )["base_url"]
        for n in ALL_200
    }


def _census(keys: dict, codes: dict) -> tuple[int, str]:
    env = {k: v for k, v in os.environ.items() if not k.endswith("_API_KEY")}
    env.pop("GITHUB_STEP_SUMMARY", None)
    env.update(keys)
    code = STUB.format(codes=codes, hosts=_hosts()) + _script()
    r = subprocess.run(
        [sys.executable, "-c", code],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return r.returncode, r.stdout + r.stderr


def _without(name: str) -> dict:
    return {k: v for k, v in KEYS.items() if k != name}


CASES = [
    (
        "an unset optional key is a notice, not a failure",
        _without("DEEPSEEK_API_KEY"),
        ALL_200,
        0,
    ),
    ("every key set and answering", KEYS, ALL_200, 0),
    (
        "a refused key is the founder-secret boundary",
        KEYS,
        {**ALL_200, "minimax": 401},
        1,
    ),
    (
        "a refusal is still fatal beside an unset key",
        _without("DEEPSEEK_API_KEY"),
        {**ALL_200, "openrouter": 403},
        1,
    ),
    ("no keys: nothing is certified", {}, ALL_200, 1),
    (
        "every lane unreachable: nothing is certified",
        KEYS,
        {n: "oserror" for n in ALL_200},
        1,
    ),
    (
        "one healthy lane among server errors still certifies",
        KEYS,
        {"deepseek": 500, "minimax": 500, "openrouter": 200},
        0,
    ),
]


@pytest.mark.parametrize("name,keys,codes,want", CASES, ids=[c[0] for c in CASES])
def test_census(name, keys, codes, want):
    rc, out = _census(keys, codes)
    assert rc == want, out


def test_an_unset_key_is_named_in_the_output_not_hidden():
    rc, out = _census(_without("DEEPSEEK_API_KEY"), ALL_200)
    assert rc == 0 and "UNCONFIGURED" in out and "deepseek" in out


def _optimus() -> int:
    try:
        rc, _ = _census(_without("DEEPSEEK_API_KEY"), ALL_200)
        rc2, _ = _census(KEYS, {**ALL_200, "minimax": 401})
    except Exception as exc:  # noqa: BLE001 - a broken measurement is BLIND, never 0
        print(f"BLIND: {type(exc).__name__}", file=sys.stderr)
        return 2
    print(
        f"optimus.legion.lane_census_matches_writer={1 if (rc == 0 and rc2 == 1) else 0}"
    )
    return 0


if __name__ == "__main__":
    if "--optimus" in sys.argv[1:]:
        raise SystemExit(_optimus())
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))
