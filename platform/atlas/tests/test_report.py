import unittest
from atlas.report import assess


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.atlas = {
            "schema_version": 1,
            "repository": "test",
            "nodes": [],
            "edges": [],
            "warnings": [],
        }

    def test_unconfirmed_even_healthy(self):
        obs = {
            "schema_version": 1,
            "probes": [{"name": "cloud-liveliness", "status": "healthy"}],
            "github": {"runs": []},
        }
        r = assess(self.atlas, obs)
        self.assertEqual(r["verdict"], "unconfirmed")
        self.assertEqual(r["findings"][0]["severity"], "ok")

    def test_front_anomaly(self):
        obs = {
            "schema_version": 1,
            "probes": [
                {"name": "laptop-front", "status": "unreachable"},
                {"name": "laptop-slot-4001", "status": "healthy"},
                {"name": "laptop-slot-4002", "status": "unreachable"},
            ],
            "github": {"runs": []},
        }
        self.assertIn(
            "front-path-anomaly", [x["id"] for x in assess(self.atlas, obs)["findings"]]
        )

    def test_ci_not_router_verdict(self):
        obs = {
            "schema_version": 1,
            "probes": [],
            "github": {"runs": [{"id": 12, "conclusion": "failure"}]},
        }
        r = assess(self.atlas, obs)
        self.assertEqual(r["verdict"], "unconfirmed")
        self.assertIn("ci-failures", [x["id"] for x in r["findings"]])

    def test_bad_schema(self):
        with self.assertRaises(ValueError):
            assess({}, {"schema_version": 1})
