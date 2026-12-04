"""Falsifiers for greenlane/lightspeed.py (idp#8986). Each pairs a known-bad input the plane must
refuse (naming its code) with a known-good input it must accept. These F01-F08 are this port's
own; they are not Kimi's falsifiers, which were never run here."""

from __future__ import annotations

import hashlib
import hmac
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from greenlane.lightspeed import (  # noqa: E402
    PINNED_TOOLCHAIN_SHA256,
    LightspeedControlPlane,
    PolicyRefusal,
    SystemBlind,
    sign_hmac,
    verify_supervisor_nonblocking,
)

MAIN = "main0001"
VKEY = b"test-verifier-key"
FOUNDER_KEY = b"test-founder-key-held-by-the-test-only"


def founder_seal(candidate_id: str, tree_sha: str, nonce: str) -> dict:
    """What the founder's device would produce. The plane never holds FOUNDER_KEY."""
    sig = sign_hmac(
        FOUNDER_KEY,
        {"candidate_id": candidate_id, "tree_sha": tree_sha, "nonce": nonce},
    )
    return {"nonce": nonce, "seal_sig": sig}


def seal_check(candidate_id: str, tree_sha: str, nonce: str, sig: str) -> bool:
    want = sign_hmac(
        FOUNDER_KEY,
        {"candidate_id": candidate_id, "tree_sha": tree_sha, "nonce": nonce},
    )
    return hmac.compare_digest(want, sig)


class Base(unittest.TestCase):
    def setUp(self):
        self.cp = LightspeedControlPlane(
            ":memory:", initial_main_sha=MAIN, verifier_key=VKEY, seal_check=seal_check
        )
        self.cp.register_intent(
            intent_id="i1", acceptance_criteria=["c"], owner_role="writer"
        )
        self.n = 0

    def tearDown(self):
        self.cp.close()

    def admit(self, files=None, base=MAIN, producer="writer", **kw):
        self.n += 1
        return self.cp.admit_candidate(
            idempotency_key=f"k{self.n}",
            intent_id="i1",
            producer_id=producer,
            actor_class="agent",
            base_main_sha=base,
            files=files or {f"docs/f{self.n}.md": "x"},
            precommit_tests_passed=True,
            shipping_contract="SHIP",
            **kw,
        )

    def verify(self, ids, verifier="verifier", oracle=lambda files: True):
        return self.cp.verify_candidates_parallel(
            ids,
            verifier_id=verifier,
            toolchain_image_sha256=PINNED_TOOLCHAIN_SHA256,
            network_isolated=True,
            credentials_mounted=False,
            test_oracle=oracle,
        )

    def code(self, fn, **kw):
        with self.assertRaises(PolicyRefusal) as ctx:
            fn(**kw)
        return ctx.exception.code

    def row(self, cid):
        return self.cp.conn.execute(
            "SELECT * FROM candidates WHERE candidate_id = ?", (cid,)
        ).fetchone()


class F01StaleBase(Base):
    def test_stale_base_refused_by_default_fresh_base_promoted(self):
        stale = self.admit(base="older-main")["candidate_id"]
        self.verify([stale])
        self.assertEqual(
            self.code(
                self.cp.promote_candidate, candidate_id=stale, promoter_id="promoter"
            ),
            "FC_STALE_BASE_PROMOTION_BLOCKED",
        )
        fresh = self.admit()["candidate_id"]
        self.verify([fresh])
        out = self.cp.promote_candidate(candidate_id=fresh, promoter_id="promoter")
        self.assertEqual(out["state"], "PROMOTED")
        self.assertEqual(self.cp.get_state()["main_sha"], out["new_main_sha"])

    def test_no_bypass_parameter(self):
        cid = self.admit(base="older-main")["candidate_id"]
        self.verify([cid])
        with self.assertRaises(TypeError):
            self.cp.promote_candidate(
                candidate_id=cid,
                promoter_id="promoter",
                allow_fast_rebase_disjoint=True,
            )


class F02FounderSeal(Base):
    def guarded(self):
        cid = self.admit(files={".github/workflows/x.yml": "on: push"})["candidate_id"]
        self.verify([cid])
        return cid, self.row(cid)["tree_sha"]

    def test_guarded_needs_valid_single_use_seal(self):
        cid, tree = self.guarded()
        self.assertEqual(
            self.code(self.cp.promote_candidate, candidate_id=cid, promoter_id="p"),
            "FC_GUARDED_PATH_REQUIRES_FOUNDER_SEAL",
        )
        forged = {"nonce": "n1", "seal_sig": "0" * 64}
        self.assertEqual(
            self.code(
                self.cp.promote_candidate,
                candidate_id=cid,
                promoter_id="p",
                founder_seal=forged,
            ),
            "FC_INVALID_FOUNDER_SEAL_SIG",
        )
        wrong_tree = founder_seal(cid, "other-tree", "n2")
        self.assertEqual(
            self.code(
                self.cp.promote_candidate,
                candidate_id=cid,
                promoter_id="p",
                founder_seal=wrong_tree,
            ),
            "FC_INVALID_FOUNDER_SEAL_SIG",
        )
        ok = self.cp.promote_candidate(
            candidate_id=cid,
            promoter_id="p",
            founder_seal=founder_seal(cid, tree, "n3"),
        )
        self.assertTrue(ok["seal_revoked_immediately"])

    def test_seal_replay_refused(self):
        cid, tree = self.guarded()
        seal = founder_seal(cid, tree, "once")
        self.cp.promote_candidate(candidate_id=cid, promoter_id="p", founder_seal=seal)
        cid2 = self.admit(
            files={"policy/y.json": "{}"}, base=self.cp.get_state()["main_sha"]
        )["candidate_id"]
        self.verify([cid2])
        self.assertEqual(
            self.code(
                self.cp.promote_candidate,
                candidate_id=cid2,
                promoter_id="p",
                founder_seal=seal,
            ),
            "FC_SEAL_REPLAY_REJECTED",
        )


class F03NoSealMinting(Base):
    def test_plane_cannot_mint_a_seal_and_needs_a_key(self):
        self.assertFalse(hasattr(self.cp, "issue_single_use_founder_seal"))
        self.assertFalse(hasattr(self.cp, "_founder_seal_secret"))
        with self.assertRaises(SystemBlind):
            LightspeedControlPlane(
                ":memory:",
                initial_main_sha=MAIN,
                verifier_key=b"",
                seal_check=seal_check,
            )
        with self.assertRaises(TypeError):
            LightspeedControlPlane(":memory:", initial_main_sha=MAIN)


class F04SelfVerification(Base):
    def test_writer_cannot_verify_own_candidate_and_row_is_untouched(self):
        cid = self.admit(producer="agent-a")["candidate_id"]
        self.assertEqual(
            self.code(
                self.cp.verify_candidates_parallel,
                candidate_ids=[cid],
                verifier_id="agent-a",
                toolchain_image_sha256=PINNED_TOOLCHAIN_SHA256,
                network_isolated=True,
                credentials_mounted=False,
                test_oracle=lambda f: True,
            ),
            "FC_SELF_VERIFICATION_FORBIDDEN",
        )
        self.assertEqual(self.row(cid)["state"], "ADMITTED")
        self.assertEqual(self.verify([cid], verifier="agent-b")["verified_count"], 1)

    def test_unpinned_or_non_hermetic_verifier_refused(self):
        cid = self.admit()["candidate_id"]
        base = dict(
            candidate_ids=[cid],
            verifier_id="v",
            toolchain_image_sha256=PINNED_TOOLCHAIN_SHA256,
            network_isolated=True,
            credentials_mounted=False,
            test_oracle=lambda f: True,
        )
        for patch, code in (
            ({"toolchain_image_sha256": "sha256:bad"}, "FC_UNPINNED_TOOLCHAIN"),
            ({"network_isolated": False}, "FC_NON_HERMETIC_VERIFIER"),
            ({"credentials_mounted": True}, "FC_NON_HERMETIC_VERIFIER"),
        ):
            self.assertEqual(
                self.code(self.cp.verify_candidates_parallel, **{**base, **patch}), code
            )


class F05RoleSeparation(Base):
    def test_promoter_is_not_writer_or_the_recorded_verifier(self):
        cid = self.admit(producer="writer")["candidate_id"]
        self.verify([cid], verifier="verifier")
        for who in ("writer", "verifier"):
            self.assertEqual(
                self.code(self.cp.promote_candidate, candidate_id=cid, promoter_id=who),
                "FC_ROLE_SEPARATION_VIOLATION",
            )
        self.assertEqual(
            self.cp.promote_candidate(candidate_id=cid, promoter_id="promoter")[
                "state"
            ],
            "PROMOTED",
        )

    def test_tampered_certificate_refused(self):
        cid = self.admit()["candidate_id"]
        self.verify([cid])
        self.cp.conn.execute(
            "UPDATE candidates SET cert_sig = ? WHERE candidate_id = ?",
            (hashlib.sha256(b"x").hexdigest(), cid),
        )
        self.assertEqual(
            self.code(self.cp.promote_candidate, candidate_id=cid, promoter_id="p"),
            "FC_INVALID_EXACT_TREE_CERT",
        )

    def test_unverified_candidate_not_promotable(self):
        cid = self.admit()["candidate_id"]
        self.assertEqual(
            self.code(self.cp.promote_candidate, candidate_id=cid, promoter_id="p"),
            "FC_UNVERIFIED_PROMOTION_BLOCKED",
        )


class F06OracleFailsClosed(Base):
    def test_crashing_oracle_fails_candidates_and_bisection_isolates_the_culprit(self):
        a = self.admit(files={"docs/a.md": "ok"})["candidate_id"]

        def boom(files):
            raise RuntimeError("oracle died")

        out = self.verify([a], oracle=boom)
        self.assertEqual((out["verified_count"], out["failed_count"]), (0, 1))
        self.assertTrue(self.row(a)["failure_reason"].startswith("ORACLE_CRASH"))
        self.assertEqual(self.row(a)["state"], "FAILED_VERIFICATION")

    def test_bisection_passes_good_and_fails_only_the_bad(self):
        ids = [
            self.admit(files={"docs/shared.md": f"v{i}"})["candidate_id"]
            for i in range(4)
        ]
        bad = self.row(ids[2])["files_json"]
        out = self.verify(ids, oracle=lambda files: "v2" not in str(files))
        self.assertEqual(out["failed_ids"], [ids[2]])
        self.assertEqual(sorted(out["verified_ids"]), sorted(set(ids) - {ids[2]}))
        self.assertIn("v2", bad)

    def test_every_certified_candidate_was_tested_as_written(self):
        ids = [
            self.admit(files={"docs/same.md": f"v{i}"})["candidate_id"]
            for i in range(3)
        ]
        seen = []

        def oracle(files):
            seen.append(files["docs/same.md"])
            return True

        out = self.verify(ids, oracle=oracle)
        self.assertEqual(out["verified_count"], 3)
        self.assertEqual(sorted(seen), ["v0", "v1", "v2"])

    def test_missing_candidate_is_skipped_not_a_crash(self):
        self.assertEqual(self.verify(["cand-nope"])["verified_count"], 0)


class F07RedMainBackpressure(Base):
    def test_red_main_admits_only_recovery_and_full_queue_throttles(self):
        self.cp.set_main_red_checks(1)
        self.assertEqual(
            self.code(
                self.cp.admit_candidate,
                idempotency_key="r0",
                intent_id="i1",
                producer_id="w",
                actor_class="agent",
                base_main_sha=MAIN,
                files={"docs/a.md": "x"},
                precommit_tests_passed=True,
                shipping_contract="S",
            ),
            "FC_RED_MAIN_NON_RECOVERY_THROTTLED",
        )
        rec = self.admit(is_recovery=True, reduces_main_error=True)
        self.assertEqual(rec["state"], "ADMITTED")
        self.cp.set_main_red_checks(0)
        self.cp.queue_cap = 1
        self.assertEqual(
            self.code(
                self.cp.admit_candidate,
                idempotency_key="r1",
                intent_id="i1",
                producer_id="w",
                actor_class="agent",
                base_main_sha=MAIN,
                files={"docs/b.md": "x"},
                precommit_tests_passed=True,
                shipping_contract="S",
            ),
            "FC_LYAPUNOV_BACKPRESSURE_FULL",
        )

    def test_hygiene_refusals(self):
        for files, code in (
            ({"docs/a.md": "see ~/.estate/x"}, "FC_ZONE_A_OR_TOMBSTONE_TOKEN"),
            ({"docs/a.md": "cd /tmp/work"}, "FC_AMBIENT_TMP_ESCAPE"),
            ({"../escape.md": "x"}, "FC_PATH_TRAVERSAL"),
            ({"docs/scheduling/CLOCKS.md": "x"}, "FC_MUTABLE_STATE_IN_GIT"),
        ):
            self.n += 1
            self.assertEqual(
                self.code(
                    self.cp.admit_candidate,
                    idempotency_key=f"h{self.n}",
                    intent_id="i1",
                    producer_id="w",
                    actor_class="agent",
                    base_main_sha=MAIN,
                    files=files,
                    precommit_tests_passed=True,
                    shipping_contract="S",
                ),
                code,
            )

    def test_idempotent_admission(self):
        first = self.cp.admit_candidate(
            idempotency_key="same",
            intent_id="i1",
            producer_id="w",
            actor_class="agent",
            base_main_sha=MAIN,
            files={"docs/a.md": "x"},
            precommit_tests_passed=True,
            shipping_contract="S",
        )
        again = self.cp.admit_candidate(
            idempotency_key="same",
            intent_id="i1",
            producer_id="w",
            actor_class="agent",
            base_main_sha=MAIN,
            files={"docs/a.md": "x"},
            precommit_tests_passed=True,
            shipping_contract="S",
        )
        self.assertEqual(again["state"], "EXISTS")
        self.assertEqual(again["candidate_id"], first["candidate_id"])


class F08Supervisor(unittest.TestCase):
    def test_deadlock_refused_and_recoverable_graph_accepted(self):
        bad = {"a": [("go", "b", True)], "b": [("stuck", "b", True)], "done": []}
        with self.assertRaises(PolicyRefusal) as ctx:
            verify_supervisor_nonblocking(
                initial_state="a", marked_states={"done"}, transitions=bad
            )
        self.assertEqual(ctx.exception.code, "FC_SUPERVISOR_BLOCKING_DEADLOCK")
        good = {"a": [("go", "b", True)], "b": [("finish", "done", True)], "done": []}
        out = verify_supervisor_nonblocking(
            initial_state="a", marked_states={"done"}, transitions=good
        )
        self.assertTrue(out["nonblocking"])
        disabled = {"a": [("go", "done", False)], "done": []}
        with self.assertRaises(PolicyRefusal):
            verify_supervisor_nonblocking(
                initial_state="a", marked_states={"done"}, transitions=disabled
            )


class Settlement(Base):
    def test_three_domains_required_and_alarm_never_freezes_main(self):
        w = [
            {"witness_id": "a", "failure_domain": "d1", "observed_digest": "D"},
            {"witness_id": "b", "failure_domain": "d2", "observed_digest": "D"},
            {"witness_id": "c", "failure_domain": "d2", "observed_digest": "D"},
        ]
        kw = dict(
            rollout_id="r", commit_sha=MAIN, artifact_digest="D", service_name="s"
        )
        self.assertEqual(
            self.code(self.cp.settle_with_three_witnesses, witnesses=w, **kw),
            "FC_WITNESS_SHARED_FAILURE_DOMAIN",
        )
        w[2]["failure_domain"] = "d3"
        w[1]["observed_digest"] = "other"
        self.assertEqual(
            self.code(self.cp.settle_with_three_witnesses, witnesses=w, **kw),
            "FC_WITNESS_DIGEST_DIVERGENCE",
        )
        w[1]["observed_digest"] = "D"
        self.assertEqual(
            self.cp.settle_with_three_witnesses(witnesses=w, **kw)["operational_yield"],
            1,
        )
        alarm = self.cp.record_runtime_alarm(
            rollout_id="r2", service_name="s", http_status=525
        )
        self.assertFalse(alarm["main_frozen"])


if __name__ == "__main__":
    unittest.main()


class TestGuardedFloorParity:
    """Parity with platform/lightspeed-promoter/src/core.ts (idp#8986, 2026-12-04)."""

    def _is_guarded(self, path):
        from greenlane.lightspeed import (
            GUARDED_PREFIXES,
        )  # noqa: F401  (import proves the module loads)
        import greenlane.lightspeed as ls

        owner = next(
            c
            for c in vars(ls).values()
            if isinstance(c, type) and hasattr(c, "is_guarded_path")
        )
        return owner.is_guarded_path(path)

    def test_floor(self):
        for p in [
            ".github/actions/a/action.yml",
            "bin/idp-pr-landable",
            "bin/verify_three_proofs.py",
            "platform/lightspeed-promoter/src/core.ts",
            "platform/estate/governance/x.rego",
            "cage/i8096/a",
            "GENESIS_SPORE.dna",
            "AGENTS.md",
            "policy/p.json",
            "rulesets/r.json",
        ]:
            assert self._is_guarded(p), p

    def test_unguarded(self):
        for p in ["docs/a.md", "tests/t.py", "platform/concierge/x.ts"]:
            assert not self._is_guarded(p), p

    def test_unnormalisable_is_guarded_and_spellings_agree(self):
        for p in [
            "../bin/x",
            "docs/../bin/x",
            "/etc/passwd",
            "docs\\a.md",
            "",
            "./bin//x",
        ]:
            assert self._is_guarded(p), repr(p)

    def test_same_lists_as_the_worker(self):
        import re
        from pathlib import Path

        import greenlane.lightspeed as ls

        core = (
            Path(__file__).resolve().parents[1]
            / "platform/lightspeed-promoter/src/core.ts"
        ).read_text()
        block = re.search(r"GUARDED_PREFIXES = \[(.*?)\] as const", core, re.S).group(1)
        assert tuple(re.findall(r'"([^"]+)"', block)) == ls.GUARDED_PREFIXES
        exact = re.search(r"GUARDED_EXACT = new Set\(\[(.*?)\]\)", core, re.S).group(1)
        assert frozenset(re.findall(r'"([^"]+)"', exact)) == ls.GUARDED_EXACT
