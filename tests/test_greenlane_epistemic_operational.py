"""The operational verdict on its real path: sigstore bundles, the policy's quorum, no key.

Founder ruling (#8759, 2026-11-28): the HMAC custody model is deleted. A receipt verifies
only as a sigstore bundle signed by a short-lived identity the control plane issued, and the
verifier holds no secret: no key is read, and there is no verifier key to lose.

BLK-02 (2026-11-29): the proof bar is the signer policy's own state machine -- the count of
distinct issuer groups among the VERIFIED pairs -- not a hardcoded three. The producer posts
one EPISTEMIC-EFFECT-PART-V1 bundle per run, so bundles collect across receipt comments for
the exact issue, lane, head, tip and target.

The sigstore tools (`gh attestation verify`, `cosign verify-blob-attestation`) are the trust
boundary with the Fulcio root and the transparency log, so the tests replace that one call
with a local double doing the same three checks offline: the certificate identity, the OIDC
issuer and the DSSE signature over the signed bytes. Everything else -- the policy loader,
the issuer-distinctness rule, the bindings and the refusals -- is the production code.

The fixtures here are synthetic: a self-signed certificate and an ed25519 signature prove
the gate logic, not a physical effect. A production effect still needs a real bundle signed
by an allowlisted issuer.
"""

from __future__ import annotations

import base64
import hashlib
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from cryptography.x509.oid import NameOID, ObjectIdentifier

from greenlane import github as G

HEAD = "b" * 40
REV = "a" * 40
URL = "https://production.example.test/health"
NEEDLE = "service-ready"
BODY = "service-ready\n"
ISSUE = "chidionyema/idp#8415"
LANE = "lane/proof"

# Fulcio's OIDC issuer extension. The issuer is IN the certificate, not in a secret.
OIDC_ISSUER_OID = ObjectIdentifier("1.3.6.1.4.1.57264.1.8")

# Three fixture issuers, each its own trust domain.
FIXTURE_ISSUERS = (
    ("https://signer-a.example.test/effect", "https://oidc-a.example.test"),
    ("https://signer-b.example.test/effect", "https://oidc-b.example.test"),
    ("https://signer-c.example.test/effect", "https://oidc-c.example.test"),
)


def _pae(payload: bytes) -> bytes:
    """The DSSE pre-authentication encoding: "DSSEv1" SP LEN(type) SP type SP LEN SP payload."""
    payload_type = b""
    return (
        b"DSSEv1 "
        + str(len(payload_type)).encode()
        + b" "
        + payload_type
        + b" "
        + str(len(payload)).encode()
        + b" "
        + payload
    )


def _certificate(identity: str, issuer: str) -> tuple[bytes, ed25519.Ed25519PrivateKey]:
    key = ed25519.Ed25519PrivateKey.generate()
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, identity)])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(minutes=30))
        .add_extension(
            x509.SubjectAlternativeName([x509.UniformResourceIdentifier(identity)]),
            critical=False,
        )
        .add_extension(
            x509.UnrecognizedExtension(OIDC_ISSUER_OID, issuer.encode("utf-8")),
            critical=False,
        )
        .sign(key, None)
    )
    return cert.public_bytes(serialization.Encoding.PEM), key


def _statement(
    *,
    issue: str = ISSUE,
    lane: str = LANE,
    head: str = HEAD,
    tip: str = REV,
    target: str = URL,
    status: int = 200,
    body: str = BODY,
    body_sha: str | None = None,
) -> dict:
    return {
        "_type": "https://in-toto.io/Statement/v1",
        "subject": [
            {
                "name": target,
                "digest": {"sha256": hashlib.sha256(body.encode()).hexdigest()},
            }
        ],
        "predicateType": G.EFFECT_PREDICATE_TYPE,
        "predicate": {
            "issue": issue,
            "lane": lane,
            "head": head,
            "tip": tip,
            "target": target,
            "status": status,
            "body_sha256": body_sha or hashlib.sha256(body.encode()).hexdigest(),
        },
    }


def _bundle(
    identity: str,
    issuer: str,
    *,
    resign: bool = True,
    **statement_kwargs,
) -> dict:
    """A sigstore bundle: a DSSE envelope around an in-toto statement, with a certificate."""
    statement = _statement(**statement_kwargs)
    payload = json.dumps(statement, sort_keys=True, separators=(",", ":")).encode()
    pem, key = _certificate(identity, issuer)
    signature = key.sign(_pae(payload)) if resign else b""
    return {
        "mediaType": "application/vnd.dev.sigstore.bundle.v0.3+json",
        "verificationMaterial": {"certificate": {"rawBytes": pem.decode()}},
        "dsseEnvelope": {
            "payload": base64.b64encode(payload).decode(),
            "signatures": [{"sig": base64.b64encode(signature).decode(), "keyid": ""}],
        },
    }


def _forged(bundle: dict) -> dict:
    """The same statement, re-serialized: the content holds, the signed bytes do not."""
    forged = json.loads(json.dumps(bundle))
    payload = base64.b64decode(forged["dsseEnvelope"]["payload"])
    statement = json.loads(payload)
    # Same keys, same values, different bytes: the signature no longer covers them.
    reordered = json.dumps(statement, sort_keys=False, separators=(", ", ": ")).encode()
    forged["dsseEnvelope"]["payload"] = base64.b64encode(reordered).decode()
    return forged


def _verify_double(
    bundle: dict, identity: str, issuer: str, artifact: bytes
) -> tuple[bool, str]:
    """What `gh attestation verify --cert-identity ID --cert-oidc-issuer ISSUER` checks.

    The double stands in for the tool, not for the gate: it answers only "does this bundle
    carry a certificate for this identity and issuer, does it attest this artifact, and is
    the DSSE signature over the signed bytes valid".
    """
    try:
        material = bundle["verificationMaterial"]["certificate"]["rawBytes"]
        cert = x509.load_pem_x509_certificate(material.encode())
    except (KeyError, TypeError, ValueError):
        return False, "no certificate"
    try:
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    except x509.ExtensionNotFound:
        return False, "no identity"
    if identity not in [uri.value for uri in san]:
        return False, "certificate identity does not match"
    try:
        extension = cert.extensions.get_extension_for_oid(OIDC_ISSUER_OID).value
    except x509.ExtensionNotFound:
        return False, "no issuer"
    if extension.value.decode("utf-8") != issuer:
        return False, "certificate issuer does not match"
    envelope = bundle.get("dsseEnvelope")
    if not isinstance(envelope, dict):
        return False, "no DSSE envelope"
    payload = base64.b64decode(envelope.get("payload", ""))
    statement = json.loads(payload)
    digests = {
        (subject.get("digest") or {}).get("sha256")
        for subject in statement.get("subject") or []
    }
    if hashlib.sha256(artifact).hexdigest() not in digests:
        return False, "bundle does not attest this artifact"
    try:
        signature = base64.b64decode(envelope["signatures"][0]["sig"])
        cert.public_key().verify(signature, _pae(payload))
    except (KeyError, IndexError, TypeError, ValueError):
        return False, "signature does not verify"
    except Exception as exc:  # cryptography raises InvalidSignature
        return False, f"signature does not verify: {exc}"
    return True, "verified"


def _policy(pairs) -> dict:
    return {
        "version": 1,
        "signers": [
            {
                "name": f"signer-{index}",
                "certificate_identity": identity,
                "oidc_issuer": issuer,
                "state": "verified",
            }
            for index, (identity, issuer) in enumerate(pairs)
        ],
    }


def _rec(**over) -> dict:
    rec = {
        "head": HEAD,
        "tip": REV,
        "claim": ISSUE,
        "lane": LANE,
        "observed_body": BODY,
    }
    rec.update(over)
    return rec


def _use_fixture_issuers(monkeypatch, pairs=FIXTURE_ISSUERS):
    monkeypatch.setattr(G, "_verify_sigstore_bundle", _verify_double)
    monkeypatch.setattr(G, "load_effect_signer_policy", lambda *a, **k: _policy(pairs))


# -- the policy loader: a committed allowlist, never a key ----------------------------------


def test_the_committed_allowlist_is_the_only_source_of_signers():
    policy = G.load_effect_signer_policy()
    allowed = G.effect_allowed_signers(policy)
    assert allowed == [
        (
            "https://github.com/chidionyema/idp/.github/workflows/"
            "effect-receipt.yml@refs/heads/main",
            "https://token.actions.githubusercontent.com",
        )
    ], "only a verified signer is enforced"


def test_declared_signers_are_ignored_by_the_verifier():
    policy = G.load_effect_signer_policy()
    states = {
        entry.get("name"): entry.get("state")
        for entry in policy.get("signers", [])
        if isinstance(entry, dict)
    }
    assert states.get("k3s-spiffe-effect-receipt") == "declared"
    assert states.get("cloudflare-edge-effect-receipt") == "declared"
    allowed = G.effect_allowed_signers(policy)
    assert len(allowed) == 1, "a declared issuer is not an issuer"


def test_greenlane_may_never_certify_its_own_deployment():
    allowed = G.effect_allowed_signers(G.load_effect_signer_policy())
    assert not any("greenlane.yml" in identity for identity, _ in allowed)


def test_an_unreadable_allowlist_is_blind_never_empty():
    try:
        G.load_effect_signer_policy(Path("/nonexistent/effect-signers.v1.json"))
    except ValueError as exc:
        assert "unreadable" in str(exc)
    else:
        raise AssertionError("a missing allowlist must not read as an empty allowlist")


# -- the issuer-distinctness rule ------------------------------------------------------------


def test_three_issuers_are_three_proofs():
    assert G.effect_signers_are_distinct(list(FIXTURE_ISSUERS))


def test_three_bundles_from_one_issuer_are_one_issuer():
    pairs = [
        ("https://signer-a.example.test/effect", "https://oidc-one.example.test"),
        ("https://signer-b.example.test/effect", "https://oidc-one.example.test"),
        ("https://signer-c.example.test/effect", "https://oidc-one.example.test"),
    ]
    assert not G.effect_signers_are_distinct(pairs)


def test_three_github_actions_workflows_are_one_issuer():
    pairs = [
        (
            "https://github.com/chidionyema/idp/.github/workflows/a.yml@refs/heads/main",
            G.GITHUB_ACTIONS_OIDC_ISSUER,
        ),
        (
            "https://github.com/chidionyema/idp/.github/workflows/b.yml@refs/heads/main",
            G.GITHUB_ACTIONS_OIDC_ISSUER,
        ),
        (
            "https://github.com/chidionyema/idp/.github/workflows/c.yml@refs/heads/main",
            G.GITHUB_ACTIONS_OIDC_ISSUER,
        ),
    ]
    assert not G.effect_signers_are_distinct(pairs), (
        "one OIDC issuer mints every workflow identity: that is one issuer, not three"
    )


def test_two_bundles_are_never_three_proofs():
    assert not G.effect_signers_are_distinct(list(FIXTURE_ISSUERS[:2]))


# -- the quorum is the policy's own state machine (BLK-02) -------------------------------------


def test_the_quorum_counts_distinct_verified_issuer_groups():
    policy = G.load_effect_signer_policy()
    assert G.effect_quorum(policy) == 1, (
        "the committed policy verifies one issuer today; a declared issuer is an intention"
    )
    assert G.effect_quorum(_policy(list(FIXTURE_ISSUERS[:2]))) == 2
    one_group = _policy(
        [
            ("https://signer-a.example.test/effect", "https://oidc-one.example.test"),
            ("https://signer-b.example.test/effect", "https://oidc-one.example.test"),
        ]
    )
    assert G.effect_quorum(one_group) == 1, (
        "two identities behind one issuer are one issuer"
    )


def test_one_bundle_from_the_one_verified_issuer_passes(monkeypatch):
    _use_fixture_issuers(monkeypatch, [FIXTURE_ISSUERS[0]])
    rec = _rec(epistemic_receipts=[_bundle(*FIXTURE_ISSUERS[0])])
    assert G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE) == ""
    assert len(rec["epistemic_verified_signers"]) == 1


def test_two_issuers_pass_when_the_policy_enforces_two(monkeypatch):
    _use_fixture_issuers(monkeypatch, list(FIXTURE_ISSUERS[:2]))
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS[:2]]
    rec = _rec(epistemic_receipts=bundles)
    assert G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE) == ""


def test_one_issuer_is_not_two_when_the_policy_enforces_two(monkeypatch):
    _use_fixture_issuers(monkeypatch, list(FIXTURE_ISSUERS[:2]))
    bundles = [_bundle(*FIXTURE_ISSUERS[0]), _bundle(*FIXTURE_ISSUERS[0])]
    rec = _rec(epistemic_receipts=bundles)
    reason = G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE)
    assert "ERR_EFFECT_SIGNERS_NOT_DISTINCT" in reason


# -- the verifier holds no secret -------------------------------------------------------------


def test_the_verifier_reads_no_key():
    source = Path(G.__file__).read_text()
    for name in (
        "EPISTEMIC_AUTHORITY_KEYS_JSON",
        "EPISTEMIC_QUAD_KEY_HEX",
        "EPISTEMIC_QUAD_CUSTODY_JSON",
        "EPISTEMIC_MIN_FENCE",
    ):
        assert name not in source, f"the HMAC custody model is deleted: {name}"


def test_the_tools_are_asked_for_the_allowlisted_identity_and_issuer():
    argv = G.effect_verify_argv("bundle.json", "artifact", "IDENT", "ISSUER")
    assert argv[:3] == ["gh", "attestation", "verify"]
    assert "--cert-identity" in argv and "IDENT" in argv
    assert "--cert-oidc-issuer" in argv and "ISSUER" in argv
    cosign = G.effect_verify_cosign_argv("bundle.json", "artifact", "IDENT", "ISSUER")
    assert cosign[:2] == ["cosign", "verify-blob-attestation"]
    assert "--certificate-identity" in cosign and "IDENT" in cosign
    assert "--certificate-oidc-issuer" in cosign and "ISSUER" in cosign


def test_an_absent_sigstore_tool_is_blind_never_a_pass(monkeypatch):
    def refuse(*_argv, **_kwargs):
        raise FileNotFoundError("gh")

    monkeypatch.setattr(G.subprocess, "run", refuse)
    ok, why = G._verify_sigstore_bundle({}, "IDENT", "ISSUER", b"artifact")
    assert ok is False
    assert "did not verify" in why


# -- the known-good path: three fixture bundles from three fixture issuers --------------------


def test_three_verified_bundles_from_three_issuers_pass(monkeypatch):
    _use_fixture_issuers(monkeypatch)
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    rec = _rec(epistemic_receipts=bundles)
    assert G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE) == ""
    assert len(rec["epistemic_verified_signers"]) == 3
    assert rec["epistemic_bundles_sha256"]


# -- the falsifiers: known-bad evidence must be refused --------------------------------------


def test_three_identities_behind_one_issuer_set_a_quorum_of_one(monkeypatch):
    pairs = [
        ("https://signer-a.example.test/effect", "https://oidc-one.example.test"),
        ("https://signer-b.example.test/effect", "https://oidc-one.example.test"),
        ("https://signer-c.example.test/effect", "https://oidc-one.example.test"),
    ]
    _use_fixture_issuers(monkeypatch, pairs)
    bundles = [_bundle(identity, issuer) for identity, issuer in pairs]
    rec = _rec(epistemic_receipts=bundles)
    assert G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE) == "", (
        "three identities behind ONE OIDC issuer set a quorum of one, and three bundles "
        "from that one issuer satisfy it: independence comes from the policy flipping "
        "declared issuers to verified, never from counting signatures"
    )


def test_a_tip_mismatch_is_refused(monkeypatch):
    _use_fixture_issuers(monkeypatch)
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    bundles[1] = _bundle(FIXTURE_ISSUERS[1][0], FIXTURE_ISSUERS[1][1], tip="c" * 40)
    rec = _rec(epistemic_receipts=bundles)
    reason = G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE)
    assert "BLIND" in reason
    assert "binds another lane, tip or target" in reason


def test_a_forged_bundle_is_refused(monkeypatch):
    _use_fixture_issuers(monkeypatch)
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    bundles[2] = _forged(bundles[2])
    rec = _rec(epistemic_receipts=bundles)
    reason = G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE)
    assert "BLIND" in reason
    assert "not signed by an allowlisted issuer" in reason


def test_a_bundle_signed_by_an_unknown_issuer_is_refused(monkeypatch):
    _use_fixture_issuers(monkeypatch)
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    bundles[0] = _bundle("https://rogue.example.test/effect", "https://rogue.test")
    rec = _rec(epistemic_receipts=bundles)
    reason = G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE)
    assert "not signed by an allowlisted issuer" in reason


def test_a_bundle_that_attests_nothing_we_hold_is_refused(monkeypatch):
    _use_fixture_issuers(monkeypatch)
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    rec = _rec(epistemic_receipts=bundles, observed_body="a different body\n")
    reason = G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE)
    assert "BLIND" in reason
    assert "artifact this verifier does not hold" in reason


def test_a_bundle_that_misstates_the_body_it_signed_is_refused(monkeypatch):
    _use_fixture_issuers(monkeypatch)
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    bundles[0] = _bundle(
        FIXTURE_ISSUERS[0][0],
        FIXTURE_ISSUERS[0][1],
        body_sha=hashlib.sha256(b"a body nobody observed").hexdigest(),
    )
    rec = _rec(epistemic_receipts=bundles)
    reason = G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE)
    assert "BLIND" in reason
    assert "misstates the body it signed" in reason


def test_two_bundles_are_refused(monkeypatch):
    _use_fixture_issuers(monkeypatch)
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS[:2]]
    rec = _rec(epistemic_receipts=bundles)
    reason = G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE)
    assert "ERR_INSUFFICIENT_RUNTIME_PROOFS" in reason


def test_the_source_plane_can_never_claim_operational_even_when_get_200(monkeypatch):
    backend = G.GitHubBackend.__new__(G.GitHubBackend)
    backend._claim_of = lambda _: ("chidionyema/idp", "8415")
    backend._contract = lambda *_: {
        "accept": (
            "GET https://raw.githubusercontent.com/chidionyema/idp/main/greenlane/"
            'github.py expect 200 contains "verify_operational" within 180m'
        ),
        "optimus": "claims.ship_contract_enforced baseline=UNKNOWN target=1",
    }
    backend._optimus_readings = lambda _: {"claims.ship_contract_enforced": 1.0}
    monkeypatch.setattr(G, "_http_get", lambda *_: (200, "verify_operational"))
    verdict, reason = backend.verify_operational("lane/source-only", {"tip": REV})
    assert verdict == "pending"
    assert "ERR_PROXY_GREEN_SUBSTITUTION" in reason


# -- the join: the receipt comes from the claim issue, and only for this lane ------------------


def _envelope(receipts, *, issue=ISSUE, lane=LANE, head=HEAD, tip=REV, target=URL):
    return {
        "issue": issue,
        "lane": lane,
        "head": head,
        "tip": tip,
        "target": target,
        "receipts": receipts,
    }


def _comment(envelope):
    return {"body": "EPISTEMIC-EFFECT-V1\n" + json.dumps(envelope)}


def _join(monkeypatch, envelope):
    body = "EPISTEMIC-EFFECT-V1\n" + json.dumps(envelope)

    def run(*argv, **_kwargs):
        endpoint = argv[2]
        if endpoint.endswith("/issues/8415"):
            return json.dumps({"comments": 1})
        if "/issues/8415/comments?per_page=100&page=1" in endpoint:
            return json.dumps([{"body": body}])
        raise AssertionError(f"unexpected read: {endpoint}")

    monkeypatch.setattr(G, "_run", run)
    backend = G.GitHubBackend.__new__(G.GitHubBackend)
    return backend._epistemic_receipts_from_claim(
        "chidionyema/idp", "8415", LANE, _rec(), URL
    )


def test_a_receipt_that_only_quotes_a_github_url_is_refused(monkeypatch):
    envelope = _envelope(
        [
            "https://github.com/chidionyema/idp/actions/runs/42",
            "https://github.com/chidionyema/idp/actions/runs/43",
            "https://github.com/chidionyema/idp/actions/runs/44",
        ]
    )
    receipts, error = _join(monkeypatch, envelope)
    assert receipts == []
    assert "ERR_PROXY_GREEN_SUBSTITUTION" in error


def test_a_receipt_that_only_quotes_a_github_url_in_a_dict_is_refused(monkeypatch):
    envelope = _envelope(
        [
            {"url": "https://github.com/chidionyema/idp/actions/runs/42"},
            {"url": "https://api.github.com/repos/chidionyema/idp/commits/main"},
            {"url": "https://raw.githubusercontent.com/chidionyema/idp/main/README.md"},
        ]
    )
    receipts, error = _join(monkeypatch, envelope)
    assert receipts == []
    assert "ERR_PROXY_GREEN_SUBSTITUTION" in error


def test_a_receipt_for_another_lane_never_replays(monkeypatch):
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    envelope = _envelope(bundles, lane="lane/other")
    receipts, error = _join(monkeypatch, envelope)
    assert receipts == []
    assert "ERR_NO_SIGNED_EFFECT_RECEIPT_FOR_EXACT_LANE" in error


def test_a_receipt_for_another_target_never_replays(monkeypatch):
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    envelope = _envelope(bundles, target="https://different.example.test/health")
    receipts, error = _join(monkeypatch, envelope)
    assert receipts == []
    assert "ERR_NO_SIGNED_EFFECT_RECEIPT_FOR_EXACT_LANE" in error


def test_two_receipts_collect_and_the_proof_stage_refuses(monkeypatch):
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS[:2]]
    receipts, error = _join(monkeypatch, _envelope(bundles))
    assert error == ""
    assert receipts == bundles, (
        "two receipts collect; their count is the proof stage's to judge"
    )
    _use_fixture_issuers(monkeypatch)
    rec = _rec(epistemic_receipts=receipts)
    reason = G.GitHubBackend._epistemic_operational_proof(rec, URL, 200, NEEDLE)
    assert "ERR_INSUFFICIENT_RUNTIME_PROOFS" in reason


# -- the producer posts ONE bundle per run: bundles collect across PART comments ---------------


def _part(envelope):
    return "EPISTEMIC-EFFECT-PART-V1\n" + json.dumps(envelope)


def _join_comments(monkeypatch, bodies):
    def run(*argv, **_kwargs):
        endpoint = argv[2]
        if endpoint.endswith("/issues/8415"):
            return json.dumps({"comments": len(bodies)})
        if "/issues/8415/comments?per_page=100&page=1" in endpoint:
            return json.dumps([{"body": body} for body in bodies])
        raise AssertionError(f"unexpected read: {endpoint}")

    monkeypatch.setattr(G, "_run", run)
    backend = G.GitHubBackend.__new__(G.GitHubBackend)
    return backend._epistemic_receipts_from_claim(
        "chidionyema/idp", "8415", LANE, _rec(), URL
    )


def test_part_comments_collect_across_the_issue(monkeypatch):
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS[:2]]
    bodies = [_part(_envelope([bundles[0]])), _part(_envelope([bundles[1]]))]
    receipts, error = _join_comments(monkeypatch, bodies)
    assert error == ""
    want = {G.effect_canonical_bytes(bundle) for bundle in bundles}
    got = {G.effect_canonical_bytes(bundle) for bundle in receipts}
    assert got == want, "one bundle per PART comment, collected across the issue"


def test_a_malformed_part_comment_for_this_lane_is_blind_never_dropped(monkeypatch):
    bodies = [
        _part(_envelope([_bundle(*FIXTURE_ISSUERS[0])])),
        "EPISTEMIC-EFFECT-PART-V1\n{not json",
    ]
    receipts, error = _join_comments(monkeypatch, bodies)
    assert receipts == []
    assert "ERR_MALFORMED_EFFECT_RECEIPT" in error


# -- the verdict: the real path, from the landed lane to the posted verdict -------------------


def _backend(monkeypatch, envelope):
    body = "EPISTEMIC-EFFECT-V1\n" + json.dumps(envelope)

    def run(*argv, **_kwargs):
        endpoint = argv[2]
        if endpoint.endswith("/issues/8415"):
            return json.dumps({"comments": 1})
        if "/issues/8415/comments?per_page=100&page=1" in endpoint:
            return json.dumps([{"body": body}])
        raise AssertionError(f"unexpected read: {endpoint}")

    monkeypatch.setattr(G, "_run", run)
    backend = G.GitHubBackend.__new__(G.GitHubBackend)
    backend._claim_of = lambda _: ("chidionyema/idp", "8415")
    backend._contract = lambda *_: {
        "accept": (
            "GET https://production.example.test/health expect 200 "
            'contains "service-ready" within 180m'
        ),
        "optimus": "claims.ship_contract_enforced baseline=UNKNOWN target=1",
    }
    backend._optimus_readings = lambda _: {"claims.ship_contract_enforced": 1.0}
    monkeypatch.setattr(G, "_http_get", lambda *_: (200, BODY))
    return backend


def test_the_verdict_passes_on_three_verified_bundles_from_three_issuers(monkeypatch):
    _use_fixture_issuers(monkeypatch)
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    backend = _backend(monkeypatch, _envelope(bundles))
    rec = {"head": HEAD, "tip": REV}
    verdict, why = backend.verify_operational(LANE, rec)
    assert verdict == "pass", why
    assert "sigstore bundles=3" in why
    assert len(rec["epistemic_verified_signers"]) == 3
    assert "epistemic_receipts" not in rec


def test_the_verdict_stays_pending_on_a_forged_bundle(monkeypatch):
    _use_fixture_issuers(monkeypatch)
    bundles = [_bundle(identity, issuer) for identity, issuer in FIXTURE_ISSUERS]
    bundles[0] = _forged(bundles[0])
    backend = _backend(monkeypatch, _envelope(bundles))
    verdict, why = backend.verify_operational(LANE, {"head": HEAD, "tip": REV})
    assert verdict == "pending", why
    assert "BLIND" in why


def test_a_single_part_comment_settles_a_lane(monkeypatch):
    """The producer's real shape: one PART comment, one bundle, the policy's quorum of one."""
    _use_fixture_issuers(monkeypatch, [FIXTURE_ISSUERS[0]])
    body = _part(_envelope([_bundle(*FIXTURE_ISSUERS[0])]))

    def run(*argv, **_kwargs):
        endpoint = argv[2]
        if endpoint.endswith("/issues/8415"):
            return json.dumps({"comments": 1})
        if "/issues/8415/comments?per_page=100&page=1" in endpoint:
            return json.dumps([{"body": body}])
        raise AssertionError(f"unexpected read: {endpoint}")

    monkeypatch.setattr(G, "_run", run)
    backend = G.GitHubBackend.__new__(G.GitHubBackend)
    backend._claim_of = lambda _: ("chidionyema/idp", "8415")
    backend._contract = lambda *_: {
        "accept": (
            "GET https://production.example.test/health expect 200 "
            'contains "service-ready" within 180m'
        ),
        "optimus": "claims.ship_contract_enforced baseline=UNKNOWN target=1",
    }
    backend._optimus_readings = lambda _: {"claims.ship_contract_enforced": 1.0}
    monkeypatch.setattr(G, "_http_get", lambda *_: (200, BODY))
    verdict, why = backend.verify_operational(LANE, {"head": HEAD, "tip": REV})
    assert verdict == "pass", why
    assert "sigstore bundles=1" in why


# -- the route: Greenlane requests the receipt it waits for (idp#8759) -----------------------


def test_gh_is_asked_for_the_effect_predicate_and_the_signer_repository():
    """Without these gh refuses (no --repo) or checks SLSA provenance (default type)."""
    identity = (
        "https://github.com/chidionyema/idp/.github/workflows/"
        "effect-receipt.yml@refs/heads/main"
    )
    argv = G.effect_verify_argv(
        "b.json", "a", identity, "https://token.actions.githubusercontent.com"
    )
    assert argv[argv.index("--predicate-type") + 1] == G.EFFECT_PREDICATE_TYPE
    assert argv[argv.index("--repo") + 1] == "chidionyema/idp"
    cosign = G.effect_verify_cosign_argv("b.json", "a", identity, "ISSUER")
    assert "--new-bundle-format" in cosign
    assert cosign[cosign.index("--type") + 1] == G.EFFECT_PREDICATE_TYPE


def test_a_non_github_identity_names_no_repository():
    argv = G.effect_verify_argv(
        "b.json", "a", "spiffe://idp.local/x", "spiffe://idp.local"
    )
    assert "--repo" not in argv


def _unreceipted(monkeypatch, accept, dispatches, refuse=False):
    def run(*argv, **_kwargs):
        if argv[:4] == ("gh", "api", "-X", "POST"):
            dispatches.append(argv)
            if refuse:
                raise RuntimeError("gh api -X: rc=1 HTTP 403")
            return ""
        endpoint = argv[2]
        if endpoint.endswith("/issues/8415"):
            return json.dumps({"comments": 1})
        if "/issues/8415/comments?per_page=100&page=1" in endpoint:
            return json.dumps([{"body": "not a receipt"}])
        raise AssertionError(f"unexpected call: {argv}")

    monkeypatch.setattr(G, "_run", run)
    backend = G.GitHubBackend.__new__(G.GitHubBackend)
    backend.repo = "chidionyema/idp"
    backend.now = lambda: 1000.0
    backend._claim_of = lambda _: ("chidionyema/idp", "8415")
    backend._contract = lambda *_: {
        "accept": accept,
        "optimus": "claims.ship_contract_enforced baseline=UNKNOWN target=1",
    }
    backend._optimus_readings = lambda _: {"claims.ship_contract_enforced": 1.0}
    monkeypatch.setattr(G, "_http_get", lambda *_: (200, BODY))
    return backend


ACCEPT = f'GET {URL} expect 200 contains "{NEEDLE}" within 180m'


def test_a_missing_receipt_is_requested_from_the_independent_issuer(monkeypatch):
    dispatches: list = []
    backend = _unreceipted(monkeypatch, ACCEPT, dispatches)
    rec = {"head": HEAD, "tip": REV}
    verdict, why = backend.verify_operational(LANE, rec)
    assert verdict == "pending", why
    assert "ERR_NO_SIGNED_EFFECT_RECEIPT_FOR_EXACT_LANE" in why
    assert "receipt requested from effect-receipt.yml" in why
    (argv,) = dispatches
    assert (
        argv[4]
        == "repos/chidionyema/idp/actions/workflows/effect-receipt.yml/dispatches"
    )
    sent = set(argv[5:])
    for field in (
        "ref=main",
        f"inputs[issue]={ISSUE}",
        f"inputs[lane]={LANE}",
        f"inputs[head]={HEAD}",
        f"inputs[tip]={REV}",
        f"inputs[target]={URL}",
    ):
        assert field in sent, field
    # The Greenlane requests; it never signs and never posts a receipt itself.
    assert not any("EPISTEMIC-EFFECT" in str(a) for a in argv)


def test_the_request_is_not_repeated_inside_its_window(monkeypatch):
    dispatches: list = []
    backend = _unreceipted(monkeypatch, ACCEPT, dispatches)
    rec = {"head": HEAD, "tip": REV}
    backend.verify_operational(LANE, rec)
    verdict, why = backend.verify_operational(LANE, rec)
    assert verdict == "pending" and "requested 0m ago" in why
    assert len(dispatches) == 1
    backend.now = lambda: 1000.0 + G.GitHubBackend.EFFECT_RECEIPT_RETRY_MIN
    backend.verify_operational(LANE, rec)
    assert len(dispatches) == 2


def test_a_contract_with_no_body_invariant_requests_nothing(monkeypatch):
    dispatches: list = []
    backend = _unreceipted(monkeypatch, f"GET {URL} expect 200 within 180m", dispatches)
    verdict, why = backend.verify_operational(LANE, {"head": HEAD, "tip": REV})
    assert verdict == "pending"
    assert "ERR_INVALID_OPERATIONAL_CONTRACT" in why
    assert dispatches == []


def test_a_refused_request_is_evidence_never_a_verdict(monkeypatch):
    dispatches: list = []
    backend = _unreceipted(monkeypatch, ACCEPT, dispatches, refuse=True)
    rec = {"head": HEAD, "tip": REV}
    verdict, why = backend.verify_operational(LANE, rec)
    assert verdict == "pending"
    assert "receipt request refused" in why and "403" in why
    assert "effect_receipt_requested" not in rec
