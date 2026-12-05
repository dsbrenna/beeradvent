"""List parsing: src/send_beer.py must give exactly the results in
tests/fixtures/parse_cases.json. tests/js/season.test.mjs checks the page's
parser against the same file, so the two cannot drift apart."""

import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "src"))
import netblock  # noqa: E402,F401
import send_beer  # noqa: E402

CASES = json.loads((HERE / "fixtures" / "parse_cases.json").read_text(encoding="utf-8"))["cases"]


class ParseParityTests(unittest.TestCase):
    def test_fixture_cases(self):
        self.assertGreaterEqual(len(CASES), 20)
        for c in CASES:
            with self.subTest(case=c["name"]):
                self.assertEqual(send_beer.parse_beers(c["input"]), c["beers"])
                self.assertEqual(send_beer.unterminated_quote_lines(c["input"]), c["unterminated"])

    def test_load_beers_refuses_an_unterminated_quote(self):
        import tempfile, os
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as f:
            f.write("\n".join(f"Invented {i}" for i in range(23)) + '\n"Never closed\n')
        self.addCleanup(os.unlink, f.name)
        with self.assertRaises(send_beer.BeerError) as cm:
            send_beer.load_beers(f.name)
        self.assertIn("Line 24", str(cm.exception))
        self.assertNotIn("Never closed", str(cm.exception), "the error does not quote the beer")


if __name__ == "__main__":
    unittest.main()
