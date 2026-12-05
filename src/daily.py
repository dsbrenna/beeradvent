#!/usr/bin/env python3
"""The daily job: wait for 5:00 pm Central, then announce every due beer exactly once.

Usage (the workflow runs these; see .github/workflows/daily.yml):
    python3 src/daily.py wait
        Sleeps until 5:00 pm Central if an announcement is due then and it is at
        most MAX_WAIT away. Otherwise returns at once.
    python3 src/daily.py serving-date [--date YYYY-MM-DD]
        Prints the date of the most recent 5:00 pm Central that has passed.
    python3 src/daily.py announce --state-dir DIR [--date YYYY-MM-DD] [--dry-run] [--test-message]
        Sends every announcement that is due by the serving date and not yet
        recorded in DIR/announced.json (a checkout of the `state` branch), oldest
        first, recording each one right after its send succeeds.

Env: BEERS_URL, NTFY_TOPIC (needed only when something is sent); NTFY_SERVER,
SEED, BEER_ORDER as in send_beer.py.

Logs are public: this script prints day numbers and dates, never beer names,
except in --dry-run (which prints the message it would send).
"""

import argparse
import os
import sys
import time
from datetime import date, datetime, time as dtime, timedelta, timezone
from zoneinfo import ZoneInfo

import send_beer
from send_beer import DAYS, BeerError
from state import GitStateStore, StateError

TZ = ZoneInfo(send_beer.TIMEZONE)
ANNOUNCE_AT = dtime(17, 0)  # 5:00 pm Central, every day of the year
# A run that starts before 5 pm waits for it only if 5 pm is at most this far
# away. Jobs are killed at 6 hours; this leaves room for the deploy retries.
MAX_WAIT = timedelta(hours=5)
# Announcements sent later than this after their 5 pm get "(late)" in the title
# and a warning annotation in the run.
LATE_AFTER = timedelta(minutes=60)
# More pending announcements than this in one run means something is wrong
# (usually an unseeded or reset state branch). Then nothing is sent and the run
# fails, instead of pushing a burst of old beers to everyone.
MAX_CATCHUP = 4
PROGRESS_EVERY = timedelta(minutes=30)


def lead_days():
    # Read at call time so the value in send_beer.py (1 on main, 2 on
    # lead-2-days) is always the one used.
    return send_beer.LEAD_DAYS


def now_utc():
    return datetime.now(timezone.utc)


def five_pm(d):
    """5:00 pm Central on date d, as an aware datetime (CST or CDT as it falls)."""
    # 5 pm is never inside a DST gap or overlap (those are at 2 am), so the
    # wall-clock time is unambiguous every day of the year.
    return datetime.combine(d, ANNOUNCE_AT, tzinfo=TZ)


def serving_date(now):
    """Date of the most recent 5:00 pm Central at or before `now` (aware datetime).

    A run that starts after midnight still serves the previous evening's 5 pm,
    and a run that starts before 5 pm serves yesterday's, so it never acts early.
    """
    local = now.astimezone(TZ)
    if local.time() >= ANNOUNCE_AT:
        return local.date()
    return local.date() - timedelta(days=1)


def announce_date(year, day, lead):
    """The date whose 5 pm announces the beer for Dec `day` of `year`."""
    return date(year, 12, day) - timedelta(days=lead)


def due_days(serving, lead):
    """Advent days whose 5 pm announcement is at or before the serving date's 5 pm.

    The season is the December of serving.year (a serving date in late November
    or December always belongs to that year's calendar).
    """
    return [d for d in range(1, DAYS + 1) if announce_date(serving.year, d, lead) <= serving]


def pending_days(serving, lead, state):
    done = state.get(serving.year, set())
    return [d for d in due_days(serving, lead) if d not in done]


def when_words(beer_date, today):
    """How the beer's date relates to `today` (Chicago), in honest words."""
    delta = (beer_date - today).days
    if delta == 0:
        return "today"
    if delta == 1:
        return "tomorrow"
    if delta == 2:
        return "in two days"
    if delta > 2:
        return f"in {delta} days"
    if delta == -1:
        return "that was yesterday"
    return f"that was {-delta} days ago"


def message(year, day, beer, now, lead):
    """(title, body, is_late) for the announcement of Dec `day`, sent at `now`."""
    today = now.astimezone(TZ).date()
    is_late = now - five_pm(announce_date(year, day, lead)) > LATE_AFTER
    title = f"Beer Advent Day {day}" + (" (late)" if is_late else "")
    body = f"Beer for Dec {day} ({when_words(date(year, 12, day), today)}): {beer}"
    return title, body, is_late


def wait_plan(now, lead, max_wait=MAX_WAIT):
    """Seconds to sleep before acting (0 = act now), and a log line explaining why."""
    local = now.astimezone(TZ)
    target = five_pm(local.date())
    if now >= target:
        return 0, "5 pm Central has passed; acting now"
    if send_beer.advent_day(local.date() + timedelta(days=lead)) is None:
        return 0, "no announcement is due at 5 pm today; not waiting"
    remaining = target - now
    if remaining > max_wait:
        return 0, f"5 pm Central is {fmt(remaining)} away, more than the {fmt(max_wait)} limit; a later run will wait for it"
    # A few seconds past 5 pm so the serving date has certainly rolled over.
    return remaining.total_seconds() + 5, f"waiting {fmt(remaining)} for 5 pm Central"


def fmt(delta):
    minutes = int(delta.total_seconds() // 60)
    return f"{minutes // 60}h{minutes % 60:02d}m"


def wait(now_fn=now_utc, sleep=time.sleep, lead=None):
    lead = lead_days() if lead is None else lead
    seconds, why = wait_plan(now_fn(), lead)
    print(why)
    if seconds <= 0:
        return
    deadline = now_fn() + timedelta(seconds=seconds)
    while True:
        left = (deadline - now_fn()).total_seconds()
        if left <= 0:
            break
        sleep(min(left, PROGRESS_EVERY.total_seconds()))
        left = deadline - now_fn()
        if left.total_seconds() > 0:
            print(f"still waiting, {fmt(left)} to go")
    print("5 pm Central reached")


class Result:
    def __init__(self):
        self.sent = []
        self.errors = []
        self.warnings = []

    @property
    def ok(self):
        return not self.errors


def announce(serving, store, load_beers, sender, now_fn=now_utc, lead=None,
             dry_run=False, max_catchup=MAX_CATCHUP):
    """Send every due, unrecorded announcement for `serving`, oldest first.

    store: refresh(), read() -> {year: set(days)}, record(year, day).
    load_beers(): the 24-item list. sender(title, body): raises BeerError on failure.
    Returns a Result; the caller exits non-zero if result.errors is non-empty.
    """
    lead = lead_days() if lead is None else lead
    result = Result()
    year = serving.year
    due = due_days(serving, lead)
    if not due:
        print(f"serving {serving.isoformat()}: no announcements due")
        return result

    try:
        store.refresh()
        pending = pending_days(serving, lead, store.read())
    except StateError as e:
        result.errors.append(f"Could not read the announcement state, so nothing was sent: {e}")
        return result

    print(f"serving {serving.isoformat()}: days due {due[0]}-{due[-1]}, not yet announced: {pending or 'none'}")
    if not pending:
        return result
    if len(pending) > max_catchup:
        result.errors.append(
            f"{len(pending)} announcements are pending (days {pending}), more than the limit of "
            f"{max_catchup} per run. Nothing was sent. This usually means the state branch was not "
            f"seeded or was reset; see docs/SCHEDULE_ROLLOUT.md.")
        return result

    try:
        beers = load_beers()
    except BeerError as e:
        result.errors.append(f"Could not load the beer list, nothing was sent: {e}")
        return result
    seed = send_beer.resolve_seed(date(year, 12, 1))

    for day in pending:
        try:
            # Re-read just before sending, so a write by any other run is seen.
            store.refresh()
            if day in store.read().get(year, set()):
                print(f"Dec {day}: already announced, skipping")
                continue
        except StateError as e:
            result.errors.append(f"Could not re-read the announcement state before Dec {day}; stopped: {e}")
            return result
        now = now_fn()
        title, body, is_late = message(year, day, send_beer.beer_for_day(beers, day, seed), now, lead)
        if dry_run:
            print(f"[dry-run] Would send: {title}: {body}")
            continue
        try:
            sender(title, body)
        except BeerError as e:
            result.errors.append(f"Sending Dec {day} failed, nothing recorded, later days not sent: {e}")
            return result
        print(f"Sent: {title}")
        result.sent.append(day)
        if is_late:
            late_by = now - five_pm(announce_date(year, day, lead))
            result.warnings.append(f"Dec {day} was announced {fmt(late_by)} after its 5 pm Central")
        try:
            store.record(year, day)
        except StateError as e:
            result.errors.append(
                f"Dec {day} WAS SENT but could not be recorded, so the next run will send it "
                f"again; later days not sent: {e}")
            return result

    if not dry_run:
        # Deadline check: every announcement due by now must be on record.
        try:
            store.refresh()
            missing = pending_days(serving, lead, store.read())
        except StateError as e:
            result.errors.append(f"Could not confirm the announcement state after sending: {e}")
            return result
        if missing:
            result.errors.append(f"Past their 5 pm but not on record as announced: days {missing}")
    return result


def ntfy_sender(title, body):
    server = os.environ.get("NTFY_SERVER", "").strip() or send_beer.DEFAULT_SERVER
    topic = send_beer.require_env("NTFY_TOPIC")
    send_beer.send(send_beer.build_request(server, topic, title, body))


def run(argv=None, now_fn=now_utc):
    parser = argparse.ArgumentParser(description="Beer Advent daily job")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("wait", help="sleep until 5 pm Central if an announcement is due then")
    p_serving = sub.add_parser("serving-date", help="print the most recent 5 pm Central date")
    p_announce = sub.add_parser("announce", help="send due announcements exactly once")
    for p in (p_serving, p_announce):
        p.add_argument("--date", type=send_beer.parse_date,
                       help="serving date YYYY-MM-DD (default: the most recent 5 pm Central)")
    p_announce.add_argument("--state-dir", required=True, help="checkout of the state branch")
    p_announce.add_argument("--dry-run", action="store_true", help="print, do not send or record")
    p_announce.add_argument("--test-message", action="store_true", help="send only a test push")
    args = parser.parse_args(argv)

    if args.command == "wait":
        wait(now_fn=now_fn)
        return 0
    serving = args.date or serving_date(now_fn())
    if args.command == "serving-date":
        print(serving.isoformat())
        return 0
    if args.test_message:
        send_beer.deliver("Beer Advent test", send_beer.TEST_BODY, args.dry_run)
        return 0

    result = announce(
        serving,
        GitStateStore(args.state_dir),
        load_beers=lambda: send_beer.load_beers(send_beer.require_env("BEERS_URL")),
        sender=ntfy_sender,
        now_fn=now_fn,
        dry_run=args.dry_run,
    )
    for w in result.warnings:
        print(f"::warning::{w}")
    for e in result.errors:
        print(f"::error::{e}")
    return 0 if result.ok else 1


def main(argv=None):
    try:
        return run(argv)
    except BeerError as e:
        print(f"::error::{e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
