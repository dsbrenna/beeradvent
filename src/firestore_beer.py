#!/usr/bin/env python3
"""Announce the just-revealed beer for a year whose list lives in Firestore.

Usage:
    FIREBASE_PROJECT=<project id> NTFY_TOPIC=<topic> python3 src/firestore_beer.py [--dry-run] [--now ISO]

For years whose list was loaded on the organizer page, there is no BEERS_URL:
the beer docs are public once revealed (firestore.rules), so this reads the
most recently revealed beer through Firestore's public REST endpoint with no
credentials, and sends it with the same ntfy code as send_beer.py.

Exit 0 with a note and no push when the year has no Firestore list (the
season still runs from BEERS_URL / revealed.json) or nothing was revealed in
the last 24 hours. Exit 1 when the beer should be readable but is not.

Env: FIREBASE_PROJECT (required), NTFY_TOPIC (required unless --dry-run
prints only), NTFY_SERVER (optional), FIRESTORE_BASE (optional, tests only:
the Firestore emulator, e.g. http://127.0.0.1:8085).
"""

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone

from send_beer import DAYS, LEAD_DAYS, BeerError, announcement, deliver, require_env

DEFAULT_BASE = "https://firestore.googleapis.com"
CONFIG_JS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "site", "firebase-config.js")
TIMEOUT = 20
REVEAL_HOUR_UTC = 23  # same as revealAt() in site/season.js and firestore.rules


class NotRevealed(BeerError):
    """The server refused the read: the reveal time has not come."""


def latest_reveal(now):
    """(year, day) of the newest beer whose reveal time has passed at `now`
    (an aware UTC datetime), or None if no December beer was revealed in the
    last 24 hours. Beer for Dec D is revealed at 23:00 UTC on Dec D - LEAD_DAYS.
    Uses UTC, so a run that starts late (even after midnight Central) still
    announces the beer of the reveal it missed, not the next one."""
    now = now.astimezone(timezone.utc)
    reveal_date = now.date() if now.hour >= REVEAL_HOUR_UTC else now.date() - timedelta(days=1)
    target = reveal_date + timedelta(days=LEAD_DAYS)
    if target.month == 12 and 1 <= target.day <= DAYS:
        return target.year, target.day
    return None


def beer_url(base, project, year, day):
    path = f"projects/{project}/databases/(default)/documents/seasons/{year}/beers/{day}"
    return f"{base.rstrip('/')}/v1/{urllib.parse.quote(path, safe='/()')}"


def season_url(base, project, year):
    path = f"projects/{project}/databases/(default)/documents/seasons/{year}"
    return f"{base.rstrip('/')}/v1/{urllib.parse.quote(path, safe='/()')}"


def get_json(url, opener=None):
    """GET a Firestore REST document. Returns the parsed JSON, None for 404.
    Raises NotRevealed for 403 and BeerError for anything else."""
    opener = opener or urllib.request.urlopen  # looked up at call time, so tests can patch it
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    try:
        with opener(req, timeout=TIMEOUT) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        if e.code == 403:
            raise NotRevealed("Firestore refused the read (not revealed yet, or rules changed)") from e
        raise BeerError(f"Firestore returned HTTP {e.code}") from e
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
        raise BeerError(f"Could not read from Firestore: {e}") from e


def configured_project():
    """The Firebase project to check: FIREBASE_PROJECT; else, only inside GitHub
    Actions (GITHUB_ACTIONS=true), the projectId in site/firebase-config.js
    (public by design); else None, which means "off" (no check, behave as before
    v2). So a local run or a test never reaches the real project by accident."""
    env = os.environ.get("FIREBASE_PROJECT", "").strip()
    if env:
        return env
    if os.environ.get("GITHUB_ACTIONS", "").strip().lower() != "true":
        return None
    try:
        with open(CONFIG_JS, encoding="utf-8") as f:
            m = re.search(r'projectId:\s*"([^"]+)"', f.read())
    except OSError:
        return None
    if not m or "PASTE_" in m.group(1):
        return None
    return m.group(1)


def season_status(year, project=None, base=None, opener=None):
    """Does `year` have a Firestore list (seasons/{year})? One unauthenticated
    REST read. Returns "firestore" (yes), "none" (no), "unknown" (the check
    could not be completed) or "off" (no Firebase project configured)."""
    project = project or configured_project()
    if not project:
        return "off"
    base = base or os.environ.get("FIRESTORE_BASE", "").strip() or DEFAULT_BASE
    try:
        doc = get_json(season_url(base, project, year), opener)
    except BeerError:
        return "unknown"
    return "none" if doc is None else "firestore"


def fetch_revealed_beer(project, year, day, base=DEFAULT_BASE, opener=None):
    """The revealed beer name for Dec `day` of `year`, or None when the year has
    no Firestore list. Raises NotRevealed if the server refuses (too early) and
    BeerError if the list exists but this day's beer is missing or malformed."""
    if get_json(season_url(base, project, year), opener) is None:
        return None
    doc = get_json(beer_url(base, project, year, day), opener)
    if doc is None:
        raise BeerError(f"The {year} list has no beer for Dec {day}")
    try:
        name = doc["fields"]["name"]["stringValue"]
    except (KeyError, TypeError) as e:
        raise BeerError(f"The beer for Dec {day} has no name field") from e
    if not isinstance(name, str) or not name.strip():
        raise BeerError(f"The beer for Dec {day} has an empty name")
    return name


def run(argv=None, opener=None):
    parser = argparse.ArgumentParser(description="Announce the just-revealed beer from Firestore")
    parser.add_argument("--dry-run", action="store_true", help="print, do not POST")
    parser.add_argument("--now", help="pretend it is this UTC time (ISO, for testing)")
    args = parser.parse_args(argv)
    now = datetime.fromisoformat(args.now) if args.now else datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    project = require_env("FIREBASE_PROJECT")
    base = os.environ.get("FIRESTORE_BASE", "").strip() or DEFAULT_BASE
    which = latest_reveal(now)
    if which is None:
        print(f"{now.isoformat()}: nothing revealed in the last 24 hours")
        return 0
    year, day = which
    name = fetch_revealed_beer(project, year, day, base=base, opener=opener)
    if name is None:
        print(f"{year} has no Firestore list; nothing to announce from Firestore")
        return 0
    deliver(f"Beer Advent Day {day}", announcement(day, name), args.dry_run)
    return 0


def main(argv=None):
    try:
        return run(argv)
    except BeerError as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
