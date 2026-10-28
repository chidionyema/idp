import tempfile
import unittest
from pathlib import Path
from atlas.build import build, parse_python


class AtlasTests(unittest.TestCase):
    def test_symbols_include_line_evidence(self):
        symbols, imports = parse_python(
            "import os\nclass A:\n    def run(self):\n        pass\n"
        )
        self.assertEqual(
            [(x["name"], x["line"]) for x in symbols], [("A", 2), ("run", 3)]
        )
        self.assertEqual(imports, ["os"])

    def test_determinism_and_no_dangling_edges(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            p = root / "platform/llm/front.py"
            p.parent.mkdir(parents=True)
            p.write_text("def route():\n    return []\n")
            a = build(root)
            self.assertEqual(a, build(root))
            ids = {n["id"] for n in a["nodes"]}
            self.assertTrue(
                all(e["from"] in ids and e["to"] in ids for e in a["edges"])
            )
            self.assertTrue(any(n["label"] == "route" for n in a["nodes"]))
            self.assertTrue(a["warnings"])

    def test_symlink_is_not_read(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            p = root / "platform/llm/front.py"
            p.parent.mkdir(parents=True)
            p.symlink_to("/etc/passwd")
            result = build(root)
            self.assertFalse(
                any(n["id"] == "file:platform/llm/front.py" for n in result["nodes"])
            )


if __name__ == "__main__":
    unittest.main()
