"""Router catalog: every model the router serves, asked of the providers themselves, written into
every installed harness so each harness's picker is exactly the router.

Run it as `python3 platform/llm/router_catalog.py`: the router is pennyd, and its own
GET /v1/models is the one list every harness shows. It never blocks the router.

  router -> catalog      pennyd's GET /v1/models lists every model it serves, and nothing else
                         is asked: no provider library, no static list. A lane pinned to its own
                         endpoint (lanes.json "bases", e.g. a subscription plan) is listed from
                         that endpoint, and a model stays only if it answers a one-token call:
                         Z.ai's plan /models lists glm-5.3-flashx, which the plan refuses (#5697).
  catalog  -> harnesses  one adapter per harness config schema. A harness is added by adding one
                         adapter; a provider needs nothing here at all.

A harness config that does not parse cleanly is left untouched and reported: this never rewrites
a file it cannot read back exactly.
"""

from __future__ import annotations

import concurrent.futures
import json
import os
import sys
import time
from pathlib import Path

# Project cloud routing into clients. The Mac never hosts inference or fallback.
# An explicit override must also be a remote HTTPS endpoint (#8061).
DEFAULT_ROUTER = "https://llm.meridianlabs.cloud/v1"


def cloud_router_url(raw: str) -> str:
    """Require cloud HTTPS before writing any OpenCode or Pi client configuration."""
    import ipaddress
    from urllib.parse import urlsplit

    url = raw.strip().rstrip("/")
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    if (
        parsed.scheme != "https"
        or not host
        or parsed.username is not None
        or parsed.password is not None
        or parsed.fragment
        or host == "localhost"
        or host.endswith(".localhost")
    ):
        raise ValueError("estate router must use an HTTPS cloud endpoint")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        if not ip.is_global:
            raise ValueError("estate router cannot be a non-global IP")
    return url


ROUTER = cloud_router_url(os.environ.get("ESTATE_ROUTER_URL") or DEFAULT_ROUTER)
KEY_ENV = "PENNYD_API_KEY"  # the one key every harness presents to the router
DISCOVER_TIMEOUT_S = 30


def _http(url: str, key: str, body: dict | None = None) -> dict:
    import urllib.request

    if not url.startswith(("https://", "http://")):
        raise ValueError(f"not an http(s) endpoint: {url}")
    req = urllib.request.Request(  # noqa: S310 - scheme asserted above
        url,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=DISCOVER_TIMEOUT_S) as r:  # noqa: S310
        return json.load(r)


def answers(base: str, key: str, model: str) -> bool:
    """Whether the endpoint serves this model to this key. Only a refusal (4xx) says no: a
    timeout or a 5xx is the endpoint's trouble, not the plan's, and never hides a model."""
    import urllib.error

    try:
        _http(
            base + "/chat/completions",
            key,
            {
                "model": model,
                "max_tokens": 1,
                "messages": [{"role": "user", "content": "1"}],
            },
        )
    except urllib.error.HTTPError as e:
        return not 400 <= e.code < 500
    except OSError:
        return True
    return True


def listed(base: str, key: str) -> list[str]:
    """The models the endpoint itself lists, kept only if it answers each one."""
    ids = sorted(m["id"] for m in _http(base + "/models", key)["data"])
    return [m for m in ids if answers(base, key, m)]  # one at a time: never a burst


def router_models(key: str, base: str | None = None) -> dict[str, list[str]]:
    """provider -> "<provider>/<model>" ids, from pennyd's own GET /v1/models."""
    out: dict[str, list[str]] = {}
    for m in _http((base or ROUTER).rstrip("/") + "/models", key)["data"]:
        out.setdefault(m["id"].split("/", 1)[0], []).append(m["id"])
    return {p: sorted(ids) for p, ids in out.items()}


def discover(
    providers: dict[str, list[str]], bases: dict[str, str] | None = None
) -> dict[str, list[str]]:
    """provider -> sorted "<provider>/<model>" ids, from each provider's own listing."""
    bases = bases or {}

    def one(p: str, var: str) -> tuple[str, list[str]]:
        if p in bases:
            ids = listed(bases[p].rstrip("/"), os.environ.get(var, ""))
        else:
            ids = router_models(os.environ.get(KEY_ENV, "")).get(p, [])
        return p, sorted({m if m.startswith(p + "/") else f"{p}/{m}" for m in ids})

    out: dict[str, list[str]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        futs = [ex.submit(one, p, vs[0]) for p, vs in providers.items() if vs]
        # A plan's listing waits on one probe per model, one after another.
        for f in concurrent.futures.as_completed(futs, timeout=DISCOVER_TIMEOUT_S * 20):
            try:
                p, ids = f.result(timeout=DISCOVER_TIMEOUT_S)
                out[p] = ids
            except Exception as e:  # one provider down never hides the others
                print(f"warn  catalog: {e}", file=sys.stderr)
    return out


def all_models(catalog: dict) -> list[str]:
    ids = list(catalog.get("aliases", []))
    for p in sorted(catalog.get("models", {})):
        ids += catalog["models"][p]
    return list(dict.fromkeys(ids))


def _load_json(path: Path) -> dict | None:
    """The file as JSON, {} when absent, None when it exists but is not plain JSON."""
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text())
    except ValueError:
        return None


def _write_json(path: Path, data: dict) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    tmp.replace(path)


def opencode(catalog: dict, home: Path) -> str:
    path = home / ".config" / "opencode" / "opencode.jsonc"
    if not path.parent.exists():
        return "absent"
    data = _load_json(path)
    if data is None:
        return f"skipped: {path} is not plain JSON"
    prov = data.setdefault("provider", {}).setdefault("pennyd", {})
    prov.setdefault("npm", "@ai-sdk/openai-compatible")
    prov.setdefault("name", "pennyd")
    prov.setdefault("options", {}).update(
        baseURL=catalog["router"], apiKey="{env:%s}" % KEY_ENV
    )
    prov["models"] = {m: {"name": m} for m in all_models(catalog)}
    _write_json(path, data)
    return f"{len(prov['models'])} models"


def working_window() -> int:
    """The router's per-call input ceiling: the one number a harness must compact against.

    Read from request_ceiling so the two cannot drift. A harness told nothing assumes its own
    default (pi: 128000), compacts against that, and meets the router's refusal at a different
    size than it planned for."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import request_ceiling  # noqa: PLC0415 -- sibling module; importable on its own

    return request_ceiling.MAX_INPUT_TOKENS


def _tokens(size: str) -> int:
    """`pi --list-models` sizes: "200K", "204.8K", "1M"."""
    scale = {"K": 1_000, "M": 1_000_000}.get(size[-1:].upper(), 1)
    return int(float(size.rstrip("KMkm")) * scale)


def parse_list_models(text: str) -> dict[str, dict[str, int]]:
    """provider -> model id -> context window, from `pi --list-models`' table."""
    out: dict[str, dict[str, int]] = {}
    for line in text.splitlines()[1:]:
        cols = line.split()
        if len(cols) >= 3:
            try:
                out.setdefault(cols[0], {})[cols[1]] = _tokens(cols[2])
            except ValueError:
                continue
    return out


def pi_bin() -> str | None:
    """pi's executable. launchd starts the router with PATH=/usr/bin:/bin:/usr/sbin:/sbin, and
    pi lives under nvm, so PATH alone never finds it there."""
    import glob
    import shutil

    found = os.environ.get("ESTATE_PI_BIN") or shutil.which("pi")
    if found:
        return found
    nvm = sorted(glob.glob(str(Path.home() / ".nvm/versions/node/*/bin/pi")))
    return nvm[-1] if nvm else None


def pi_listed() -> dict[str, dict[str, int]] | None:
    """Every model pi can call right now, with the window pi compacts against. None when pi is
    not found or does not answer: the overrides it feeds are then left as they were."""
    import subprocess

    exe = pi_bin()
    if exe is None:
        return None
    # pi is `#!/usr/bin/env node`: its own directory holds the node it was installed with.
    env = {
        **os.environ,
        "PATH": str(Path(exe).parent) + os.pathsep + os.environ.get("PATH", ""),
    }
    try:
        r = subprocess.run(  # noqa: S603 -- configured pi CLI, fixed --list-models argv, no shell
            [exe, "--list-models"],
            capture_output=True,
            text=True,
            timeout=DISCOVER_TIMEOUT_S,
            env=env,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return parse_list_models(r.stdout) if r.returncode == 0 else None


def pi(catalog: dict, home: Path) -> str:
    path = home / ".pi" / "agent" / "models.json"
    if not path.parent.exists():
        return "absent"
    data = _load_json(path)
    if data is None:
        return f"skipped: {path} is not plain JSON"
    # Without contextWindow pi resolves every model to 128000 (provider-composer.js), measured
    # 2026-10-20 with `pi --list-models`. It then compacts against 128000 while the router allows
    # 200000, or, worse, against nothing it can see when a single turn is larger than either.
    window = working_window()
    models = [{"id": m, "contextWindow": window} for m in all_models(catalog)]
    providers = data.setdefault("providers", {})
    providers["estate"] = {
        "baseUrl": catalog["router"],
        "api": "openai-completions",
        "apiKey": "$" + KEY_ENV,
        "models": models,
    }
    # pi also calls providers directly with its own keys (auth.json), never touching the router.
    # Those built-in models declare their native windows (deepseek-flash, deepseek-v4-pro and
    # MiniMax-M3: 1M), so pi compacted against 1M: 7,912 of 7,936 over-ceiling pi calls went
    # this way (docs/diagnoses, idp#6675). Each model above the ceiling is capped to it; one at
    # or below keeps its own window, which is the real limit there.
    listed = pi_listed()
    if listed is None:
        _write_json(path, data)
        return f"{len(models)} models, direct not checked (pi not found)"
    capped = 0
    for provider, windows in listed.items():
        if provider == "estate":
            continue
        for model_id, native in windows.items():
            # pi lists a window after applying the overrides, so a model capped by an earlier
            # run shows the ceiling, not its native size: it stays capped and is counted.
            existing = (
                providers.get(provider, {}).get("modelOverrides", {}).get(model_id, {})
            )
            if native > window or existing.get("contextWindow") == window:
                overrides = providers.setdefault(provider, {}).setdefault(
                    "modelOverrides", {}
                )
                overrides.setdefault(model_id, {})["contextWindow"] = window
                capped += 1
    _write_json(path, data)
    return f"{len(models)} models, {capped} direct capped"


def dsh(catalog: dict, home: Path) -> str:
    """dsh's web profile: the estate provider lists exactly the router's models."""
    path = home / ".dsh" / "profiles" / "web" / "cordis.patch.yml"
    if not path.is_file():
        return "absent"
    rows = _load_json(path)
    if not isinstance(rows, list):
        return f"skipped: {path} is not a JSON list"
    window = working_window()
    models = [
        {"id": m, "name": m, "contextWindow": window} for m in all_models(catalog)
    ]
    for row in rows:
        if row.get("id") == "llm-pi-ai":
            provider = row.setdefault("config", {}).setdefault("providers", {})
            est = provider.setdefault("estate", {})
            est["baseURL"] = catalog["router"]
            est["models"] = models
    _write_json(path, rows)
    return f"{len(models)} models"


ADAPTERS = {"opencode": opencode, "pi": pi, "dsh": dsh}


def build(
    lanes: dict, discovered: dict[str, list[str]], router: str | None = None
) -> dict:
    return {
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "router": router or ROUTER,
        "aliases": sorted(m for m in lanes.get("served", []) if "*" not in m),
        "models": discovered,
    }


def sync(catalog: dict, home: Path) -> dict[str, str]:
    result = {}
    for name, adapt in ADAPTERS.items():
        try:
            result[name] = adapt(catalog, home)
        except Exception as e:
            result[name] = f"error: {e}"
    return result


def main(lanes_path: str | None = None) -> int:
    lanes = json.loads(Path(lanes_path).read_text()) if lanes_path else {}
    if lanes.get("providers"):
        discovered = discover(lanes["providers"], lanes.get("bases", {}))
    else:
        discovered = router_models(os.environ.get(KEY_ENV, ""))
    catalog = build(lanes, discovered)
    catalog["harnesses"] = sync(catalog, Path.home())
    out = Path(lanes_path) if lanes_path else Path.home() / ".estate/pennyd/lanes.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    _write_json(out.with_name("catalog.json"), catalog)
    n = sum(len(v) for v in catalog["models"].values())
    print(
        f"catalog {n} models from {len(catalog['models'])} providers; harnesses {catalog['harnesses']}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else None))
