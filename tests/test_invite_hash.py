"""Unit tests for scripts/invite_hash.py. The browser side is checked end to end
in tests/js/e2e.test.mjs, which seeds the invite with this script's output."""

import hashlib
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # tests/, for netblock
import netblock  # noqa: E402,F401  (no network in any unit test)

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import invite_hash  # noqa: E402


class InviteHashTests(unittest.TestCase):
    def test_known_vector(self):
        # sha256("made up passcode")
        expected = hashlib.sha256(b"made up passcode").hexdigest()
        self.assertEqual(invite_hash.invite_hash("made up passcode"), expected)
        self.assertRegex(expected, r"^[0-9a-f]{64}$")

    def test_trims_and_ignores_case(self):
        self.assertEqual(invite_hash.invite_hash("  Made Up PASSCODE \t"), invite_hash.invite_hash("made up passcode"))

    def test_inner_spaces_matter(self):
        self.assertNotEqual(invite_hash.invite_hash("made up passcode"), invite_hash.invite_hash("madeup passcode"))

    def run_script(self, stdin):
        return subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "invite_hash.py")],
            input=stdin, capture_output=True, text=True,
        )

    def test_stdin_mode_strong_passcode_no_warning(self):
        out = self.run_script("Made Up Test Passcode Words\n")
        self.assertEqual(out.returncode, 0)
        self.assertEqual(out.stdout.strip(), invite_hash.invite_hash("made up test passcode words"))
        self.assertNotIn("Warning", out.stderr)

    def test_weak_rules(self):
        self.assertTrue(invite_hash.is_weak("three short words"))        # 3 words
        self.assertTrue(invite_hash.is_weak("a b c d"))                  # 4 words, 7 chars
        self.assertTrue(invite_hash.is_weak("correcthorsebatterystaple")) # 1 word
        self.assertFalse(invite_hash.is_weak("tulip anchor velvet gravy"))

    def test_weak_passcode_warns_and_refuses_without_confirmation(self):
        out = self.run_script("Made Up Passcode\n")
        self.assertEqual(out.returncode, 1)
        self.assertEqual(out.stdout, "")
        self.assertIn("Warning: this passcode is weak", out.stderr)
        self.assertIn("no lockout", out.stderr)

    def test_weak_passcode_prints_after_confirmation(self):
        out = self.run_script("Made Up Passcode\ny\n")
        self.assertEqual(out.returncode, 0)
        self.assertIn("Warning: this passcode is weak", out.stderr)
        self.assertEqual(out.stdout.strip(), invite_hash.invite_hash("made up passcode"))

    def test_empty_rejected(self):
        out = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "invite_hash.py")],
            input="   \n", capture_output=True, text=True,
        )
        self.assertEqual(out.returncode, 1)
        self.assertEqual(out.stdout, "")


if __name__ == "__main__":
    unittest.main()
