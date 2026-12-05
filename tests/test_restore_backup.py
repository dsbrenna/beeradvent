"""Unit tests for scripts/restore_backup.py (document mapping, safety checks).
No network: the HTTP layer is mocked. The real round trip into the emulator is
in tests/js/tools.test.mjs."""

import io
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))  # tests/, for netblock
import netblock  # noqa: E402,F401  (no network in any unit test)

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import restore_backup as rb  # noqa: E402

YEAR = 2031  # fixture year

BACKUP = {
    "format": "beeradvent-backup", "version": 1, "exportedAt": "x", "project": "demo-x", "admins": ["adm"],
    "seasons": {str(YEAR): {"updated": f"{YEAR}-10-01T00:00:00.000Z", "beers": {"2": "Invented Two", "10": "Invented Ten"}}},
    "members": {"u1": {"name": "Tester A"}},
    "reviews": [{"year": YEAR, "day": 2, "uid": "u1", "name": "Tester A", "stars": 4, "comment": "",
                 "created": f"{YEAR}-12-01T01:00:00.000Z", "updated": f"{YEAR}-12-01T02:00:00.000Z"}],
}


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class RestoreTests(unittest.TestCase):
    def test_documents_map_every_kind_with_types(self):
        docs = dict(rb.documents(BACKUP, admins=True))
        self.assertEqual(set(docs), {f"seasons/{YEAR}", f"seasons/{YEAR}/beers/2", f"seasons/{YEAR}/beers/10",
                                     "members/u1", "admins/adm", f"years/{YEAR}/days/2/reviews/u1"})
        self.assertEqual(docs[f"seasons/{YEAR}/beers/10"], {"year": YEAR, "day": 10, "name": "Invented Ten"})
        self.assertEqual(docs["members/u1"], {"name": "Tester A"})
        r = docs[f"years/{YEAR}/days/2/reviews/u1"]
        self.assertEqual(r["created"], datetime(YEAR, 12, 1, 1, tzinfo=timezone.utc))
        self.assertEqual(rb.value(r["created"]), {"timestampValue": f"{YEAR}-12-01T01:00:00Z"})
        self.assertEqual(rb.value(4), {"integerValue": "4"})
        self.assertEqual(rb.value("x"), {"stringValue": "x"})

    def test_emulator_target_is_parsed_not_split(self):
        class A:
            emulator, real, project = "localhost:8085", False, "demo-x"
        base, token, real = rb.target(A())
        self.assertEqual((base, token, real), ("http://localhost:8085", "owner", False))

    def test_admins_need_the_flag_and_a_typed_yes(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(BACKUP, f)
        self.addCleanup(os.unlink, f.name)
        seen = []

        def opener(req, timeout=None):
            seen.append(json.loads(req.data))
            return Resp(b"{}")
        with mock.patch("builtins.input", return_value="no"), mock.patch("sys.stdout", new=io.StringIO()):
            with self.assertRaises(rb.RestoreError):
                rb.run([f.name, "--emulator", "127.0.0.1:8085", "--project", "demo-x", "--admins"], opener=opener)
        self.assertEqual(seen, [])
        with mock.patch("builtins.input", return_value="yes"), mock.patch("sys.stdout", new=io.StringIO()) as out:
            rb.run([f.name, "--emulator", "127.0.0.1:8085", "--project", "demo-x", "--admins"], opener=opener)
        self.assertIn("adm", out.getvalue())
        self.assertIn("admins/adm", json.dumps(seen))

    def test_every_problem_is_listed_and_nothing_is_written(self):
        bad = json.loads(json.dumps(BACKUP))
        bad["reviews"][0]["stars"] = 0
        bad["reviews"][0]["extra"] = 1
        bad["members"]["u1"]["name"] = " "
        bad["seasons"][str(YEAR)]["beers"]["2"] = "x" * 101
        found = rb.problems(bad)
        self.assertEqual(len(found), 3, found)  # review fields, member name, beer name
        with self.assertRaises(rb.RestoreError) as cm:
            rb.documents(bad)
        self.assertIn("nothing was written", str(cm.exception))

    def test_name_rules_match_the_rules_file(self):
        zw = chr(0x200B)
        for good in ["Tester A", "a", "x" * 40, chr(0x1F37A), "Jos" + chr(0xE9)]:
            self.assertTrue(rb.valid_text(good, 40), good)
        for bad in ["", " ", zw, "Tester" + chr(0x202E), "a" + chr(0) + "b", "x" * 41, chr(0x3164), 5, None,
                    chr(0x1F37A) * 21]:  # 21 emoji = 42 UTF-16 units
            self.assertFalse(rb.valid_text(bad, 40), repr(bad))

    def test_bad_backups_are_refused(self):
        with self.assertRaises(rb.RestoreError):
            rb.check_backup({"format": "other"})
        bad = json.loads(json.dumps(BACKUP))
        bad["seasons"][str(YEAR)]["beers"] = {"25": "x"}
        with self.assertRaises(rb.RestoreError):
            rb.documents(bad)
        bad = json.loads(json.dumps(BACKUP))
        bad["members"] = {"..": {"name": "x"}}
        with self.assertRaises(rb.RestoreError):
            rb.documents(bad)

    def test_commit_sends_owner_token_to_the_emulator_only(self):
        seen = []

        def opener(req, timeout=None):
            seen.append(req)
            return Resp(b"{}")
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(BACKUP, f)
        self.addCleanup(os.unlink, f.name)
        with mock.patch("sys.stdout", new=io.StringIO()):
            code = rb.run([f.name, "--emulator", "127.0.0.1:8085", "--project", "demo-x"], opener=opener)
        self.assertEqual(code, 0)
        self.assertEqual(len(seen), 1)
        req = seen[0]
        self.assertEqual(req.full_url, "http://127.0.0.1:8085/v1/projects/demo-x/databases/(default)/documents:commit")
        self.assertEqual(req.get_header("Authorization"), "Bearer owner")
        body = json.loads(req.data)
        self.assertEqual(len(body["writes"]), 5, "admins are not restored without --admins")
        self.assertNotIn("admins/adm", json.dumps(body))

    def test_targets_need_explicit_choice(self):
        class A:
            pass
        for emulator, real, project, token in [(None, False, "demo-x", ""), ("example.com:1", False, "demo-x", ""),
                                               ("127.0.0.1:8085@firestore.googleapis.com", False, "demo-x", ""),
                                               ("user@127.0.0.1:8085", False, "demo-x", ""),
                                               ("127.0.0.1", False, "demo-x", ""), ("127.0.0.1:8085/x", False, "demo-x", ""),
                                               ("127.0.0.1:8085", False, "real-project", ""), (None, True, "p", ""),
                                               ("127.0.0.1:8085", True, "demo-x", "t")]:
            a = A()
            a.emulator, a.real, a.project = emulator, real, project
            with self.subTest(emulator=emulator, real=real, project=project), \
                    mock.patch.dict(os.environ, {"FIRESTORE_TOKEN": token}), self.assertRaises(rb.RestoreError):
                rb.target(a)


if __name__ == "__main__":
    unittest.main()
