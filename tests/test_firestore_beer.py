"""Unit tests for src/firestore_beer.py with a mocked HTTP layer. No network."""

import contextlib
import io
import json
import os
import sys
import unittest
import urllib.error
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))  # tests/, for netblock
import netblock  # noqa: E402,F401  (no network in any unit test)

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

import firestore_beer as fb  # noqa: E402

YEAR = 2031  # fixture year, any year works


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def opener_for(routes, seen=None):
    """routes: url suffix -> (status, body dict or None)."""
    def opener(req, timeout=None):
        url = req.full_url
        if seen is not None:
            seen.append(req)
        for suffix, (status, body) in routes.items():
            if url.endswith(suffix):
                if status == 200:
                    return FakeResponse(json.dumps(body).encode("utf-8"))
                raise urllib.error.HTTPError(url, status, "x", {}, None)
        raise AssertionError("unexpected url " + url)
    return opener


def doc(name):
    return {"name": "x", "fields": {"year": {"integerValue": str(YEAR)}, "day": {"integerValue": "5"}, "name": {"stringValue": name}}}


class LatestRevealTests(unittest.TestCase):
    def at(self, text):
        return fb.latest_reveal(datetime.fromisoformat(text).replace(tzinfo=timezone.utc))

    def test_reveal_moments(self):
        self.assertEqual(self.at(f"{YEAR}-11-29T23:00:00"), (YEAR, 1))
        self.assertIsNone(self.at(f"{YEAR}-11-29T22:59:00"))
        self.assertEqual(self.at(f"{YEAR}-11-30T05:00:00"), (YEAR, 1))  # late run, after midnight Central
        self.assertEqual(self.at(f"{YEAR}-12-03T23:30:00"), (YEAR, 5))
        self.assertEqual(self.at(f"{YEAR}-12-22T23:00:00"), (YEAR, 24))
        self.assertEqual(self.at(f"{YEAR}-12-23T10:00:00"), (YEAR, 24))
        self.assertIsNone(self.at(f"{YEAR}-12-23T23:00:00"))
        self.assertIsNone(self.at(f"{YEAR}-07-04T23:30:00"))


class NoNetwork(unittest.TestCase):
    """Every test here fails if anything reaches the real urlopen."""

    def setUp(self):
        def refuse(*a, **k):
            raise AssertionError("a unit test tried to use the network")
        patcher = mock.patch.object(fb.urllib.request, "urlopen", refuse)
        patcher.start()
        self.addCleanup(patcher.stop)


class FetchTests(NoNetwork):
    def test_revealed_beer_is_read_without_credentials(self):
        seen = []
        routes = {f"/seasons/{YEAR}": (200, {"fields": {}}), f"/seasons/{YEAR}/beers/5": (200, doc("Invented Lager"))}
        name = fb.fetch_revealed_beer("demo-x", YEAR, 5, opener=opener_for(routes, seen))
        self.assertEqual(name, "Invented Lager")
        self.assertEqual(len(seen), 2)
        for req in seen:
            self.assertIsNone(req.get_header("Authorization"))
            self.assertTrue(req.full_url.startswith("https://firestore.googleapis.com/v1/projects/demo-x/databases/(default)/documents/seasons/"))
            self.assertEqual(req.get_method(), "GET")

    def test_no_list_for_the_year_is_none(self):
        self.assertIsNone(fb.fetch_revealed_beer("demo-x", YEAR, 5, opener=opener_for({f"/seasons/{YEAR}": (404, None)})))

    def test_refused_read_is_not_revealed(self):
        routes = {f"/seasons/{YEAR}": (200, {}), f"/seasons/{YEAR}/beers/5": (403, None)}
        with self.assertRaises(fb.NotRevealed):
            fb.fetch_revealed_beer("demo-x", YEAR, 5, opener=opener_for(routes))

    def test_missing_or_malformed_beer_is_an_error(self):
        for body_status in [(404, None), (200, {"fields": {}}), (200, doc("   "))]:
            routes = {f"/seasons/{YEAR}": (200, {}), f"/seasons/{YEAR}/beers/5": body_status}
            with self.subTest(case=body_status), self.assertRaises(fb.BeerError):
                fb.fetch_revealed_beer("demo-x", YEAR, 5, opener=opener_for(routes))

    def test_network_failures_are_beer_errors(self):
        def broken(req, timeout=None):
            raise urllib.error.URLError("no route")
        with self.assertRaises(fb.BeerError):
            fb.fetch_revealed_beer("demo-x", YEAR, 5, opener=broken)
        with self.assertRaises(fb.BeerError):
            fb.fetch_revealed_beer("demo-x", YEAR, 5, opener=opener_for({f"/seasons/{YEAR}": (500, None)}))


class CliTests(NoNetwork):
    def run_cli(self, argv, opener, env):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, env, clear=False), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = fb.run(argv, opener=opener)
            except fb.BeerError as e:
                print(f"Error: {e}", file=sys.stderr)
                code = 1
        return code, out.getvalue(), err.getvalue()

    def test_dry_run_announces_with_send_beer_wording(self):
        routes = {f"/seasons/{YEAR}": (200, {}), f"/seasons/{YEAR}/beers/5": (200, doc("Invented Porter"))}
        code, out, _ = self.run_cli(["--dry-run", "--now", f"{YEAR}-12-03T23:10:00+00:00"], opener_for(routes),
                                    {"FIREBASE_PROJECT": "demo-x", "NTFY_TOPIC": "dummy"})
        self.assertEqual(code, 0)
        self.assertIn("Title: Beer Advent Day 5", out)
        self.assertIn("Body: Beer for Dec 5 (in two days): Invented Porter", out)

    def test_real_send_posts_to_ntfy(self):
        routes = {f"/seasons/{YEAR}": (200, {}), f"/seasons/{YEAR}/beers/5": (200, doc("Invented Porter"))}
        with mock.patch("send_beer.send", return_value=200) as send:
            code, _, _ = self.run_cli(["--now", f"{YEAR}-12-03T23:10:00+00:00"], opener_for(routes),
                                      {"FIREBASE_PROJECT": "demo-x", "NTFY_TOPIC": "dummy"})
        self.assertEqual(code, 0)
        req = send.call_args[0][0]
        self.assertEqual(req.data.decode(), "Beer for Dec 5 (in two days): Invented Porter")

    def test_no_list_sends_nothing(self):
        with mock.patch("send_beer.send") as send:
            code, out, _ = self.run_cli(["--now", f"{YEAR}-12-03T23:10:00+00:00"], opener_for({f"/seasons/{YEAR}": (404, None)}),
                                        {"FIREBASE_PROJECT": "demo-x", "NTFY_TOPIC": "dummy"})
        self.assertEqual(code, 0)
        self.assertIn("no Firestore list", out)
        send.assert_not_called()

    def test_outside_the_reveal_window_sends_nothing(self):
        code, out, _ = self.run_cli(["--now", f"{YEAR}-07-01T23:10:00+00:00"], opener_for({}), {"FIREBASE_PROJECT": "demo-x", "NTFY_TOPIC": "dummy"})
        self.assertEqual(code, 0)
        self.assertIn("nothing revealed", out)

    def test_main_returns_1_on_refusal(self):
        routes = {f"/seasons/{YEAR}": (200, {}), f"/seasons/{YEAR}/beers/5": (403, None)}
        with mock.patch.object(fb.urllib.request, "urlopen", opener_for(routes)), \
                mock.patch.dict(os.environ, {"FIREBASE_PROJECT": "demo-x", "NTFY_TOPIC": "dummy"}), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            code = fb.main(["--now", f"{YEAR}-12-03T23:10:00+00:00"])
        self.assertEqual(code, 1)
        self.assertIn("refused", err.getvalue())


if __name__ == "__main__":
    unittest.main()
