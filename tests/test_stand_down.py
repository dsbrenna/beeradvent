"""v2: a year with a Firestore list never gets names from BEERS_URL.
publish.py writes an empty revealed.json for it and send_beer.py sends nothing;
BEERS_URL is optional then. Network fully mocked (fake opener or a stubbed
status); tests/netblock.py refuses anything else."""

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "src"))
import netblock  # noqa: E402,F401  (no network in any unit test)
import firestore_beer  # noqa: E402
import publish  # noqa: E402
import send_beer  # noqa: E402

YEAR = 2031  # fixture year
LIST = [f"Stale Listed Brew {i:02d}" for i in range(1, 25)]


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def opener_answering(status):
    seen = []

    def opener(req, timeout=None):
        seen.append(req)
        if status == 200:
            return Resp(b'{"fields": {}}')
        if status == "down":
            raise urllib.error.URLError("unreachable")
        raise urllib.error.HTTPError(req.full_url, status, "x", {}, None)
    opener.seen = seen
    return opener


class SeasonStatusTests(unittest.TestCase):
    def test_answers(self):
        for answer, expected in [(200, "firestore"), (404, "none"), (403, "unknown"), (500, "unknown"), ("down", "unknown")]:
            op = opener_answering(answer)
            with self.subTest(answer=answer):
                self.assertEqual(firestore_beer.season_status(YEAR, project="demo-x", opener=op), expected)
                self.assertEqual(len(op.seen), 1)
                req = op.seen[0]
                self.assertTrue(req.full_url.endswith(f"/projects/demo-x/databases/(default)/documents/seasons/{YEAR}"))
                self.assertIsNone(req.get_header("Authorization"))

    def test_project_comes_from_env_then_the_public_config(self):
        with mock.patch.dict(os.environ, {"FIREBASE_PROJECT": "demo-from-env"}):
            self.assertEqual(firestore_beer.configured_project(), "demo-from-env")
        with mock.patch.dict(os.environ, {"FIREBASE_PROJECT": "", "GITHUB_ACTIONS": "true"}):
            self.assertEqual(firestore_beer.configured_project(), "beeradvent-885ad")  # site/firebase-config.js (public)
        # Outside GitHub Actions, without FIREBASE_PROJECT: no project, no check, no network.
        with mock.patch.dict(os.environ, {"FIREBASE_PROJECT": "", "GITHUB_ACTIONS": ""}):
            self.assertIsNone(firestore_beer.configured_project())
            self.assertEqual(firestore_beer.season_status(YEAR), "off")
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
            f.write('export const firebaseConfig = { projectId: "PASTE_PROJECT_ID" };\n')
        self.addCleanup(os.unlink, f.name)
        with mock.patch.dict(os.environ, {"FIREBASE_PROJECT": "", "GITHUB_ACTIONS": "true"}), mock.patch.object(firestore_beer, "CONFIG_JS", f.name):
            self.assertIsNone(firestore_beer.configured_project())
            self.assertEqual(firestore_beer.season_status(YEAR), "off")

    def test_default_check_goes_through_urlopen_which_the_tests_block(self):
        with mock.patch.dict(os.environ, {"FIREBASE_PROJECT": "demo-x"}), self.assertRaises(netblock.NetworkBlocked):
            firestore_beer.season_status(YEAR)


class Base(unittest.TestCase):
    def setUp(self):
        f = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8")
        f.write("\n".join(LIST) + "\n")
        f.close()
        self.list_path = f.name
        self.addCleanup(os.unlink, self.list_path)
        self.out = tempfile.mkdtemp()

    def env(self, beers_url=True):
        e = {"SEED": "", "NTFY_TOPIC": "dummy", "BEER_ORDER": "listed"}
        e["BEERS_URL"] = self.list_path if beers_url else ""
        return mock.patch.dict(os.environ, e)

    def call(self, fn, argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = fn(argv)
        return code, out.getvalue(), err.getvalue()

    def revealed(self):
        return json.loads(Path(self.out, "revealed.json").read_text(encoding="utf-8"))


class PublishStandDownTests(Base):
    def run_publish(self, status, beers_url=True):
        with self.env(beers_url), mock.patch("publish.firestore_status", return_value=status) as st:
            r = self.call(publish.main, ["--out", self.out, "--date", f"{YEAR}-12-05"])
            st.assert_called_once_with(YEAR)
        return r

    def test_firestore_year_publishes_no_names_and_needs_no_beers_url(self):
        for beers_url in (True, False):
            with self.subTest(beers_url=beers_url):
                code, out, _ = self.run_publish("firestore", beers_url)
                self.assertEqual(code, 0)
                data = self.revealed()
                self.assertEqual((data["year"], data["days"], data["source"]), (YEAR, [], "firestore"))
                self.assertNotIn("Stale Listed", json.dumps(data))
                self.assertIn("has a Firestore list", out)

    def test_no_list_publishes_from_beers_url_as_before(self):
        for status in ("none", "off"):
            code, _, _ = self.run_publish(status)
            self.assertEqual(code, 0)
            self.assertEqual([d["beer"] for d in self.revealed()["days"]], LIST[:7])

    def test_unreachable_check_keeps_a_running_beers_url_season_up(self):
        code, _, err = self.run_publish("unknown")
        self.assertEqual(code, 0)
        self.assertEqual(len(self.revealed()["days"]), 7, "only reached days, never more")
        self.assertIn("could not check Firestore", err)

    def test_unreachable_check_without_beers_url_publishes_nothing(self):
        code, out, _ = self.run_publish("unknown", beers_url=False)
        self.assertEqual(code, 0)
        self.assertEqual(self.revealed()["days"], [])
        self.assertEqual(self.revealed()["source"], "unknown")

    def test_check_uses_the_target_year(self):
        with self.env(), mock.patch("publish.firestore_status", return_value="none") as st:
            self.call(publish.main, ["--out", self.out, "--date", f"{YEAR}-12-30"])
        st.assert_called_once_with(YEAR)


class SendStandDownTests(Base):
    def run_send(self, status, beers_url=True):
        with self.env(beers_url), mock.patch("send_beer.firestore_status", return_value=status), \
                mock.patch("send_beer.send", return_value=200) as send:
            code, out, err = self.call(send_beer.main, ["--date", f"{YEAR}-12-05"])
        return code, out, err, send

    def test_firestore_year_sends_nothing_from_beers_url(self):
        for beers_url in (True, False):
            code, out, _, send = self.run_send("firestore", beers_url)
            self.assertEqual(code, 0)
            send.assert_not_called()
            self.assertIn("has a Firestore list", out)

    def test_no_list_sends_from_beers_url_as_before(self):
        code, out, _, send = self.run_send("none")
        self.assertEqual(code, 0)
        self.assertEqual(send.call_args[0][0].data.decode(), f"Beer for Dec 7 (in two days): {LIST[6]}")

    def test_unreachable_check_with_beers_url_sends_as_before_with_a_warning(self):
        code, _, err, send = self.run_send("unknown")
        self.assertEqual(code, 0)
        send.assert_called_once()
        self.assertIn("could not check Firestore", err)

    def test_unreachable_check_without_beers_url_sends_nothing_and_fails(self):
        code, _, err, send = self.run_send("unknown", beers_url=False)
        self.assertEqual(code, 1)
        send.assert_not_called()
        self.assertIn("nothing was sent", err)

    def test_stand_down_helper_for_other_callers(self):
        with mock.patch("send_beer.firestore_status", return_value="firestore"):
            self.assertTrue(send_beer.stand_down(YEAR))
        for s in ("none", "unknown", "off"):
            with mock.patch("send_beer.firestore_status", return_value=s):
                self.assertFalse(send_beer.stand_down(YEAR))

    def test_outside_the_season_no_check_is_made(self):
        with self.env(), mock.patch("send_beer.firestore_status") as st:
            code, out, _ = self.call(send_beer.main, ["--date", f"{YEAR}-07-04"])
        self.assertEqual(code, 0)
        st.assert_not_called()


if __name__ == "__main__":
    unittest.main()
