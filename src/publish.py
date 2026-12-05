#!/usr/bin/env python3
"""Write revealed.json for the public Beer Advent site.

Usage:
    BEERS_URL=beers.txt python3 src/publish.py --out DIR [--date YYYY-MM-DD]

Writes DIR/revealed.json with only the days already reached (Dec 1 up to the
target date, America/Chicago). Nothing about unrevealed days is ever written.
Env: BEERS_URL (required); SEED (optional, same meaning as send_beer).
"""

import argparse
import json
import os
import sys
from datetime import date, datetime, timezone

from send_beer import (
    DAYS,
    BeerError,
    beer_for_day,
    firestore_status,
    load_beers,
    parse_date,
    require_env,
    resolve_seed,
    reveal_date,
    today_chicago,
)

FILENAME = "revealed.json"


def publish_target(run_date):
    """The calendar date the site should show as reached on run_date.

    Normally run_date + LEAD_DAYS. Near year end that would roll into January
    a day or more early and empty the site before Dec 31, so it is held at Dec 31
    until the Dec 31 run itself. That keeps the year-end behavior the same as with
    a one-day lead: all 24 shown through the Dec 30 run, empty from the Dec 31 run.
    """
    target = reveal_date(run_date)
    dec31 = date(run_date.year, 12, 31)
    if run_date < dec31 < target:
        return dec31
    return target


def revealed_count(target):
    """Number of days revealed on target: 0 outside December, else min(day, 24)."""
    if target.month != 12:
        return 0
    return min(target.day, DAYS)


def build_payload(beers, target, seed, now=None):
    count = revealed_count(target)
    days = [{"day": n, "beer": beer_for_day(beers, n, seed)} for n in range(1, count + 1)]
    updated = (now or datetime.now(timezone.utc)).isoformat(timespec="seconds")
    return {"year": target.year, "updated": updated, "days": days}


def empty_payload(target, source, now=None):
    """A valid revealed.json with no beers (the page reads `days` as empty)."""
    updated = (now or datetime.now(timezone.utc)).isoformat(timespec="seconds")
    return {"year": target.year, "updated": updated, "days": [], "source": source}


def write_revealed(out_dir, payload):
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, FILENAME)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)
    return path


def run(argv=None):
    parser = argparse.ArgumentParser(description="Write revealed.json for the public site")
    parser.add_argument("--out", required=True, help="output directory")
    parser.add_argument("--date", type=parse_date, help="target date YYYY-MM-DD (default: today in Chicago)")
    args = parser.parse_args(argv)

    run_date = args.date or today_chicago()
    # Beers are revealed LEAD_DAYS ahead, so reveal as if it were already that day.
    target = publish_target(run_date)
    count = revealed_count(target)
    # A year with a Firestore list is shown by the page from Firestore. Then
    # revealed.json carries no names for it, and BEERS_URL is not needed (a
    # stale list there must never put the wrong names on the site).
    status = firestore_status(target.year)
    if status == "firestore" or (status == "unknown" and not os.environ.get("BEERS_URL", "").strip()):
        why = "has a Firestore list" if status == "firestore" else "could not be checked and BEERS_URL is not set"
        payload = empty_payload(target, "firestore" if status == "firestore" else "unknown")
        path = write_revealed(args.out, payload)
        print(f"{run_date.isoformat()}: {target.year} {why}; wrote {path} with no beers")
        return 0
    if status == "unknown":
        # Publishing from BEERS_URL can never reveal an unrevealed beer (only
        # reached days are written), and keeps a running BEERS_URL season up.
        print(f"Warning: could not check Firestore for a {target.year} list; publishing from BEERS_URL", file=sys.stderr)
    # Validate the list (exactly 24) even when nothing is revealed, so a broken
    # list fails loudly in November instead of on Dec 1.
    beers = load_beers(require_env("BEERS_URL"))
    payload = build_payload(beers, target, resolve_seed(target))
    path = write_revealed(args.out, payload)
    print(f"{run_date.isoformat()}: wrote {path} with {count} revealed day(s)")
    return 0


def main(argv=None):
    try:
        return run(argv)
    except BeerError as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
