"""Unit tests for the daily job (src/daily.py) and its state (src/state.py).

No network: ntfy is a fake sender, and the git state tests use a local bare
repository in a temp directory. Every test that depends on the lead sets
send_beer.LEAD_DAYS itself, so these pass with LEAD_DAYS 1 (main) or 2.
"""

import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

import daily  # noqa: E402
import publish  # noqa: E402
import send_beer  # noqa: E402
import state  # noqa: E402
from state import StateError  # noqa: E402

BEERS = [f"Hidden Test Brew {i:02d}" for i in range(1, 25)]
UTC = timezone.utc


def utc(*args):
    return datetime(*args, tzinfo=UTC)


def cst(y, m, d, hh, mm=0, ss=0):
    """A Central Standard Time wall clock (UTC-6), as an aware UTC datetime."""
    return datetime(y, m, d, hh, mm, ss, tzinfo=UTC) + timedelta(hours=6)


_ENV = mock.patch.dict(os.environ, {"BEER_ORDER": "listed"})  # line N = Dec N, as in the workflow


def setUpModule():
    _ENV.start()


def tearDownModule():
    _ENV.stop()


def lead(n):
    return mock.patch.object(send_beer, "LEAD_DAYS", n)


class FakeStore:
    """In-memory stand-in for GitStateStore."""

    def __init__(self, initial=None, fail_read=False, fail_record=False):
        self.data = {y: set(d) for y, d in (initial or {}).items()}
        self.fail_read = fail_read
        self.fail_record = fail_record
        self.on_refresh = None  # hook: simulate another run writing meanwhile
        self.records = []

    def refresh(self):
        if self.on_refresh:
            self.on_refresh(self)

    def read(self):
        if self.fail_read:
            raise StateError("simulated read failure")
        return {y: set(d) for y, d in self.data.items()}

    def record(self, year, day):
        if self.fail_record:
            raise StateError("simulated write failure")
        self.data.setdefault(year, set()).add(day)
        self.records.append((year, day))


class FakeSender:
    def __init__(self, fail_on=()):
        self.sent = []
        self.fail_on = set(fail_on)

    def __call__(self, title, body):
        day = int(title.split()[3])
        if day in self.fail_on:
            raise send_beer.BeerError("simulated ntfy failure")
        self.sent.append((title, body))

    @property
    def days(self):
        return [int(t.split()[3]) for t, _ in self.sent]


def run_announce(serving, store, sender, now, lead_days, **kw):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        result = daily.announce(serving, store, load_beers=lambda: list(BEERS), sender=sender,
                                now_fn=lambda: now, lead=lead_days, **kw)
    return result, out.getvalue()


class ServingDateTests(unittest.TestCase):
    def test_start_times_around_5pm(self):
        # The run "for" Dec 10's 5 pm, starting at various times (CST = UTC-6).
        cases = [
            (cst(2026, 12, 10, 12, 0), date(2026, 12, 9)),     # before 5 pm: yesterday's
            (cst(2026, 12, 10, 16, 59, 59), date(2026, 12, 9)),
            (cst(2026, 12, 10, 17, 0), date(2026, 12, 10)),    # exactly 5 pm
            (cst(2026, 12, 10, 17, 1), date(2026, 12, 10)),    # just after
            (cst(2026, 12, 10, 23, 59), date(2026, 12, 10)),   # 11:59 pm
            (cst(2026, 12, 11, 0, 1), date(2026, 12, 10)),     # 12:01 am the next day
            (cst(2026, 12, 11, 5, 30), date(2026, 12, 10)),    # 5:30 am the next day
            (cst(2026, 12, 11, 5, 0), date(2026, 12, 10)),     # 12 hours late
            (utc(2026, 12, 11, 11, 30), date(2026, 12, 10)),   # the real 11:30 UTC start
            (cst(2026, 12, 11, 16, 59), date(2026, 12, 10)),   # almost 24 hours late
        ]
        for now, expected in cases:
            with self.subTest(now=now.isoformat()):
                self.assertEqual(daily.serving_date(now), expected)

    def test_old_bug_after_midnight(self):
        # The old job used "today in Chicago": a run at 05:30 CST on Dec 1 for the
        # Nov 30 5 pm computed Dec 1 and skipped Dec 1's announcement (lead 1).
        now = utc(2026, 12, 1, 11, 30)
        with lead(1):
            self.assertEqual(daily.serving_date(now), date(2026, 11, 30))
            self.assertEqual(daily.due_days(daily.serving_date(now), 1), [1])

    def test_dst_boundaries(self):
        # Spring forward Sun Mar 8 2026: 5 pm is CDT, 22:00 UTC.
        self.assertEqual(daily.serving_date(utc(2026, 3, 8, 21, 59)), date(2026, 3, 7))
        self.assertEqual(daily.serving_date(utc(2026, 3, 8, 22, 0)), date(2026, 3, 8))
        self.assertEqual(daily.serving_date(utc(2026, 3, 7, 23, 0)), date(2026, 3, 7))  # CST day before
        self.assertEqual(daily.serving_date(utc(2026, 3, 7, 22, 30)), date(2026, 3, 6))
        # Fall back Sun Nov 1 2026: Oct 31 is CDT (22:00 UTC), Nov 1 is CST (23:00 UTC).
        self.assertEqual(daily.serving_date(utc(2026, 10, 31, 22, 0)), date(2026, 10, 31))
        self.assertEqual(daily.serving_date(utc(2026, 11, 1, 22, 30)), date(2026, 10, 31))
        self.assertEqual(daily.serving_date(utc(2026, 11, 1, 23, 0)), date(2026, 11, 1))
        # The repeated 1 am hour on Nov 1 (both 06:30 and 07:30 UTC are 1:30 am local).
        self.assertEqual(daily.serving_date(utc(2026, 11, 1, 6, 30)), date(2026, 10, 31))
        self.assertEqual(daily.serving_date(utc(2026, 11, 1, 7, 30)), date(2026, 10, 31))

    def test_five_pm_offsets(self):
        to_utc = lambda d: daily.five_pm(d).astimezone(UTC)
        self.assertEqual(to_utc(date(2026, 12, 10)), utc(2026, 12, 10, 23, 0))
        self.assertEqual(to_utc(date(2026, 7, 4)), utc(2026, 7, 4, 22, 0))
        self.assertEqual(to_utc(date(2026, 3, 8)), utc(2026, 3, 8, 22, 0))
        self.assertEqual(to_utc(date(2026, 3, 7)), utc(2026, 3, 7, 23, 0))
        self.assertEqual(to_utc(date(2026, 11, 1)), utc(2026, 11, 1, 23, 0))
        self.assertEqual(to_utc(date(2026, 10, 31)), utc(2026, 10, 31, 22, 0))


class DueDaysTests(unittest.TestCase):
    def test_first_and_last_send_dates(self):
        cases = {
            1: {date(2026, 11, 29): [], date(2026, 11, 30): [1], date(2026, 12, 1): [1, 2],
                date(2026, 12, 22): list(range(1, 24)), date(2026, 12, 23): list(range(1, 25)),
                date(2026, 12, 31): list(range(1, 25))},
            2: {date(2026, 11, 28): [], date(2026, 11, 29): [1], date(2026, 11, 30): [1, 2],
                date(2026, 12, 21): list(range(1, 24)), date(2026, 12, 22): list(range(1, 25)),
                date(2026, 12, 31): list(range(1, 25))},
        }
        for n, table in cases.items():
            for serving, expected in table.items():
                with self.subTest(lead=n, serving=serving):
                    self.assertEqual(daily.due_days(serving, n), expected)

    def test_out_of_season_nothing_due(self):
        for n in (1, 2):
            for serving in (date(2027, 1, 1), date(2027, 1, 15), date(2026, 7, 4), date(2026, 11, 1)):
                with self.subTest(lead=n, serving=serving):
                    self.assertEqual(daily.due_days(serving, n), [])

    def test_due_days_match_what_publish_reveals(self):
        # A beer is announced only once the site shows it, and vice versa, for
        # every serving date of the season, with either lead.
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        path = os.path.join(tmp, "beers.txt")
        Path(path).write_text("\n".join(BEERS) + "\n", encoding="utf-8")
        for n in (1, 2):
            with lead(n), mock.patch.dict(os.environ, {"BEERS_URL": path, "SEED": ""}):
                d = date(2026, 11, 25)
                while d <= date(2026, 12, 24):
                    with self.subTest(lead=n, serving=d), contextlib.redirect_stdout(io.StringIO()):
                        self.assertEqual(publish.main(["--out", tmp, "--date", d.isoformat()]), 0)
                        data = json.loads(Path(tmp, "revealed.json").read_text(encoding="utf-8"))
                        self.assertEqual([x["day"] for x in data["days"]], daily.due_days(d, n))
                    d += timedelta(days=1)

    def test_site_built_before_5pm_does_not_show_that_evenings_beer(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        path = os.path.join(tmp, "beers.txt")
        Path(path).write_text("\n".join(BEERS) + "\n", encoding="utf-8")
        for n in (1, 2):
            with lead(n), mock.patch.dict(os.environ, {"BEERS_URL": path, "SEED": ""}):
                serving = daily.serving_date(cst(2026, 12, 10, 16, 59))
                with contextlib.redirect_stdout(io.StringIO()):
                    publish.main(["--out", tmp, "--date", serving.isoformat()])
                text = Path(tmp, "revealed.json").read_text(encoding="utf-8")
                upcoming = 10 + n  # announced at 5 pm Dec 10
                self.assertNotIn(BEERS[upcoming - 1], text)
                self.assertIn(BEERS[upcoming - 2], text)
                for hidden in BEERS[upcoming - 1:]:
                    self.assertNotIn(hidden, text)


class WordingTests(unittest.TestCase):
    def test_when_words(self):
        today = date(2026, 12, 10)
        cases = {12: "in two days", 11: "tomorrow", 10: "today", 9: "that was yesterday",
                 7: "that was 3 days ago", 14: "in 4 days"}
        for day, words in cases.items():
            self.assertEqual(daily.when_words(date(2026, 12, day), today), words)

    def test_on_time_message_per_lead(self):
        with lead(1):
            title, body, late = daily.message(2026, 6, "X", cst(2026, 12, 5, 17, 0, 5), 1)
            self.assertEqual((title, body, late), ("Beer Advent Day 6", "Beer for Dec 6 (tomorrow): X", False))
        with lead(2):
            title, body, late = daily.message(2026, 7, "X", cst(2026, 12, 5, 17, 0, 5), 2)
            self.assertEqual((title, body, late), ("Beer Advent Day 7", "Beer for Dec 7 (in two days): X", False))

    def test_late_after_midnight_says_today_not_tomorrow(self):
        # Lead 1, Dec 6's beer due Dec 5 at 5 pm, sent at 12:30 am Dec 6.
        title, body, late = daily.message(2026, 6, "X", cst(2026, 12, 6, 0, 30), 1)
        self.assertTrue(late)
        self.assertEqual(title, "Beer Advent Day 6 (late)")
        self.assertEqual(body, "Beer for Dec 6 (today): X")

    def test_slightly_late_is_not_flagged(self):
        _, _, late = daily.message(2026, 6, "X", cst(2026, 12, 5, 17, 59), 1)
        self.assertFalse(late)


class AnnounceTests(unittest.TestCase):
    def test_normal_day_sends_exactly_one(self):
        for n in (1, 2):
            with self.subTest(lead=n):
                serving = date(2026, 12, 5)
                store = FakeStore({2026: range(1, 6 + n - 1)})  # everything before today's
                sender = FakeSender()
                result, out = run_announce(serving, store, sender, cst(2026, 12, 5, 17, 0, 5), n)
                self.assertTrue(result.ok, result.errors)
                self.assertEqual(sender.days, [5 + n])
                self.assertEqual(store.records, [(2026, 5 + n)])
                self.assertEqual(result.warnings, [])

    def test_first_send_of_season(self):
        for n, serving in ((1, date(2026, 11, 30)), (2, date(2026, 11, 29))):
            with self.subTest(lead=n):
                store, sender = FakeStore({}), FakeSender()
                result, _ = run_announce(serving, store, sender, daily.five_pm(serving), n)
                self.assertTrue(result.ok, result.errors)
                self.assertEqual(sender.days, [1])

    def test_last_send_of_season_then_nothing(self):
        for n, serving in ((1, date(2026, 12, 23)), (2, date(2026, 12, 22))):
            with self.subTest(lead=n):
                store, sender = FakeStore({2026: range(1, 24)}), FakeSender()
                result, _ = run_announce(serving, store, sender, daily.five_pm(serving), n)
                self.assertTrue(result.ok)
                self.assertEqual(sender.days, [24])
                for later in (serving + timedelta(days=1), date(2026, 12, 31)):
                    result, _ = run_announce(later, store, sender, daily.five_pm(later), n)
                    self.assertTrue(result.ok)
                self.assertEqual(sender.days, [24])

    def test_catch_up_after_one_missed_day(self):
        # Lead 1: Dec 4's 5 pm (day 5) was missed; the Dec 5 run sends 5 then 6.
        store, sender = FakeStore({2026: [1, 2, 3, 4]}), FakeSender()
        result, _ = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 17, 0, 5), 1)
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(sender.days, [5, 6])
        self.assertEqual(sender.sent[0], ("Beer Advent Day 5 (late)", f"Beer for Dec 5 (today): {BEERS[4]}"))
        self.assertEqual(sender.sent[1], ("Beer Advent Day 6", f"Beer for Dec 6 (tomorrow): {BEERS[5]}"))
        self.assertEqual(len(result.warnings), 1)

    def test_catch_up_after_three_missed_days(self):
        # Lead 2: the 5 pm runs of Dec 2, 3 and 4 never happened; Dec 5's run
        # sends days 4, 5, 6 late and 7 on time, in order.
        store, sender = FakeStore({2026: [1, 2, 3]}), FakeSender()
        result, _ = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 17, 0, 5), 2)
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(sender.days, [4, 5, 6, 7])
        bodies = [b.split(":")[0] for _, b in sender.sent]
        self.assertEqual(bodies, ["Beer for Dec 4 (that was yesterday)", "Beer for Dec 5 (today)",
                                  "Beer for Dec 6 (tomorrow)", "Beer for Dec 7 (in two days)"])
        self.assertEqual([t.endswith("(late)") for t, _ in sender.sent], [True, True, True, False])

    def test_too_many_pending_sends_nothing_and_fails(self):
        store, sender = FakeStore({2026: []}), FakeSender()  # unseeded state mid-season
        result, _ = run_announce(date(2026, 12, 10), store, sender, cst(2026, 12, 10, 17, 1), 1)
        self.assertFalse(result.ok)
        self.assertIn("more than the limit", result.errors[0])
        self.assertEqual(sender.sent, [])
        self.assertEqual(store.records, [])

    def test_repeated_run_sends_nothing_new(self):
        store, sender = FakeStore({2026: [1, 2, 3, 4]}), FakeSender()
        for minute in (1, 30, 59):
            result, _ = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 17, minute), 1)
            self.assertTrue(result.ok)
        # Next morning, still serving Dec 5.
        result, _ = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 6, 9, 0), 1)
        self.assertTrue(result.ok)
        self.assertEqual(sender.days, [5, 6])

    def test_two_runs_in_a_row_share_state(self):
        # The concurrency group runs them one after the other; the second sees
        # the first one's record and sends nothing.
        store = FakeStore({2026: [1, 2, 3, 4, 5]})
        a, b = FakeSender(), FakeSender()
        run_announce(date(2026, 12, 5), store, a, cst(2026, 12, 5, 17, 0, 5), 1)
        run_announce(date(2026, 12, 5), store, b, cst(2026, 12, 5, 17, 3), 1)
        self.assertEqual((a.days, b.days), ([6], []))

    def test_write_by_another_run_between_plan_and_send_is_respected(self):
        # Belt and braces beyond the concurrency group: the state is re-read just
        # before each send, so a day recorded meanwhile by another run is skipped.
        store, sender = FakeStore({2026: [1, 2, 3]}), FakeSender()
        calls = {"n": 0}

        def other_run_writes(s):
            calls["n"] += 1
            if calls["n"] == 2:  # after planning, before the first send
                s.data[2026].add(4)

        store.on_refresh = other_run_writes
        result, out = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 17, 0, 5), 1)
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(sender.days, [5, 6])
        self.assertIn("Dec 4: already announced", out)

    def test_state_read_failure_sends_nothing_and_fails(self):
        store, sender = FakeStore({2026: [1, 2, 3, 4]}, fail_read=True), FakeSender()
        result, _ = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 17, 1), 1)
        self.assertFalse(result.ok)
        self.assertIn("nothing was sent", result.errors[0])
        self.assertEqual(sender.sent, [])

    def test_state_write_failure_stops_and_next_run_resends(self):
        # Chosen policy: a possible duplicate over a silent skip.
        store, sender = FakeStore({2026: [1, 2, 3]}, fail_record=True), FakeSender()
        result, _ = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 17, 1), 1)
        self.assertFalse(result.ok)
        self.assertIn("Dec 4 WAS SENT but could not be recorded", result.errors[0])
        self.assertEqual(sender.days, [4])  # stopped: 5 and 6 not sent out of order
        store.fail_record = False
        result, _ = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 19, 0), 1)
        self.assertTrue(result.ok)
        self.assertEqual(sender.days, [4, 4, 5, 6])

    def test_send_failure_records_nothing_and_stops(self):
        store, sender = FakeStore({2026: [1, 2, 3]}), FakeSender(fail_on={5})
        result, _ = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 17, 1), 1)
        self.assertFalse(result.ok)
        self.assertEqual(sender.days, [4])
        self.assertEqual(store.data[2026], {1, 2, 3, 4})
        sender.fail_on = set()
        run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 19, 0), 1)
        self.assertEqual(sender.days, [4, 5, 6])

    def test_dry_run_sends_and_records_nothing(self):
        store, sender = FakeStore({2026: [1, 2, 3, 4]}), FakeSender()
        result, out = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 5, 17, 1), 1, dry_run=True)
        self.assertTrue(result.ok)
        self.assertEqual((sender.sent, store.records), ([], []))
        self.assertIn("[dry-run] Would send: Beer Advent Day 6", out)

    def test_out_of_season_does_not_touch_state(self):
        store, sender = FakeStore(fail_read=True), FakeSender()
        for serving in (date(2027, 1, 10), date(2026, 7, 4), date(2026, 11, 20)):
            result, _ = run_announce(serving, store, sender, daily.five_pm(serving), 1)
            self.assertTrue(result.ok)
        self.assertEqual(sender.sent, [])

    def test_logs_never_contain_beer_names(self):
        store, sender = FakeStore({2026: [1, 2, 3]}), FakeSender()
        result, out = run_announce(date(2026, 12, 5), store, sender, cst(2026, 12, 6, 2, 0), 1)
        self.assertTrue(result.ok)
        for beer in BEERS:
            self.assertNotIn(beer, out)
            for w in result.warnings + result.errors:
                self.assertNotIn(beer, w)


class WaitTests(unittest.TestCase):
    def test_wait_plan(self):
        with lead(1):
            # 1:17 pm CST on Dec 5: 3h43m to 5 pm, an announcement is due, wait.
            secs, _ = daily.wait_plan(cst(2026, 12, 5, 13, 17), 1)
            self.assertAlmostEqual(secs, 3 * 3600 + 43 * 60 + 5)
            # 7:17 am: 9h43m away, more than MAX_WAIT: do not wait.
            self.assertEqual(daily.wait_plan(cst(2026, 12, 5, 7, 17), 1)[0], 0)
            # Exactly MAX_WAIT before: wait.
            self.assertGreater(daily.wait_plan(cst(2026, 12, 5, 12, 0), 1)[0], 0)
            # After 5 pm, or after midnight: act now.
            self.assertEqual(daily.wait_plan(cst(2026, 12, 5, 17, 30), 1)[0], 0)
            self.assertEqual(daily.wait_plan(cst(2026, 12, 6, 0, 30), 1)[0], 0)
            # Nothing due at today's 5 pm (Dec 24 for lead 1, July): do not wait.
            self.assertEqual(daily.wait_plan(cst(2026, 12, 24, 14, 0), 1)[0], 0)
            self.assertEqual(daily.wait_plan(utc(2026, 7, 4, 19, 0), 1)[0], 0)
        # Lead 2: Nov 29 has the first announcement; Dec 23 has none.
        self.assertGreater(daily.wait_plan(cst(2026, 11, 29, 14, 0), 2)[0], 0)
        self.assertEqual(daily.wait_plan(cst(2026, 11, 28, 14, 0), 2)[0], 0)
        self.assertEqual(daily.wait_plan(cst(2026, 12, 23, 14, 0), 2)[0], 0)
        self.assertGreater(daily.wait_plan(cst(2026, 12, 22, 14, 0), 2)[0], 0)

    def test_wait_sleeps_until_past_5pm_and_serving_date_rolls_over(self):
        clock = {"now": cst(2026, 12, 5, 13, 17)}
        sleeps = []

        def sleep(seconds):
            sleeps.append(seconds)
            clock["now"] += timedelta(seconds=seconds)

        with contextlib.redirect_stdout(io.StringIO()):
            daily.wait(now_fn=lambda: clock["now"], sleep=sleep, lead=1)
        self.assertGreaterEqual(clock["now"], daily.five_pm(date(2026, 12, 5)))
        self.assertLess(clock["now"], daily.five_pm(date(2026, 12, 5)) + timedelta(minutes=1))
        self.assertTrue(all(s <= 1800 for s in sleeps))
        self.assertEqual(daily.serving_date(clock["now"]), date(2026, 12, 5))

    def test_cli_serving_date(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = daily.run(["serving-date"], now_fn=lambda: utc(2026, 12, 1, 11, 30))
        self.assertEqual((code, out.getvalue().strip()), (0, "2026-11-30"))


@unittest.skipUnless(shutil.which("git"), "git not installed")
class GitStateStoreTests(unittest.TestCase):
    """GitStateStore against a local bare repo (no network)."""

    def git(self, *args, cwd=None):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                        "-c", "init.defaultBranch=main", *args],
                       cwd=cwd, check=True, capture_output=True, text=True)

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)
        self.remote = os.path.join(self.tmp, "remote.git")
        self.git("init", "--quiet", "--bare", self.remote)
        seed = os.path.join(self.tmp, "seed")
        self.git("init", "--quiet", seed)
        self.git("checkout", "--quiet", "--orphan", "state", cwd=seed)
        Path(seed, "announced.json").write_text('{"announced": {"2026": [1, 2]}}\n', encoding="utf-8")
        self.git("add", "announced.json", cwd=seed)
        self.git("commit", "--quiet", "-m", "seed", cwd=seed)
        self.git("push", "--quiet", self.remote, "state", cwd=seed)

    def clone(self, name):
        path = os.path.join(self.tmp, name)
        self.git("clone", "--quiet", "--branch", "state", self.remote, path)
        return path

    def test_read_record_and_second_checkout_sees_it(self):
        a = state.GitStateStore(self.clone("a"), sleep=lambda s: None)
        a.refresh()
        self.assertEqual(a.read(), {2026: {1, 2}})
        a.record(2026, 3)
        b = state.GitStateStore(self.clone("b"), sleep=lambda s: None)
        b.refresh()
        self.assertEqual(b.read(), {2026: {1, 2, 3}})
        a.record(2026, 3)  # recording twice is a no-op
        b.refresh()
        self.assertEqual(json.loads(Path(b.path).read_text())["announced"]["2026"], [1, 2, 3])

    def test_stale_checkout_refresh_then_record(self):
        a = state.GitStateStore(self.clone("a"), sleep=lambda s: None)
        b = state.GitStateStore(self.clone("b"), sleep=lambda s: None)
        a.record(2026, 3)
        b.refresh()
        b.record(2026, 4)
        a.refresh()
        self.assertEqual(a.read(), {2026: {1, 2, 3, 4}})

    def test_concurrent_writer_push_is_rejected_not_merged(self):
        a = state.GitStateStore(self.clone("a"), sleep=lambda s: None)
        b = state.GitStateStore(self.clone("b"), sleep=lambda s: None)
        a.record(2026, 3)
        with self.assertRaises(StateError) as ctx:
            b.record(2026, 4)  # b did not refresh: its push is not a fast-forward
        self.assertIn("could not push", str(ctx.exception))

    def test_missing_branch_or_file_is_a_read_error(self):
        with self.assertRaises(StateError):
            state.GitStateStore(os.path.join(self.tmp, "nowhere")).refresh()
        path = self.clone("c")
        os.remove(os.path.join(path, "announced.json"))
        with self.assertRaises(StateError):
            state.GitStateStore(path).read()
        Path(path, "announced.json").write_text("{not json", encoding="utf-8")
        with self.assertRaises(StateError):
            state.GitStateStore(path).read()

    def test_push_failure_is_a_write_error_after_retries(self):
        path = self.clone("d")
        sleeps = []
        store = state.GitStateStore(path, sleep=sleeps.append)
        shutil.rmtree(self.remote)  # remote gone: every push fails
        with self.assertRaises(StateError):
            store.record(2026, 3)
        self.assertEqual(sleeps, list(state.PUSH_BACKOFF_SECONDS))

    def test_parse_and_format_round_trip(self):
        text = state.format_state({2026: {3, 1, 2}, 2027: set()})
        self.assertEqual(json.loads(text), {"announced": {"2026": [1, 2, 3], "2027": []}})
        self.assertEqual(state.parse_state(text), {2026: {1, 2, 3}, 2027: set()})
        for bad in ('[]', '{"announced": []}', '{"announced": {"x": [1]}}',
                    '{"announced": {"2026": ["1"]}}', '{"announced": {"2026": [true]}}'):
            with self.subTest(bad=bad), self.assertRaises(StateError):
                state.parse_state(bad)


if __name__ == "__main__":
    unittest.main()
