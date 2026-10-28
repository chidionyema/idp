import unittest
from unittest.mock import patch
from atlas.operations import collect, probe


class OperationsTests(unittest.TestCase):
    def test_failed_probe_has_explicit_error(self):
        result = probe("missing", "http://127.0.0.1:1/", timeout=0.1)
        self.assertEqual(result["status"], "unreachable")
        self.assertIn("error", result)

    def test_collection_can_run_without_network(self):
        result = collect(endpoints={}, include_github=False)
        self.assertEqual(result["probes"], [])
        self.assertEqual(result["github"]["status"], "not_requested")

    def test_http_200_only_marks_liveliness(self):
        from io import BytesIO

        class Response:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                pass

        with patch("urllib.request.urlopen", return_value=Response()):
            result = probe("test", "https://example.org")
        self.assertEqual(result["status"], "healthy")
        self.assertNotIn("model_completion", result)
