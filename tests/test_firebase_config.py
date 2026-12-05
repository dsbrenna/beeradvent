"""The committed site/firebase-config.js must be either the placeholder or the
public web config of project beeradvent-885ad, with exactly the four expected
keys and nothing else, so nothing secret can be added there by accident."""

import re
import unittest
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))  # tests/, for netblock
import netblock  # noqa: E402,F401  (no network in any unit test)

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "site" / "firebase-config.js"
FIXTURE = ROOT / "tests" / "js" / "fixtures" / "firebase-config.placeholder.js"
KEYS = ["apiKey", "authDomain", "projectId", "appId"]
PROJECT = "beeradvent-885ad"


def parse(text):
    """Return the config as an ordered list of (key, value), and the code left
    after removing comments and that one export statement."""
    code = "\n".join(line for line in text.splitlines() if not line.strip().startswith("//"))
    m = re.search(r"export const firebaseConfig = \{(.*?)\};", code, re.S)
    if not m:
        raise AssertionError("no `export const firebaseConfig = {...};` found")
    rest = (code[:m.start()] + code[m.end():]).strip()
    body = m.group(1)
    pairs = re.findall(r'^\s*(\w+):\s*"([^"\\]*)",?\s*$', body, re.M)
    lines = [ln for ln in body.splitlines() if ln.strip()]
    if len(pairs) != len(lines):
        raise AssertionError("config body has lines that are not simple key: \"value\" pairs")
    return pairs, rest


def check(text):
    pairs, rest = parse(text)
    assert rest == "", "extra code outside the config: " + rest[:80]
    assert [k for k, _ in pairs] == KEYS, f"keys must be exactly {KEYS}, got {[k for k, _ in pairs]}"
    cfg = dict(pairs)
    if all(v.startswith("PASTE_") for v in cfg.values()):
        return "placeholder"
    assert cfg["projectId"] == PROJECT, cfg["projectId"]
    assert cfg["authDomain"] == f"{PROJECT}.firebaseapp.com", cfg["authDomain"]
    assert re.fullmatch(r"AIza[0-9A-Za-z_-]{35}", cfg["apiKey"]), "apiKey is not a browser API key"
    assert re.fullmatch(r"1:\d+:web:[0-9a-f]+", cfg["appId"]), "appId is not a web app id"
    return "real"


class FirebaseConfigTests(unittest.TestCase):
    def test_committed_config_is_placeholder_or_the_real_project(self):
        kind = check(CONFIG.read_text(encoding="utf-8"))
        self.assertIn(kind, ("placeholder", "real"))

    def test_fixture_is_the_placeholder(self):
        self.assertEqual(check(FIXTURE.read_text(encoding="utf-8")), "placeholder")

    def test_checker_rejects_bad_configs(self):
        good = CONFIG.read_text(encoding="utf-8") if check(CONFIG.read_text(encoding="utf-8")) == "real" else None
        base = good or (
            'export const firebaseConfig = {\n  apiKey: "AIza' + "a" * 35 + '",\n'
            f'  authDomain: "{PROJECT}.firebaseapp.com",\n  projectId: "{PROJECT}",\n'
            '  appId: "1:123:web:abc123",\n};\n'
        )
        self.assertEqual(check(base), "real")
        bad = [
            base.replace("};", '  privateKey: "-----BEGIN PRIVATE KEY-----",\n};'),
            base.replace(PROJECT, "some-other-project"),
            base + "\nexport const serviceAccount = {};\n",
            base.replace("appId", "measurementId"),
        ]
        for text in bad:
            with self.subTest(text=text[-60:]):
                with self.assertRaises(AssertionError):
                    check(text)


if __name__ == "__main__":
    unittest.main()
