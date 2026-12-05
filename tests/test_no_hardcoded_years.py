"""v2: no hard-coded calendar year in the app or the scripts. The season year
comes from the clock (site/season.js seasonYear) and revealed.json. Fixtures
in tests/ may use literal years; this only scans site/ and src/."""

import re
import unittest
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))  # tests/, for netblock
import netblock  # noqa: E402,F401  (no network in any unit test)

ROOT = Path(__file__).resolve().parent.parent
# Not preceded by a digit, a dot (version numbers) or "u" (\\uXXXX escapes).
# Also not after "U+" or "0x" (code points such as U+2028 and 0x2028).
YEAR = re.compile(r"(?<![0-9.uUx+])(19|20)[0-9]{2}(?![0-9])")


class NoHardcodedYearTests(unittest.TestCase):
    def test_site_and_src_have_no_literal_years(self):
        hits = []
        for folder in ("site", "src"):
            for f in sorted((ROOT / folder).rglob("*")):
                if f.suffix not in {".html", ".js", ".py", ".webmanifest", ".json"} or "__pycache__" in f.parts:
                    continue
                for n, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
                    for m in YEAR.finditer(line):
                        hits.append(f"{f.relative_to(ROOT)}:{n}: {m.group(0)}: {line.strip()[:80]}")
        self.assertEqual(hits, [], "hard-coded years:\n" + "\n".join(hits))

    def test_the_check_would_catch_one(self):
        self.assertTrue(YEAR.search("var YEAR = 2026;"))
        self.assertTrue(YEAR.search("<title>Beer Advent 2027</title>"))
        self.assertFalse(YEAR.search("firebasejs/13.4.0"))
        self.assertFalse(YEAR.search("U+2028 and chr(0x2029)"))
        self.assertFalse(YEAR.search("[" + chr(92) + "u2028-" + chr(92) + "u202E]"))


if __name__ == "__main__":
    unittest.main()
