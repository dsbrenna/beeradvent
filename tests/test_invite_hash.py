"""Unit tests for scripts/invite_hash.py. The browser side is checked end to end
in tests/js/e2e.test.mjs, which seeds the invite with this script's output."""

import hashlib
import subprocess
import sys
import unittest
from pathlib import Path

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

    def test_stdin_mode(self):
        out = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "invite_hash.py")],
            input="Made Up Passcode\n", capture_output=True, text=True, check=True,
        )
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
