#!/usr/bin/env python3
"""Beer advent calendar notifier.

Usage:
    BEERS_URL=beers.example.txt NTFY_TOPIC=mytopic python3 src/send_beer.py [--dry-run]
        [--date YYYY-MM-DD] [--show-schedule] [--test-message]

Env: NTFY_TOPIC, BEERS_URL (required); NTFY_SERVER, SEED, BEER_ORDER (optional).
BEER_ORDER=listed uses the list order as given (line 1 = Dec 1) instead of shuffling.
"""

import argparse
import os
import random
import re
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

DAYS = 24
# Each beer is revealed this many days before the day it is for, so the 5pm run
# on Nov 29 announces the Dec 1 beer and the run on Dec 22 announces Dec 24.
# Two days ("revealed 2 days in advance to allow for fridging"); see CLAUDE.md.
LEAD_DAYS = 2
DEFAULT_SERVER = "https://ntfy.sh"
TIMEZONE = "America/Chicago"
TIMEOUT = 20
HEADER_WORDS = {"beer", "beers", "name"}
TEST_BODY = "Beer Advent test: notifications are working"


class BeerError(Exception):
    """A user-facing error that should end the run with a non-zero exit."""


def read_source(source):
    """Return the text at an http(s) URL, file:// URL, or local path."""
    parsed = urllib.parse.urlparse(source)
    try:
        if parsed.scheme in ("http", "https"):
            with urllib.request.urlopen(source, timeout=TIMEOUT) as resp:
                return resp.read().decode("utf-8-sig")
        if parsed.scheme == "file":
            path = urllib.request.url2pathname(parsed.path)
        else:
            path = source
        with open(path, encoding="utf-8-sig") as f:
            return f.read()
    except urllib.error.HTTPError as e:
        raise BeerError(f"Could not fetch beer list: HTTP {e.code} from {source}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise BeerError(f"Could not read beer list from {source}: {e}") from e


# ---- list parsing: the same rules as parseList() in site/season.js ----
# One beer per physical line. Line ends are CRLF, LF or a lone CR. A leading
# BOM on the text is dropped. Each line's first CSV field is taken (Python csv
# quoting: a field that starts with a double quote runs to the closing quote,
# "" is a literal quote, anything after the closing quote up to the next comma
# is kept). A quote is never continued onto the next line: an unterminated
# quote is reported by unterminated_quote_lines() and refused by load_beers().
# The field is then trimmed of control characters, space separators, U+2028,
# U+2029 and U+FEFF at both ends. Blank results and lines starting with # are
# skipped; a first line of beer, beers or name is a header.
# tests/fixtures/parse_cases.json holds inputs and the expected output, read by
# both tests/test_parse_parity.py and tests/js/season.test.mjs.


def _trimmable(ch):
    return unicodedata.category(ch) in ("Cc", "Zs") or ch in (chr(0x2028), chr(0x2029), chr(0xFEFF))


def _trim(cell):
    start, end = 0, len(cell)
    while start < end and _trimmable(cell[start]):
        start += 1
    while end > start and _trimmable(cell[end - 1]):
        end -= 1
    return cell[start:end]


def _first_field(line):
    """(first CSV field, quote_closed) for one physical line."""
    if not line.startswith('"'):
        i = line.find(",")
        return (line if i < 0 else line[:i]), True
    out = []
    i = 1
    while i < len(line):
        c = line[i]
        if c == '"':
            if line[i + 1:i + 2] == '"':
                out.append('"')
                i += 2
                continue
            rest = line[i + 1:]
            j = rest.find(",")
            return "".join(out) + (rest if j < 0 else rest[:j]), True
        out.append(c)
        i += 1
    return "".join(out), False


def _lines(text):
    if text.startswith(chr(0xFEFF)):
        text = text[1:]
    return re.split(r"\r\n|\r|\n", text)


def _parse(text):
    """[(line number, cell, quote_closed)] for every beer line."""
    found = []
    for n, line in enumerate(_lines(text), 1):
        if line == "":
            continue
        field, closed = _first_field(line)
        cell = _trim(field)
        if not cell or cell.startswith("#"):
            continue
        if not found and cell.lower() in HEADER_WORDS:
            continue
        found.append((n, cell, closed))
    return found


def parse_beers(text):
    """Plain text (one per line) or CSV (first column) into a clean list."""
    return [cell for _, cell, _ in _parse(text)]


def unterminated_quote_lines(text):
    """Line numbers of beer lines whose opening double quote never closes."""
    return [n for n, _, closed in _parse(text) if not closed]


def load_beers(source):
    text = read_source(source)
    open_quotes = unterminated_quote_lines(text)
    if open_quotes:
        lines = ", ".join(str(n) for n in open_quotes)
        raise BeerError(f"Line {lines} of the beer list starts with a double quote that is never closed on the same line")
    beers = parse_beers(text)
    if len(beers) != DAYS:
        raise BeerError(f"Expected exactly {DAYS} beers, found {len(beers)} in {source}")
    return beers


def permutation(seed):
    """Permutation of row indices 0..23. Day N gets row perm[N-1]."""
    perm = list(range(DAYS))
    # BEER_ORDER=listed means the list is already in the wanted order
    # (line 1 is Dec 1), so no shuffle is applied.
    if os.environ.get("BEER_ORDER", "shuffle").strip().lower() != "listed":
        random.Random(seed).shuffle(perm)
    return perm


def beer_for_day(beers, day, seed):
    return beers[permutation(seed)[day - 1]]


def resolve_seed(target):
    raw = os.environ.get("SEED", "").strip()
    if not raw:
        return target.year
    # Numeric seeds become ints so SEED=<year> matches the default seed for that year.
    return int(raw) if raw.lstrip("-").isdigit() else raw


def advent_day(target):
    """Return 1..24 if target is Dec 1 to Dec 24, else None."""
    if target.month == 12 and 1 <= target.day <= DAYS:
        return target.day
    return None


def reveal_date(run_date):
    """The calendar date whose beer is revealed by the run on run_date."""
    return run_date + timedelta(days=LEAD_DAYS)


def lead_words(lead=None):
    """How far ahead the announced beer is, in words for the push message."""
    lead = LEAD_DAYS if lead is None else lead
    return {0: "today", 1: "tomorrow", 2: "in two days"}.get(lead, f"in {lead} days")


def announcement(day, beer):
    """Push message body for the beer of Dec `day`."""
    return f"Beer for Dec {day} ({lead_words()}): {beer}"


def firestore_status(year):
    """Whether `year` has a Firestore list; see firestore_beer.season_status.
    Imported here lazily (firestore_beer imports this module)."""
    import firestore_beer
    return firestore_beer.season_status(year)


def stand_down(year):
    """True when `year` has a Firestore list, so nothing may be announced or
    published from BEERS_URL for it (a stale list there would show or push the
    wrong names). For callers such as the daily job on branch schedule-fix."""
    return firestore_status(year) == "firestore"


def today_chicago():
    return datetime.now(ZoneInfo(TIMEZONE)).date()


def build_request(server, topic, title, body):
    url = f"{server.rstrip('/')}/{urllib.parse.quote(topic, safe='')}"
    headers = {"Title": title, "Tags": "beer"}
    return urllib.request.Request(url, data=body.encode("utf-8"), headers=headers, method="POST")


def send(req):
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            status = resp.status
    except urllib.error.HTTPError as e:
        raise BeerError(f"ntfy rejected the push: HTTP {e.code}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise BeerError(f"Could not reach ntfy: {e}") from e
    if not 200 <= status < 300:
        raise BeerError(f"ntfy returned unexpected status {status}")
    return status


def require_env(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise BeerError(f"Missing required environment variable {name}")
    return value


def deliver(title, body, dry_run):
    server = os.environ.get("NTFY_SERVER", "").strip() or DEFAULT_SERVER
    topic = require_env("NTFY_TOPIC")
    if dry_run:
        print(f"[dry-run] Would POST to {server.rstrip('/')}/<NTFY_TOPIC>")
        print(f"[dry-run] Title: {title}")
        print(f"[dry-run] Body: {body}")
        return
    send(build_request(server, topic, title, body))
    print(f"Sent: {title}: {body}")


def parse_date(value):
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"invalid date {value!r}, expected YYYY-MM-DD")


def run(argv=None):
    parser = argparse.ArgumentParser(description="Beer advent calendar notifier")
    parser.add_argument("--dry-run", action="store_true", help="print, do not POST")
    parser.add_argument("--date", type=parse_date, help="target date YYYY-MM-DD (default: today in Chicago)")
    parser.add_argument("--show-schedule", action="store_true", help="print all 24 days (spoilers)")
    parser.add_argument("--test-message", action="store_true", help="send a test push regardless of date")
    args = parser.parse_args(argv)

    if args.test_message:
        deliver("Beer Advent test", TEST_BODY, args.dry_run)
        return 0

    run_date = args.date or today_chicago()
    target = reveal_date(run_date)
    seed = resolve_seed(target)

    if args.show_schedule:
        beers = load_beers(require_env("BEERS_URL"))
        perm = permutation(seed)
        print(f"Schedule (seed {seed}):")
        for n in range(1, DAYS + 1):
            print(f"Dec {n:2d}: {beers[perm[n - 1]]}")
        return 0

    day = advent_day(target)
    if day is None:
        print(f"{run_date.isoformat()}: nothing to send (reveal date {target.isoformat()} is outside Dec 1 to 24)")
        return 0

    # A year with a Firestore list is announced by src/firestore_beer.py, never
    # from BEERS_URL. If the check cannot be completed, BEERS_URL is used as
    # before (so a running BEERS_URL season keeps its push); with BEERS_URL
    # removed (the runbook step for Firestore years) nothing is sent.
    status = firestore_status(target.year)
    if status == "firestore":
        print(f"{target.year} has a Firestore list; nothing is sent from BEERS_URL")
        return 0
    if status == "unknown":
        if not os.environ.get("BEERS_URL", "").strip():
            raise BeerError(f"Could not check Firestore for a {target.year} list and BEERS_URL is not set; nothing was sent")
        print(f"Warning: could not check Firestore for a {target.year} list; using BEERS_URL", file=sys.stderr)
    beers = load_beers(require_env("BEERS_URL"))
    beer = beer_for_day(beers, day, seed)
    deliver(f"Beer Advent Day {day}", announcement(day, beer), args.dry_run)
    return 0


def main(argv=None):
    try:
        return run(argv)
    except BeerError as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
