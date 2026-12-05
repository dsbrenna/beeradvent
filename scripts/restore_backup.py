#!/usr/bin/env python3
"""Restore a Beer Advent backup (from the organizer page) into Firestore.

Usage (emulator; this is what the tests run):
    python3 scripts/restore_backup.py BACKUP.json --emulator 127.0.0.1:8085 --project demo-beeradvent

Usage (real project; owner only, see docs/RUNBOOK.md "Restore from backup"):
    FIRESTORE_TOKEN="$(gcloud auth print-access-token)" \\
        python3 scripts/restore_backup.py BACKUP.json --project <project id> --real

Add --dry-run to print what would be written (counts only, no names) and write nothing.

It writes, overwriting documents with the same id: seasons/{year} and every
beer in the backup, members/{uid} {name}, admins/{uid} for the uids listed in
the backup, and every review with its original timestamps. It never deletes.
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
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

BATCH = 400
TIMEOUT = 30
LOCAL_HOSTS = {"127.0.0.1", "localhost", "[::1]"}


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


def documents(b):
    """(path, fields) for every document to write, in order."""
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


def commit(base, project, token, docs, opener=None, real=False):
    opener = opener or urllib.request.urlopen
    root = f"projects/{project}/databases/(default)/documents"
    total = 0
    for i in range(0, len(docs), BATCH):
        chunk = docs[i:i + BATCH]
        body = {"writes": [{"update": {"name": f"{root}/{p}", "fields": {k: value(v) for k, v in f.items()}}} for p, f in chunk]}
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
        total += len(chunk)
    return total


def target(args):
    """(base url, token, real) after the safety checks."""
    if args.emulator and args.real:
        raise RestoreError("use either --emulator or --real, not both")
    if args.emulator:
        host = args.emulator.rsplit(":", 1)[0]
        if host not in LOCAL_HOSTS:
            raise RestoreError("--emulator must be a local host:port")
        if not args.project.startswith("demo-"):
            raise RestoreError("emulator restores use a demo- project id")
        return f"http://{args.emulator}", "owner", False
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
    args = p.parse_args(argv)
    with open(args.backup, encoding="utf-8") as f:
        b = json.load(f)
    check_backup(b)
    docs = documents(b)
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
    except (RestoreError, OSError, ValueError, KeyError) as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
