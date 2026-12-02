"""Typed mathematical convergence in the estate's existing epistemic kernel."""

import copy
import unittest

from lib.epistemic_kernel import kernel


class SolomonConvergenceTests(unittest.TestCase):
    def setUp(self):
        self.contract = {
            "subject": "delivery",
            "predicate": "latency",
            "phase": "runtime",
            "scope": "production",
            "unit": "ms",
            "kind": "bounded_integer",
            "max_width": 20,
        }
        self.proposition = {
            **{k: v for k, v in self.contract.items() if k != "max_width"},
            "revision": "a" * 40,
            "observation_window": {
                "start": "2026-12-02T08:00:00Z",
                "end": "2026-12-02T08:05:00Z",
            },
            "value": [90, 110],
        }
        self.results = [[94, 104], [96, 102], [98, 106]]

    def evaluate(self, proposition=None, results=None, contract=None):
        fn = getattr(kernel, "convergent_result", None)
        self.assertTrue(
            callable(fn), "existing kernel has no typed convergence verifier"
        )
        return fn(
            self.proposition if proposition is None else proposition,
            self.results if results is None else results,
            self.contract if contract is None else contract,
        )

    def refused(self, *, proposition=None, results=None, contract=None):
        with self.assertRaises(kernel.EpistemicError):
            self.evaluate(proposition, results, contract)

    def exact(self, value):
        self.contract.update(
            kind="exact", unit="bool", predicate="operational", max_width=0
        )
        self.proposition.update(
            kind="exact", unit="bool", predicate="operational", value=value
        )
        self.results = [value, value, value]

    def test_valid_bounds_have_exact_common_intersection(self):
        self.assertEqual(self.evaluate(), [98, 102])

    def test_disjoint_signed_results_cannot_converge(self):
        self.refused(results=[[90, 94], [96, 102], [98, 106]])

    def test_each_witness_must_entail_the_asserted_bound(self):
        self.refused(results=[[80, 100], [96, 102], [98, 106]])

    def test_asserted_precision_is_fixed_before_observation(self):
        self.refused(proposition={**self.proposition, "value": [80, 110]})

    def test_one_point_intersection_is_allowed(self):
        self.assertEqual(
            self.evaluate(results=[[90, 100], [100, 110], [98, 102]]), [100, 100]
        )

    def test_exact_categorical_values_match(self):
        self.exact("running")
        self.assertEqual(self.evaluate(), "running")

    def test_exact_boolean_values_match(self):
        self.exact(True)
        self.assertIs(self.evaluate(), True)

    def test_exact_integer_values_match(self):
        self.exact(100)
        self.assertEqual(self.evaluate(), 100)

    def test_exact_type_is_part_of_the_proposition(self):
        self.exact(True)
        self.refused(results=[True, 1, True])

    def test_matching_majority_is_insufficient(self):
        self.exact("running")
        self.refused(results=["running", "running", "failed"])

    def test_float_does_not_become_an_exact_integer(self):
        self.exact(100)
        self.refused(results=[100, 100.0, 100])

    def test_float_claim_is_refused(self):
        self.exact(100.0)
        self.refused()

    def test_exact_empty_string_is_refused(self):
        self.exact("")
        self.refused()

    def test_bool_is_not_an_interval_endpoint(self):
        self.refused(proposition={**self.proposition, "value": [True, 110]})

    def test_reversed_interval_is_refused(self):
        self.refused(results=[[104, 94], [96, 102], [98, 106]])

    def test_oversized_interval_integer_is_refused(self):
        self.refused(results=[[94, 10**19], [96, 102], [98, 106]])

    def test_missing_witness_is_refused(self):
        self.refused(results=self.results[:2])

    def test_extra_witness_is_refused(self):
        self.refused(results=self.results + [[99, 101]])

    def test_untyped_result_container_is_refused(self):
        self.refused(results=tuple(self.results))

    def test_contract_axes_cannot_be_substituted(self):
        for key in ("subject", "predicate", "scope", "phase", "unit", "kind"):
            with self.subTest(key=key):
                self.refused(proposition={**self.proposition, key: "substituted"})

    def test_unknown_contract_fields_are_refused(self):
        self.refused(contract={**self.contract, "allow_missing": True})

    def test_unknown_proposition_fields_are_refused(self):
        self.refused(proposition={**self.proposition, "verified": True})

    def test_contract_precision_cannot_be_boolean_or_negative(self):
        for width in (True, -1, 1.5, 10**19):
            with self.subTest(width=width):
                self.refused(contract={**self.contract, "max_width": width})

    def test_exact_revision_is_required(self):
        for revision in ("HEAD", "main", "", None, "a" * 39):
            with self.subTest(revision=revision):
                self.refused(proposition={**self.proposition, "revision": revision})

    def test_observation_window_is_required(self):
        p = copy.deepcopy(self.proposition)
        p.pop("observation_window")
        self.refused(proposition=p)

    def test_reversed_window_is_refused(self):
        p = copy.deepcopy(self.proposition)
        p["observation_window"] = {
            "start": "2026-12-02T08:05:00Z",
            "end": "2026-12-02T08:00:00Z",
        }
        self.refused(proposition=p)

    def test_naive_window_is_refused(self):
        p = copy.deepcopy(self.proposition)
        p["observation_window"]["start"] = "2026-12-02T08:00:00"
        self.refused(proposition=p)


if __name__ == "__main__":
    unittest.main()
