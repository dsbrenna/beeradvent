"""Every browser test must create browsers through tests/js/helpers.mjs, whose
chromium/webkit block and record any request to a real Firebase or Google API
host. This fails if a test imports a browser engine straight from playwright,
or a browser test file lacks the per-test check."""

import re
import unittest
from pathlib import Path

JS = Path(__file__).resolve().parent / "js"


class BrowserGuardTests(unittest.TestCase):
    def test_no_test_imports_browser_engines_from_playwright(self):
        for f in sorted(JS.glob("*.mjs")):
            if f.name == "helpers.mjs":
                continue
            text = f.read_text(encoding="utf-8")
            for m in re.finditer(r"import\s*\{([^}]*)\}\s*from\s*[\"']playwright[\"']", text):
                names = {n.strip().split(" as ")[0] for n in m.group(1).split(",")}
                self.assertFalse(names & {"chromium", "webkit", "firefox"}, f"{f.name} imports {names} from playwright")
            self.assertNotRegex(text, r"require\([\"']playwright[\"']\)", f.name)

    def test_browser_test_files_check_after_each_test(self):
        for f in sorted(JS.glob("*.mjs")):
            text = f.read_text(encoding="utf-8")
            if f.name != "helpers.mjs" and re.search(r"\b(chromium|webkit)\.launch\(", text):
                self.assertIn("afterEach(assertNoForbiddenRequests)", text, f.name)

    def test_guard_blocks_the_named_hosts(self):
        text = (JS / "helpers.mjs").read_text(encoding="utf-8")
        for host in ("firestore.googleapis.com", "identitytoolkit.googleapis.com", "securetoken.googleapis.com", ".firebaseapp.com"):
            self.assertIn(host, text)
        self.assertIn('route.abort("blockedbyclient")', text)


if __name__ == "__main__":
    unittest.main()
