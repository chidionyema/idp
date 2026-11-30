"""crew#227 CP4 (KINI spec 4.4): SPIRE runs on the estate cluster through Flux, not through a hand on a Mac.
Rung 2 properties over the manifests, rung 4 for the Kyverno refusal the chaos-mesh row already paid for:
  1. every Flux row that reconciles ./platform/spire waits on the HelmRelease, and with no row
     platform/infra-budget.yaml records the directory as declared-only `reserved` (ADR 0048);
  2. the HelmRelease pins chart and version and reads its values from the one values.yaml through the
     generated ConfigMap (a value written twice drifts);
  3. SVIDs are short-lived (1h) and every pod is enrolled automatically (ClusterSPIFFEID default);
  4. the Kyverno exception lives in namespace kyverno, names only the SPIRE namespaces, waives only
     policies the rendered chart fails, and the same objects are still refused anywhere else.
"""

import pathlib
import re
import shutil
import subprocess

import pytest
import yaml

ROOT = pathlib.Path(__file__).resolve().parents[1]
SPIRE = ROOT / "platform" / "spire"
ESTATE_CODE = pathlib.Path(
    __import__("os").environ.get("ESTATE_CODE", str(ROOT.parent))
)
POLICIES = ESTATE_CODE / "prospector-main" / "deploy" / "k8s" / "policies"


def _docs(path):
    return [d for d in yaml.safe_load_all(pathlib.Path(path).read_text()) if d]


def _one(docs, kind, name):
    hits = [d for d in docs if d.get("kind") == kind and d["metadata"]["name"] == name]
    assert len(hits) == 1, (kind, name, len(hits))
    return hits[0]


def spire_row_problems(cluster_docs, budget) -> list[str]:
    """Why the estate's SPIRE rows disagree with what it declares, or [] when they agree.

    c96359f4b1 (2026-09-26) cut the OKE Flux rows from ~80 to 7 and dropped the `spire` row,
    and ADR 0048 then recorded platform/spire as declared-only, decision `reserved`. The old
    test still demanded the row in clusters/oke/platform.yaml, so it went red for every lane
    that touched platform/spire, whatever the lane did (idp#8876).

    Both states are judged, so neither one passes by omission:
      - every Flux row that reconciles ./platform/spire, in any cluster tree, waits on the
        HelmRelease and does not set `wait` (Flux would ignore the health check and wait on
        every object instead; bin/idp-flux-wait-brake, incident 2026-09-10);
      - with no such row, platform/infra-budget.yaml must say platform/spire is declared-only
        on purpose (`reserved`), never just absent.
    """
    rows = [
        d
        for d in cluster_docs
        if d.get("kind") == "Kustomization"
        and (d.get("spec") or {}).get("path") == "./platform/spire"
    ]
    problems = []
    for ks in rows:
        name = ks["metadata"]["name"]
        if "wait" in ks["spec"]:
            problems.append(f"row {name} sets wait, so Flux drops its health check")
        hc = {
            (h.get("kind"), h.get("name"), h.get("namespace"))
            for h in ks["spec"].get("healthChecks") or []
        }
        if hc != {("HelmRelease", "spire", "spire-mgmt")}:
            problems.append(f"row {name} does not wait on HelmRelease spire-mgmt/spire")
    if not rows:
        entry = [
            d
            for d in (budget or {}).get("orphans") or []
            if d.get("path") == "platform/spire"
        ]
        if [e.get("decision") for e in entry] != ["reserved"]:
            problems.append(
                "no Flux row reconciles ./platform/spire and platform/infra-budget.yaml does "
                "not record it as declared-only `reserved` (ADR 0048)"
            )
    return problems


def _cluster_docs():
    return [d for p in sorted(ROOT.glob("clusters/*/**/*.yaml")) for d in _docs(p)]


def _row(**spec):
    return {"kind": "Kustomization", "metadata": {"name": "spire"}, "spec": spec}


GOOD_ROW = _row(
    path="./platform/spire",
    healthChecks=[{"kind": "HelmRelease", "name": "spire", "namespace": "spire-mgmt"}],
)
RESERVED = {"orphans": [{"path": "platform/spire", "decision": "reserved"}]}


def test_spire_row_waits_on_the_helmrelease():
    """The live tree and the admission list agree on SPIRE, whichever state they are in."""
    budget = yaml.safe_load((ROOT / "platform/infra-budget.yaml").read_text())
    assert spire_row_problems(_cluster_docs(), budget) == []


def test_the_spire_judge_refuses_each_disagreement_it_exists_to_catch():
    assert spire_row_problems([GOOD_ROW], {}) == []
    assert spire_row_problems([], RESERVED) == []
    waits = _row(**{**GOOD_ROW["spec"], "wait": True})
    assert spire_row_problems([waits], {}) == [
        "row spire sets wait, so Flux drops its health check"
    ]
    blind = _row(path="./platform/spire")
    assert spire_row_problems([blind], {}) == [
        "row spire does not wait on HelmRelease spire-mgmt/spire"
    ]
    cut = {"orphans": [{"path": "platform/spire", "decision": "cut"}]}
    for budget in ({}, cut):
        assert len(spire_row_problems([], budget)) == 1


def test_helmrelease_is_pinned_and_reads_the_one_values_file():
    docs = _docs(SPIRE / "helmrelease.yaml")
    hr = _one(docs, "HelmRelease", "spire")
    spec = hr["spec"]["chart"]["spec"]
    assert spec["chart"] == "spire" and re.fullmatch(
        r"\d+\.\d+\.\d+", str(spec["version"])
    )
    assert (
        _one(docs, "HelmRelease", "spire-crds")["spec"]["chart"]["spec"]["chart"]
        == "spire-crds"
    )
    assert "values" not in hr["spec"], "values live in values.yaml, not inline"
    assert hr["spec"]["valuesFrom"] == [
        {"kind": "ConfigMap", "name": "spire-values", "valuesKey": "values.yaml"}
    ]
    kz = yaml.safe_load((SPIRE / "kustomization.yaml").read_text())
    gen = kz["configMapGenerator"][0]
    assert gen["name"] == "spire-values" and gen["files"] == ["values.yaml"]
    assert kz["generatorOptions"]["disableNameSuffixHash"] is True


def test_svids_are_short_lived_and_every_pod_is_enrolled():
    v = yaml.safe_load((SPIRE / "values.yaml").read_text())
    assert v["spire-server"]["defaultX509SvidTTL"] == "1h"
    assert (
        v["spire-server"]["controllerManager"]["identities"]["clusterSPIFFEIDs"][
            "default"
        ]["enabled"]
        is True
    )
    assert v["global"]["spire"]["trustDomain"] == "estate.internal"


def test_exception_is_scoped_to_spire_namespaces_and_lives_in_kyverno():
    ex = _one(_docs(SPIRE / "exception.yaml"), "PolicyException", "spire")
    assert ex["metadata"]["namespace"] == "kyverno"
    ns = set(ex["spec"]["match"]["any"][0]["resources"]["namespaces"])
    assert ns == {"spire-mgmt", "spire-server", "spire-system"}


def _blind():
    for tool in ("kyverno", "helm", "kubectl"):
        if not shutil.which(tool):
            pytest.skip(f"BLIND: {tool} not on PATH")
    if not POLICIES.is_dir():
        pytest.skip(f"BLIND: policy set not at {POLICIES}")


def _render(tmp_path):
    docs = _docs(SPIRE / "helmrelease.yaml")
    hr = _one(docs, "HelmRelease", "spire")
    repo = _one(docs, "HelmRepository", "spiffe")
    spec = hr["spec"]["chart"]["spec"]
    r = subprocess.run(
        [
            "helm",
            "template",
            "spire",
            spec["chart"],
            "--repo",
            repo["spec"]["url"],
            "--version",
            str(spec["version"]),
            "-n",
            "spire-mgmt",
            "-f",
            str(SPIRE / "values.yaml"),
        ],
        capture_output=True,
        text=True,
    )
    if r.returncode:
        pytest.skip(f"BLIND: helm template failed (offline?): {r.stderr[-300:]}")
    out = tmp_path / "spire.yaml"
    out.write_text(r.stdout)
    return out


def _apply(tmp_path, resource, exception=None):
    policies = tmp_path / "policies.yaml"
    policies.write_text(
        subprocess.run(
            ["kubectl", "kustomize", str(POLICIES)],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
    )
    cmd = ["kyverno", "apply", str(policies), "--resource", str(resource)]
    if exception:
        cmd += ["--exception", str(exception)]
    out = subprocess.run(cmd, capture_output=True, text=True).stdout
    summary = [line for line in out.splitlines() if line.startswith("pass:")]
    assert summary, out
    counts = {
        k.strip(): int(v) for k, v in (kv.split(": ") for kv in summary[-1].split(","))
    }
    counts["failing_policies"] = set(
        re.findall(r"policy ([a-z0-9-]+) -> resource \S+ failed", out)
    )
    return counts


def test_incident_chaos_mesh_pattern_spire_admitted_with_its_exception_and_refused_without(
    tmp_path,
):
    _blind()
    rendered = _render(tmp_path)
    shipped = SPIRE / "exception.yaml"
    with_it = _apply(tmp_path, rendered, shipped)
    assert with_it["fail"] == 0 and with_it["skip"] > 0, with_it
    without = _apply(tmp_path, rendered)
    assert without["fail"] > 0
    waived = {e["policyName"] for e in _docs(shipped)[0]["spec"]["exceptions"]}
    assert waived == without["failing_policies"], {
        "waived_but_passing": waived - without["failing_policies"],
        "failing_but_not_waived": without["failing_policies"] - waived,
    }
    elsewhere = tmp_path / "elsewhere.yaml"
    elsewhere.write_text(
        rendered.read_text()
        .replace("namespace: spire-mgmt", "namespace: backstage")
        .replace('namespace: "spire-mgmt"', "namespace: backstage")
    )
    still_refused = _apply(tmp_path, elsewhere, shipped)
    assert still_refused["fail"] == without["fail"], (still_refused, without)


def _host_network_pods(rendered):
    return sorted(
        f"{d['kind']}/{d['metadata']['name']}"
        for d in _docs(rendered)
        if d.get("kind") in ("DaemonSet", "Deployment", "StatefulSet", "Job")
        and d["spec"]["template"]["spec"].get("hostNetwork", False)
    )


def test_incident_crew227_cp4_host_network_pod_needs_the_host_ports_waiver(tmp_path):
    """Incident 2026-08-27 (oke-check 33035070500): all eight spire-agent pods were refused with
    `host-ports-none` although the offline render passed with the shipped exception. The API server
    defaults every containerPort of a hostNetwork pod to a hostPort; `kyverno apply` on a template
    never applies that defaulting, so the render cannot see the refusal. Rule (rung 4): a rendered
    pod on the host network is admitted only if disallow-host-ports is waived for it, and the shipped
    chart keeps the agent off the host network."""
    _blind()
    rendered = _render(tmp_path)
    waived = {
        e["policyName"]
        for e in _docs(SPIRE / "exception.yaml")[0]["spec"]["exceptions"]
    }
    assert _host_network_pods(rendered) == [], (
        "spire-agent.hostNetwork must stay false in values.yaml"
    )
    assert "disallow-host-ports" not in waived, (
        "no host network, so no host-ports waiver either"
    )
    # detector, both ways: the chart default (hostNetwork: true) is what the incident shipped
    stripped = tmp_path / "default.yaml"
    stripped.write_text(
        rendered.read_text().replace(
            "      hostPID: true\n", "      hostPID: true\n      hostNetwork: true\n"
        )
    )
    assert _host_network_pods(stripped) == ["DaemonSet/spire-agent"]


def test_incident_crew227_cp4_failed_install_is_remediated_not_kept():
    """oke-check 33038080419: a Failed HelmRelease kept its refused DaemonSet after the values fix
    landed; the last failure must be uninstalled so the next attempt renders the current values."""
    docs = _docs(SPIRE / "helmrelease.yaml")
    hr = _one(docs, "HelmRelease", "spire")
    for phase in ("install", "upgrade"):
        rem = hr["spec"][phase]["remediation"]
        assert rem["retries"] >= 1
        assert rem["remediateLastFailure"] is True, phase


def test_incident_crew227_cp4_agent_off_host_network_must_reach_the_kubelet_by_node_address(
    tmp_path,
):
    """crew#227 CP4, cluster-state receipt 2026-08-27T07:00:02Z: eight spiffe-proof pods Failed with
    `rpc error: code = Unavailable desc = workload attestation failed` while csi_workloads listed all
    eight and the ClusterSPIFFEID reported 67 entries, 0 failures. #308 set hostNetwork: false; the
    chart's kubeletAddress.mode default "auto" resolves to 127.0.0.1:10250, which inside the pod
    network is the agent, not the kubelet. Rule (rung 4): an agent DaemonSet without hostNetwork
    carries KUBELET_ADDR from the downward API (status.hostIP or spec.nodeName) and its agent.conf
    names node_name_env KUBELET_ADDR."""
    rendered = _render(tmp_path)
    docs = [d for d in yaml.safe_load_all(rendered.read_text()) if d]
    ds = _one(docs, "DaemonSet", "spire-agent")
    pod = ds["spec"]["template"]["spec"]
    if pod.get("hostNetwork"):
        pytest.skip("agent is on the host network; localhost reaches the kubelet")
    agent = next(c for c in pod["containers"] if c["name"] == "spire-agent")
    env = {e["name"]: e for e in agent.get("env", [])}
    assert "KUBELET_ADDR" in env, (
        "kubeletAddress.mode must be hostip or hostname when hostNetwork is false"
    )
    field = env["KUBELET_ADDR"]["valueFrom"]["fieldRef"]["fieldPath"]
    assert field in ("status.hostIP", "spec.nodeName"), field
    cm = _one(docs, "ConfigMap", "spire-agent")
    conf = "".join(cm["data"].values())  # chart 0.30.1 writes agent.conf as JSON
    assert '"node_name_env": "KUBELET_ADDR"' in conf, conf[-600:]


def test_incident_crew227_cp4_proof_pod_retries_inside_the_same_pod_uid():
    """crew#227 CP4, cluster-state receipt 2026-08-27T08:45:03Z: seven spiffe-proof pods of Job 29796990
    Failed with `PermissionDenied desc = no identity issued`; the agent logged `No identity issued
    registered=false` at 08:40:42Z, the seventh backoff attempt. The controller-manager renders one
    entry per pod with selector k8s:pod-uid, the agent syncs every 5 s, and `spire-agent api fetch`
    calls FetchX509SVID once. Rule (rung 4): a proof pod that selects by pod-uid retries inside the
    same pod (restartPolicy OnFailure), never as a new pod (Never), because a new pod is a new uid
    and a new race."""
    for name in ("proof-cronjob.yaml", "proof.yaml"):
        docs = _docs(SPIRE / name)
        job = next(d for d in docs if d["kind"] in ("Job", "CronJob"))
        spec = (
            job["spec"]["jobTemplate"]["spec"]
            if job["kind"] == "CronJob"
            else job["spec"]
        )
        pod = spec["template"]["spec"]
        assert pod.get("restartPolicy") == "OnFailure", (
            f"{name}: {pod.get('restartPolicy')}"
        )
