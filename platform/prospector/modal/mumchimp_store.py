"""Modal runtime for Mumchimp (Store.Api + Store.Web), deployed by idp's mumchimp-deploy (idp#9198).

Why this file is in idp and not prospector: the delivery repo owns how a product runs (the cluster
manifests for this same store live beside it in platform/prospector/). prospector owns what runs:
the Dockerfiles, the code, and the pure config helpers in
store_platform/deploy/modal/modal_app.py, which this file loads and reuses rather than copies.

What it fixes. `modal deploy` of prospector's descriptor refused both images (run 47283207541):
  "We were unable to determine the version of Python installed in the Image provided for the
   store_api Function"
Modal starts every function through a Python wrapper inside the image, and neither image has one:
  - mcr.microsoft.com/dotnet/aspnet:9.0 (Debian, glibc): add_python injects a standalone CPython,
    and the Dockerfile's ENTRYPOINT ["dotnet", ...] is cleared so it cannot swallow Modal's start
    command (the function body starts dotnet itself).
  - node:22-alpine (musl): the glibc standalone build cannot run there, so Alpine's own python3 is
    installed; Modal ships musllinux client mounts for it.

Names are unchanged (app mumchimp-store, volume mumchimp-store-data, secret mumchimp-store-api-env),
so the live volume and the secret bin/idp-vault-to-modal writes are the ones this app uses.
"""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
from pathlib import Path

import modal

# Same depth as in the checkout: prospector's module computes STORE_PLATFORM_DIR as parents[2] of
# its own path at import, so a shallower mount (/root/x.py) raises IndexError inside the container.
HELPERS_IN_CONTAINER = "/opt/mumchimp/store_platform/deploy/modal/modal_app.py"


def helpers_path() -> Path:
    """prospector's descriptor: the checkout on the deploy runner, the mounted copy in a container."""
    if not modal.is_local():
        return Path(HELPERS_IN_CONTAINER)
    root = Path(
        os.environ.get("MUMCHIMP_STORE_PLATFORM", "prospector/store_platform")
    ).resolve()
    return root / "deploy" / "modal" / "modal_app.py"


def load_helpers(path: Path):
    """Execute prospector's descriptor with `import modal` failing, so it defines only its constants
    and pure helpers (it guards `import modal` for exactly that case) and never a second App."""
    if not path.is_file():
        raise FileNotFoundError(f"prospector Modal descriptor not found at {path}")
    spec = importlib.util.spec_from_file_location("mumchimp_modal_helpers", path)
    mod = importlib.util.module_from_spec(spec)
    had, saved = "modal" in sys.modules, sys.modules.get("modal")
    sys.modules["modal"] = None  # type: ignore[assignment]  # import modal -> ImportError
    try:
        spec.loader.exec_module(mod)  # type: ignore[union-attr]
    finally:
        if had:
            sys.modules["modal"] = saved  # type: ignore[assignment]
        else:
            del sys.modules["modal"]
    return mod


H = load_helpers(helpers_path())
SOURCE = Path(H.STORE_PLATFORM_DIR)

# A rehearsal (bin/idp-rehearse-mumchimp) deploys these same images and code under its own app,
# volume and secret names, so proving a head before admission never touches the live store.
APP_NAME = os.environ.get("MUMCHIMP_MODAL_APP") or H.APP_NAME
VOLUME_NAME = os.environ.get("MUMCHIMP_MODAL_VOLUME") or H.VOLUME_NAME
SECRET_NAME = os.environ.get("MUMCHIMP_MODAL_SECRET") or H.SECRET_NAME

app = modal.App(APP_NAME)
store_volume = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
api_secret = modal.Secret.from_name(SECRET_NAME)

api_image = (
    modal.Image.from_dockerfile(
        path=str(SOURCE / "src" / "Store.Api" / "Dockerfile"),
        context_dir=str(SOURCE),
        add_python="3.12",
    )
    .entrypoint([])
    .add_local_file(str(helpers_path()), HELPERS_IN_CONTAINER)
)

web_image = (
    modal.Image.from_dockerfile(
        path=str(SOURCE / "src" / "Store.Web" / "Dockerfile"),
        context_dir=str(SOURCE / "src" / "Store.Web"),
        build_args=H.build_web_build_args() if modal.is_local() else {},
    )
    .entrypoint([])
    .run_commands(
        "apk add --no-cache python3", "ln -sf /usr/bin/python3 /usr/bin/python"
    )
    .add_local_file(str(helpers_path()), HELPERS_IN_CONTAINER)
)


@app.function(
    image=api_image,
    volumes={"/data": store_volume},
    secrets=[api_secret],
    cpu=1.0,
    memory=1024,
    min_containers=H.API_MIN_CONTAINERS,
    max_containers=H.API_MAX_CONTAINERS,  # SQLite single-writer: never more than one
    scaledown_window=300,
)
@modal.concurrent(max_inputs=64)
@modal.web_server(port=H.API_PORT, startup_timeout=120)
def store_api() -> None:
    env = os.environ.copy()
    for k, v in H.build_api_env().items():
        env.setdefault(k, v)
    # /usr/bin/dotnet: the official aspnet image links it to /usr/share/dotnet/dotnet.
    subprocess.Popen(["/usr/bin/dotnet", "Store.Api.dll"], cwd="/app", env=env)


@app.function(
    image=web_image,
    cpu=1.0,
    memory=1024,
    min_containers=H.WEB_MIN_CONTAINERS,
    scaledown_window=300,
)
@modal.concurrent(max_inputs=100)
@modal.web_server(port=H.WEB_PORT, startup_timeout=120)
def store_web() -> None:
    env = os.environ.copy()
    env.setdefault("NODE_ENV", "production")
    env.setdefault("PORT", str(H.WEB_PORT))
    # Modal's web_server proxy reaches the container over its network interface, not loopback.
    env.setdefault("HOSTNAME", "0.0.0.0")  # noqa: S104
    # /usr/local/bin/node: where the official node images install it.
    subprocess.Popen(["/usr/local/bin/node", "server.js"], cwd="/app", env=env)


# Artifact identity (#9284, Meridian 2300). Store.Api maps no /health and Store.Web is a Next.js
# server, so neither can say which commit it runs. This endpoint is deployed by the same
# `modal deploy` as both runtimes and carries the commit that deploy shipped (COMMIT_SHA, set by
# mumchimp-deploy.yml and the rehearsal): production-proof reads it and refuses any other commit.
# Labelled per app, so the rehearsal app's endpoint never collides with production's.
COMMIT_SHA = os.environ.get("COMMIT_SHA", "")
identity_image = (
    modal.Image.debian_slim()
    .pip_install("fastapi[standard]")
    .env({"COMMIT_SHA": COMMIT_SHA})
)


@app.function(image=identity_image, scaledown_window=60)
@modal.fastapi_endpoint(method="GET", label=f"{APP_NAME}-identity")
def store_identity() -> dict:
    return {"app": APP_NAME, "commit_sha": os.environ.get("COMMIT_SHA") or None}
