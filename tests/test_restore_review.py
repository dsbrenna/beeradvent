"""Independent review of scripts/restore_backup.py and src/firestore_beer.py.

No network: every test runs with socket connections refused (setUp), and the
HTTP layer is a recording fake. Names: HOLDS (attack blocked, passes), FINDING
(asserts the safe behavior, fails today), EXPOSURE (documents a limit, passes).
"""

import io
import json
import socket
import sys
import unittest
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))  # tests/, for netblock
import netblock  # noqa: E402,F401  (no network in any unit test)

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "src"))

import restore_backup as rb  # noqa: E402
import firestore_beer as fsb  # noqa: E402

YEAR = 2031


def backup(**over):
    b = {
        "format": "beeradvent-backup", "version": 1, "exportedAt": "x", "project": "demo-x", "admins": [],
        "seasons": {str(YEAR): {"updated": f"{YEAR}-10-01T00:00:00Z", "beers": {"2": "Invented Two"}}},
        "members": {"u1": {"name": "Tester A"}},
        "reviews": [{"year": YEAR, "day": 2, "uid": "u1", "name": "Tester A", "stars": 4, "comment": "",
                     "created": f"{YEAR}-12-01T01:00:00Z", "updated": f"{YEAR}-12-01T02:00:00Z"}],
    }
    b.update(over)
    return b


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class NoNetwork(unittest.TestCase):
    def setUp(self):
        def refuse(*a, **k):
            raise AssertionError("a unit test tried to open a network connection")
        for target in (socket.socket, ):
            p = mock.patch.object(target, "connect", refuse)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch("urllib.request.urlopen", refuse)
        p.start()
        self.addCleanup(p.stop)


class RestoreReview(NoNetwork):
    def test_holds_fixed_a_doctored_backup_grants_admin(self):
        """The admins list is taken from the file. Anyone who can edit a backup
        before the owner restores it becomes admin (and so can load lists,
        delete reviews and list every review and member)."""
        docs = dict(rb.documents(backup(admins=["attacker-uid", "another-uid"])))
        self.assertNotIn("admins/attacker-uid", docs, "restore writes admins/{uid} for every uid in the file")

    def test_holds_fixed_restore_skips_every_rule_invariant(self):
        """The REST commit bypasses the rules, and the script does not re-check
        what the rules check: stars 1..5, name rules, canonical year 20xx,
        beer name 1..100 visible characters, uid without '/'."""
        bad_cases = {
            "stars 99": backup(reviews=[dict(backup()["reviews"][0], stars=99)]),
            "review year 1500": backup(reviews=[dict(backup()["reviews"][0], year=1500)]),
            "bidi override in review name": backup(reviews=[dict(backup()["reviews"][0], name="Tester‮A")]),
            "beer name 5000 chars": backup(seasons={str(YEAR): {"updated": None, "beers": {"3": "B" * 5000}}}),
            "uid with a slash (nested path)": backup(members={"a/reviews/b": {"name": "Tester A"}}),
            "season year 99999": backup(seasons={"99999": {"updated": None, "beers": {}}}),
        }
        accepted = []
        for label, b in bad_cases.items():
            try:
                rb.documents(b)
                accepted.append(label)
            except (rb.RestoreError, ValueError, KeyError):
                pass
        self.assertEqual(accepted, [], "restore accepts data the rules would refuse")

    def test_holds_fixed_a_bad_value_late_in_the_file_leaves_a_partial_restore(self):
        """Values are converted per batch of 400 inside commit(), after earlier
        batches were already written. A bad value in a later batch stops the
        restore half way."""
        many = [{"year": YEAR, "day": 2, "uid": f"u{i}", "name": "Tester A", "stars": 4, "comment": "",
                 "created": None, "updated": None} for i in range(450)]
        b = backup(reviews=many)
        b["members"]["late"] = {"name": None}  # not a string: value() refuses it
        b["reviews"].append(b["reviews"].pop(0))
        docs = rb.documents(b)
        # Put the bad member doc in the second batch, as a large real backup would.
        bad = [d for d in docs if d[0] == "members/late"][0]
        docs = [d for d in docs if d[0] != "members/late"]
        docs.insert(rb.BATCH + 5, bad)
        sent = []

        def opener(req, timeout=None):
            sent.append(json.loads(req.data))
            return Resp(b"{}")
        with self.assertRaises(rb.RestoreError):
            rb.commit("http://127.0.0.1:1", "demo-x", "owner", docs, opener=opener)
        self.assertEqual(len(sent), 0, f"{sum(len(s['writes']) for s in sent)} documents were committed before the error")

    def test_holds_fixed_emulator_guard_accepts_a_url_with_userinfo_pointing_at_google(self):
        """--emulator only checks the text before the last ':'. With userinfo the
        request goes to another host. (The demo- project check and the 'owner'
        token still keep it from writing a real project.)"""
        class A:
            emulator = "127.0.0.1:8085@firestore.googleapis.com"
            real = False
            project = "demo-x"
        try:
            base, _, _ = rb.target(A())
        except rb.RestoreError:
            return
        host = urllib.parse.urlsplit(base).hostname
        self.assertIn(host, {"127.0.0.1", "localhost", "::1"}, f"guard passed, request would go to {host}")

    def test_holds_dot_segments_and_non_backups_are_refused(self):
        with self.assertRaises(rb.RestoreError):
            rb.documents(backup(members={"..": {"name": "x"}}))
        with self.assertRaises(rb.RestoreError):
            rb.check_backup({"format": "beeradvent-backup", "version": 2})

    def test_exposure_restore_never_deletes_so_it_cannot_roll_back_a_bad_list(self):
        docs = dict(rb.documents(backup()))
        self.assertTrue(all(isinstance(f, dict) for f in docs.values()))
        self.assertIn(f"seasons/{YEAR}", docs)


class PushReview(NoNetwork):
    def at(self, text):
        return fsb.latest_reveal(datetime.fromisoformat(text).replace(tzinfo=timezone.utc))

    def test_holds_reveal_window_edges(self):
        self.assertEqual(self.at(f"{YEAR}-12-22T22:59:59"), (YEAR, 23))
        self.assertEqual(self.at(f"{YEAR}-12-22T23:00:00"), (YEAR, 24))
        self.assertIsNone(self.at(f"{YEAR}-12-31T23:30:00"))
        self.assertIsNone(self.at(f"{YEAR + 1}-01-01T00:30:00"))
        self.assertEqual(self.at(f"{YEAR}-11-30T22:59:00"), (YEAR, 1))

    def test_holds_project_and_ids_cannot_reshape_the_url(self):
        url = fsb.beer_url("http://127.0.0.1:8085", "demo-x/../../evil?x=", YEAR, 5)
        self.assertTrue(url.startswith("http://127.0.0.1:8085/v1/projects/"))
        self.assertNotIn("?", url)

    def test_holds_a_refused_read_sends_nothing(self):
        import urllib.error

        def opener(req, timeout=None):
            if req.full_url.endswith(f"/seasons/{YEAR}"):
                return Resp(b'{"fields": {}}')
            raise urllib.error.HTTPError(req.full_url, 403, "x", {}, None)
        with mock.patch("send_beer.send") as send, self.assertRaises(fsb.NotRevealed):
            fsb.fetch_revealed_beer("demo-x", YEAR, 5, base="http://127.0.0.1:1", opener=opener)
        send.assert_not_called()


if __name__ == "__main__":
    unittest.main()
