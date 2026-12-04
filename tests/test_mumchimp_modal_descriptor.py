"""platform/prospector/modal/mumchimp_store.py: the images Modal can start, from prospector's helpers (idp#9198).

Run 47283207541 died at `modal deploy`: "unable to determine the version of Python installed in the
Image provided for the store_api Function". These falsifiers load the descriptor against a fake
`modal` that records every image call, with a prospector-shaped helper module beside it.
"""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
DESCRIPTOR = ROOT / "platform" / "prospector" / "modal" / "mumchimp_store.py"
WORKFLOWS = (
    ROOT / ".github" / "workflows" / "mumchimp-deploy.yml",
    ROOT / "platform" / "prospector" / "workflow" / "mumchimp-deploy.yml",
)

# prospector's descriptor, reduced to the shape the loader relies on: a guarded `import modal`,
# module constants, pure helpers, and an App that must NOT be created when modal is absent.
HELPERS = """
from pathlib import Path
APP_NAME = "mumchimp-store"
VOLUME_NAME = "mumchimp-store-data"
SECRET_NAME = "mumchimp-store-api-env"
API_PORT = 8080
WEB_PORT = 3000
API_MAX_CONTAINERS = 1
API_MIN_CONTAINERS = 1
WEB_MIN_CONTAINERS = 1
STORE_PLATFORM_DIR = Path(__file__).resolve().parents[2]
def build_web_build_args(env=None):
    return {"NEXT_PUBLIC_API_URL": "https://api.mumchimp.com"}
def build_api_env():
    return {"ASPNETCORE_URLS": "http://+:8080"}
try:
    import modal
except ImportError:
    modal = None
if modal is not None:
    raise AssertionError("the loader let prospector's descriptor see modal and build a second App")
"""


class FakeImage:
    def __init__(self, calls: list, kind: str, **kw):
        self.calls, self.kind = calls, kind
        calls.append((kind, "from_dockerfile", kw))

    def _rec(self, op, *a, **kw):
        self.calls.append((self.kind, op, a or kw))
        return self

    def entrypoint(self, cmds):
        return self._rec("entrypoint", cmds)

    def run_commands(self, *cmds):
        return self._rec("run_commands", *cmds)

    def add_local_file(self, local, remote):
        return self._rec("add_local_file", local, remote)

    def pip_install(self, *pkgs):
        return self._rec("pip_install", *pkgs)

    def env(self, values):
        return self._rec("env", values)


def fake_modal(calls: list, local: bool = True):
    m = types.ModuleType("modal")
    m.is_local = lambda: local
    m.App = lambda name: types.SimpleNamespace(
        name=name,
        function=lambda **kw: lambda f: (calls.append(("fn", f.__name__, kw)), f)[1],
    )

    class Image:
        @staticmethod
        def from_dockerfile(path, **kw):
            kind = "api" if "Store.Api" in str(path) else "web"
            return FakeImage(calls, kind, path=str(path), **kw)

        @staticmethod
        def debian_slim(**kw):
            return FakeImage(calls, "identity", **kw)

    m.Image = Image
    m.Volume = types.SimpleNamespace(from_name=lambda n, **kw: ("volume", n))
    m.Secret = types.SimpleNamespace(from_name=lambda n: ("secret", n))
    m.concurrent = lambda **kw: lambda f: f
    m.web_server = lambda **kw: (
        lambda f: (calls.append(("web_server", f.__name__, kw)), f)[1]
    )
    m.fastapi_endpoint = lambda **kw: (
        lambda f: (calls.append(("fastapi_endpoint", f.__name__, kw)), f)[1]
    )
    return m


@pytest.fixture()
def loaded(tmp_path, monkeypatch):
    sp = tmp_path / "store_platform"
    (sp / "deploy" / "modal").mkdir(parents=True)
    (sp / "deploy" / "modal" / "modal_app.py").write_text(HELPERS, encoding="utf-8")
    calls: list = []
    monkeypatch.setitem(sys.modules, "modal", fake_modal(calls))
    monkeypatch.setenv("MUMCHIMP_STORE_PLATFORM", str(sp))
    spec = importlib.util.spec_from_file_location(
        "mumchimp_store_under_test", DESCRIPTOR
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod, calls, sp


def ops(calls, kind):
    return [(op, arg) for k, op, arg in calls if k == kind]


def test_api_image_carries_python_and_drops_the_dotnet_entrypoint(loaded):
    _, calls, sp = loaded
    api = ops(calls, "api")
    assert api[0][0] == "from_dockerfile"
    assert api[0][1]["add_python"] == "3.12"
    assert api[0][1]["path"] == str(sp / "src" / "Store.Api" / "Dockerfile")
    assert ("entrypoint", ([],)) in api


def test_web_image_installs_alpine_python_not_the_glibc_standalone(loaded):
    _, calls, _ = loaded
    web = ops(calls, "web")
    assert "add_python" not in web[0][1]
    assert web[0][1]["build_args"] == {
        "NEXT_PUBLIC_API_URL": "https://api.mumchimp.com"
    }
    run = [a for op, a in web if op == "run_commands"]
    assert run and "apk add --no-cache python3" in run[0]
    assert ("entrypoint", ([],)) in web


def test_helpers_reach_the_container_for_build_api_env(loaded):
    mod, calls, sp = loaded
    for kind in ("api", "web"):
        assert (
            "add_local_file",
            (str(sp / "deploy" / "modal" / "modal_app.py"), mod.HELPERS_IN_CONTAINER),
        ) in ops(calls, kind)
        assert ops(calls, kind)[-1][0] == "add_local_file", (
            "a runtime mount must be the last image step"
        )


def test_names_ports_and_single_writer_come_from_prospector(loaded):
    mod, calls, _ = loaded
    assert mod.app.name == "mumchimp-store"
    fns = {name: kw for k, name, kw in calls if k == "fn"}
    assert fns["store_api"]["max_containers"] == 1
    assert fns["store_api"]["secrets"] == [("secret", "mumchimp-store-api-env")]
    assert fns["store_api"]["volumes"] == {"/data": ("volume", "mumchimp-store-data")}
    ports = {name: kw["port"] for k, name, kw in calls if k == "web_server"}
    assert ports == {"store_api": 8080, "store_web": 3000}


def test_loader_restores_modal_and_fails_loud_without_a_checkout(tmp_path, monkeypatch):
    calls: list = []
    fm = fake_modal(calls)
    monkeypatch.setitem(sys.modules, "modal", fm)
    monkeypatch.setenv("MUMCHIMP_STORE_PLATFORM", str(tmp_path / "absent"))
    spec = importlib.util.spec_from_file_location("mumchimp_store_absent", DESCRIPTOR)
    mod = importlib.util.module_from_spec(spec)
    with pytest.raises(
        FileNotFoundError, match="prospector Modal descriptor not found"
    ):
        spec.loader.exec_module(mod)
    assert sys.modules["modal"] is fm


def test_deploy_workflows_deploy_this_descriptor_after_the_secret_carry():
    for wf in WORKFLOWS:
        text = wf.read_text(encoding="utf-8")
        carry = text.find(
            "bin/idp-vault-to-modal prospector-store-api-env mumchimp-store-api-env"
        )
        deploy = text.find("modal deploy platform/prospector/modal/mumchimp_store.py")
        assert -1 < carry < deploy, wf
        assert "MUMCHIMP_STORE_PLATFORM: prospector/store_platform" in text, wf
        assert (
            "modal deploy prospector/store_platform/deploy/modal/modal_app.py"
            not in text
        ), wf


def test_container_mount_is_deep_enough_for_prospectors_parents_2(tmp_path):
    # In the container the helpers are imported from HELPERS_IN_CONTAINER; prospector computes
    # Path(__file__).resolve().parents[2] at import, so the mount path needs at least three parents.
    text = DESCRIPTOR.read_text(encoding="utf-8")
    mount = text.split('HELPERS_IN_CONTAINER = "', 1)[1].split('"', 1)[0]
    assert Path(mount).parents[2].as_posix() not in ("/", ".")
    assert mount.endswith("/store_platform/deploy/modal/modal_app.py")


def test_deploy_verify_probes_a_route_store_api_serves_and_waits_for_cold_start():
    # Store.Api maps /catalog, /catalog/{id}, /healthz/money-rail; never /health.
    for wf in WORKFLOWS:
        text = wf.read_text(encoding="utf-8")
        assert '/catalog")' in text and '/health")' not in text, wf
        assert "time.monotonic() + 300" in text, wf


def test_the_deploy_carries_its_commit_identity(loaded, monkeypatch):
    # #9284: production-proof reads the commit this deploy shipped from the identity endpoint.
    mod, calls, _ = loaded
    eps = [
        kw
        for k, name, kw in calls
        if k == "fastapi_endpoint" and name == "store_identity"
    ]
    assert (
        eps
        and eps[0]["label"] == "mumchimp-store-identity"
        and eps[0]["method"] == "GET"
    )
    monkeypatch.setenv("COMMIT_SHA", "a" * 40)
    assert mod.store_identity() == {"app": "mumchimp-store", "commit_sha": "a" * 40}
    monkeypatch.delenv("COMMIT_SHA")
    assert mod.store_identity()["commit_sha"] is None
