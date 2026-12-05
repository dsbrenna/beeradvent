#!/usr/bin/env python3
"""Restore a Beer Advent backup (from the organizer page) into Firestore.

Usage (emulator; this is what the tests run):
    python3 scripts/restore_backup.py BACKUP.json --emulator 127.0.0.1:8085 --project demo-beeradvent

Usage (real project; owner only, see docs/RUNBOOK.md "Restore from backup"):
    FIRESTORE_TOKEN="$(gcloud auth print-access-token)" \\
        python3 scripts/restore_backup.py BACKUP.json --project <project id> --real

Add --dry-run to print what would be written (counts only, no names) and write nothing.
Add --admins to also restore the admins listed in the file: it prints those uids
and asks you to type yes. Without --admins no admin is ever written, so an edited
backup cannot make anyone an admin.

Before writing anything, every document is checked against the same limits as
firestore.rules (canonical year and day, uid characters, display and beer name
rules, stars 1..5, comment length, no extra fields). One problem anywhere refuses
the whole file and lists every problem. All batches are built and converted
before the first commit, so a bad value cannot leave a half-done restore.

It writes, overwriting documents with the same id: seasons/{year} and every
beer in the backup, members/{uid} {name}, admins/{uid} (only with --admins),
and every review with its original timestamps. It never deletes.
Writes go through the Firestore REST commit endpoint, which bypasses the
security rules: in the emulator with the "owner" token, in the real project
with the owner's own Google login (no service account key).

Not restored (not in the backup): invites (make a new one with
scripts/invite_hash.py), beers that were not revealed when the backup was
taken, Firebase Auth accounts. Standard library only.
"""

import argparse
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

BATCH = 400
TIMEOUT = 30
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}

# ---- limits, the same as firestore.rules ----
NAME_MAX = 40          # nameMaxChars()
BEER_NAME_MAX = 100    # beerNameMaxChars()
COMMENT_MAX = 500      # commentMaxChars()
YEAR_RE = re.compile(r"20[0-9][0-9]")
DAY_RE = re.compile(r"[1-9]|1[0-9]|2[0-4]")
UID_RE = re.compile(r"[A-Za-z0-9_-]{1,128}")
TOP_KEYS = {"format", "version", "exportedAt", "project", "admins", "seasons", "members", "reviews", "notIncluded"}
REVIEW_KEYS = {"year", "day", "uid", "name", "stars", "comment", "created", "updated"}
# Invisible or control characters refused anywhere in a name (validText in the
# rules): Cc, plus these code points and ranges.
_BANNED = [(0x00AD, 0x00AD), (0x061C, 0x061C), (0x180E, 0x180E), (0x200B, 0x200B), (0x200E, 0x200F),
           (0x2028, 0x202E), (0x2060, 0x2064), (0x2066, 0x206F), (0xFEFF, 0xFEFF), (0xFFF9, 0xFFFB)]
# Characters that do not count as visible (besides categories Z*, Cc, Cf).
_NOT_VISIBLE = {0x115F, 0x1160, 0x3164, 0xFFA0}


def utf16_len(text):
    """Length as the rules count it (UTF-16 code units)."""
    return len(text.encode("utf-16-le")) // 2


def valid_text(n, max_len):
    if not isinstance(n, str) or not 1 <= utf16_len(n) <= max_len:
        return False
    visible = False
    for ch in n:
        o = ord(ch)
        cat = unicodedata.category(ch)
        if cat == "Cc" or any(a <= o <= b for a, b in _BANNED):
            return False
        if not (cat.startswith("Z") or cat in ("Cc", "Cf") or o in _NOT_VISIBLE):
            visible = True
    return visible


def canonical(rx, value):
    return isinstance(value, str) and rx.fullmatch(value) is not None


def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def iso_ok(text):
    if text is None:
        return True
    if not isinstance(text, str):
        return False
    try:
        datetime.fromisoformat(text.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def problems(b, strict=True):
    """Every way the backup breaks the rules' limits, as plain lines.
    strict=False skips the type check of member names (value() refuses a
    non-string when the batches are built, before anything is sent)."""
    out = []
    if not isinstance(b, dict):
        return ["the file is not a JSON object"]
    for k in sorted(set(b) - TOP_KEYS):
        out.append(f"unknown top-level field {k!r}")
    seasons = b.get("seasons", {})
    if not isinstance(seasons, dict):
        out.append("seasons is not an object")
        seasons = {}
    for y, s in seasons.items():
        if not canonical(YEAR_RE, y):
            out.append(f"season year {y!r} is not a 20xx year")
        if not isinstance(s, dict) or set(s) - {"updated", "beers"}:
            out.append(f"season {y!r}: only 'updated' and 'beers' are allowed")
            continue
        if not iso_ok(s.get("updated")):
            out.append(f"season {y!r}: updated is not an ISO time")
        beers = s.get("beers", {})
        if not isinstance(beers, dict):
            out.append(f"season {y!r}: beers is not an object")
            continue
        for d, name in beers.items():
            if not canonical(DAY_RE, d):
                out.append(f"season {y!r}: day {d!r} is not 1 to 24")
            if not valid_text(name, BEER_NAME_MAX):
                out.append(f"season {y!r} day {d!r}: beer name is empty, over {BEER_NAME_MAX} characters, or has hidden characters")
    members = b.get("members", {})
    if not isinstance(members, dict):
        out.append("members is not an object")
        members = {}
    for uid, m in members.items():
        if not canonical(UID_RE, uid):
            out.append(f"member id {uid!r} has characters a uid cannot have")
        if not isinstance(m, dict) or set(m) != {"name"}:
            out.append(f"member {uid!r}: exactly one field 'name' is allowed")
            continue
        name = m["name"]
        if (strict or isinstance(name, str)) and not valid_text(name, NAME_MAX):
            out.append(f"member {uid!r}: display name breaks the name rules")
    admins = b.get("admins", [])
    if not isinstance(admins, list):
        out.append("admins is not a list")
        admins = []
    for uid in admins:
        if not canonical(UID_RE, uid):
            out.append(f"admin id {uid!r} has characters a uid cannot have")
    reviews = b.get("reviews", [])
    if not isinstance(reviews, list):
        out.append("reviews is not a list")
        reviews = []
    for i, r in enumerate(reviews, 1):
        where = f"review {i}"
        if not isinstance(r, dict) or set(r) != REVIEW_KEYS:
            out.append(f"{where}: needs exactly the fields {sorted(REVIEW_KEYS)}")
            continue
        if not is_int(r["year"]) or not canonical(YEAR_RE, str(r["year"])):
            out.append(f"{where}: year is not a 20xx year")
        if not is_int(r["day"]) or not 1 <= r["day"] <= 24:
            out.append(f"{where}: day is not 1 to 24")
        if not canonical(UID_RE, r["uid"]):
            out.append(f"{where}: uid has characters a uid cannot have")
        if not valid_text(r["name"], NAME_MAX):
            out.append(f"{where}: display name breaks the name rules")
        if not is_int(r["stars"]) or not 1 <= r["stars"] <= 5:
            out.append(f"{where}: stars are not a whole number 1 to 5")
        if not isinstance(r["comment"], str) or utf16_len(r["comment"]) > COMMENT_MAX:
            out.append(f"{where}: comment is not text of at most {COMMENT_MAX} characters")
        if not iso_ok(r["created"]) or not iso_ok(r["updated"]):
            out.append(f"{where}: created or updated is not an ISO time")
    return out


class RestoreError(Exception):
    pass


def value(v):
    """Python value to a Firestore REST value."""
    if isinstance(v, bool):
        return {"booleanValue": v}
    if isinstance(v, int):
        return {"integerValue": str(v)}
    if isinstance(v, str):
        return {"stringValue": v}
    if isinstance(v, datetime):
        return {"timestampValue": v.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")}
    raise RestoreError(f"unsupported value {v!r}")


def ts(text):
    """ISO time from the backup, or now if missing."""
    if not text:
        return datetime.now(timezone.utc)
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def check_backup(b):
    if not isinstance(b, dict) or b.get("format") != "beeradvent-backup" or b.get("version") != 1:
        raise RestoreError("not a Beer Advent backup (format beeradvent-backup, version 1)")
    for key in ("seasons", "members", "reviews"):
        if key not in b:
            raise RestoreError(f"backup has no {key}")


def documents(b, admins=False):
    """(path, fields) for every document to write, in order. Refuses the whole
    backup if anything breaks the rules' limits. Admins only when asked."""
    found = problems(b, strict=False)
    if found:
        raise RestoreError("the backup was refused, nothing was written:\n  " + "\n  ".join(found))
    out = []
    for year_s, s in sorted(b["seasons"].items()):
        year = int(year_s)
        out.append((f"seasons/{year}", {"year": year, "days": 24, "updated": ts(s.get("updated"))}))
        for day_s, name in sorted(s.get("beers", {}).items(), key=lambda kv: int(kv[0])):
            day = int(day_s)
            if not 1 <= day <= 24:
                raise RestoreError(f"bad day {day_s} in {year}")
            out.append((f"seasons/{year}/beers/{day}", {"year": year, "day": day, "name": name}))
    for uid, m in sorted(b["members"].items()):
        out.append((f"members/{uid}", {"name": m["name"]}))
    if admins:
        for uid in b.get("admins", []):
            out.append((f"admins/{uid}", {"note": "restored from backup"}))
    for r in b["reviews"]:
        y, d, uid = int(r["year"]), int(r["day"]), r["uid"]
        out.append((f"years/{y}/days/{d}/reviews/{uid}", {
            "uid": uid, "name": r["name"], "year": y, "day": d, "stars": int(r["stars"]),
            "comment": r.get("comment") or "", "created": ts(r.get("created")), "updated": ts(r.get("updated")),
        }))
    for path, _ in out:
        if any(seg in ("", ".", "..") for seg in path.split("/")):
            raise RestoreError(f"bad document path {path!r}")
    return out


def commit_url(base, project):
    return f"{base.rstrip('/')}/v1/projects/{urllib.parse.quote(project)}/databases/(default)/documents:commit"


def bodies(project, docs):
    """Every commit body, fully converted, before anything is sent."""
    root = f"projects/{project}/databases/(default)/documents"
    out = []
    for i in range(0, len(docs), BATCH):
        chunk = docs[i:i + BATCH]
        out.append({"writes": [{"update": {"name": f"{root}/{p}", "fields": {k: value(v) for k, v in f.items()}}} for p, f in chunk]})
    return out


def commit(base, project, token, docs, opener=None, real=False):
    opener = opener or urllib.request.urlopen
    prepared = bodies(project, docs)  # raises before the first request if any value is bad
    total = 0
    for body in prepared:
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {token}"}
        if real:
            headers["x-goog-user-project"] = project
        req = urllib.request.Request(commit_url(base, project), data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
        try:
            with opener(req, timeout=TIMEOUT) as resp:
                resp.read()
        except urllib.error.HTTPError as e:
            raise RestoreError(f"commit refused: HTTP {e.code} after {total} documents") from e
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise RestoreError(f"could not reach Firestore after {total} documents: {e}") from e
        total += len(body["writes"])
    return total


def target(args):
    """(base url, token, real) after the safety checks."""
    if args.emulator and args.real:
        raise RestoreError("use either --emulator or --real, not both")
    if args.emulator:
        base = f"http://{args.emulator}"
        try:
            u = urllib.parse.urlsplit(base)
            port = u.port
        except ValueError as e:
            raise RestoreError("--emulator must be a local host:port") from e
        if u.username is not None or u.password is not None or "@" in args.emulator:
            raise RestoreError("--emulator must be a local host:port (no user info)")
        if u.hostname not in LOCAL_HOSTS or port is None or u.path or u.query or u.fragment:
            raise RestoreError("--emulator must be a local host:port")
        if not args.project.startswith("demo-"):
            raise RestoreError("emulator restores use a demo- project id")
        return base, "owner", False
    if not args.real:
        raise RestoreError("say where to restore: --emulator HOST:PORT, or --real for the real project")
    token = os.environ.get("FIRESTORE_TOKEN", "").strip()
    if not token:
        raise RestoreError("--real needs FIRESTORE_TOKEN (from: gcloud auth print-access-token)")
    return "https://firestore.googleapis.com", token, True


def run(argv=None, opener=None):
    p = argparse.ArgumentParser(description="Restore a Beer Advent backup into Firestore")
    p.add_argument("backup")
    p.add_argument("--project", required=True)
    p.add_argument("--emulator", help="HOST:PORT of the Firestore emulator")
    p.add_argument("--real", action="store_true", help="write to the real project (owner only)")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--admins", action="store_true", help="also restore the admins listed in the file (asks to confirm)")
    args = p.parse_args(argv)
    with open(args.backup, encoding="utf-8") as f:
        b = json.load(f)
    check_backup(b)
    found = problems(b, strict=True)
    if found:
        raise RestoreError("the backup was refused, nothing was written:\n  " + "\n  ".join(found))
    if args.admins and b.get("admins"):
        print("These uids would become admins (can load lists, delete reviews, take backups):")
        for uid in b["admins"]:
            print(f"  {uid}")
        if not args.dry_run:
            answer = input("Type yes to restore them as admins: ").strip().lower()
            if answer != "yes":
                raise RestoreError("admins not confirmed, nothing was written")
    docs = documents(b, admins=args.admins)
    kinds = {}
    for path, _ in docs:
        k = "beers" if "/beers/" in path else "reviews" if path.startswith("years/") else path.split("/")[0]
        kinds[k] = kinds.get(k, 0) + 1
    summary = ", ".join(f"{n} {k}" for k, n in sorted(kinds.items()))
    if args.dry_run:
        print(f"[dry-run] would write {len(docs)} documents: {summary}")
        return 0
    base, token, real = target(args)
    n = commit(base, args.project, token, docs, opener=opener, real=real)
    print(f"Restored {n} documents into {args.project}: {summary}")
    return 0


def main(argv=None):
    try:
        return run(argv)
    except (RestoreError, OSError, ValueError, KeyError, EOFError) as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
