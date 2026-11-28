#!/usr/bin/env python3
"""Print the invite document id for the group passcode (for the reviews feature).

Usage:
    python3 scripts/invite_hash.py
        Prompts for the passcode twice without echoing it, then prints the hash.
    printf '%s\\n' "$PASSCODE" | python3 scripts/invite_hash.py
        Reads one line from stdin (used by the tests; avoid in a shared shell history).

In the Firebase console, create a document in the `invites` collection whose
document id is the printed hash. The document's fields do not matter (add one,
for example `note: "2026 group"`). The passcode itself is never stored anywhere.

Normalization must match inviteHash() in site/reviews.js: strip surrounding
whitespace, lowercase, UTF-8, SHA-256, lowercase hex.
"""

import getpass
import hashlib
import sys


def normalize(passcode):
    return passcode.strip().lower()


def invite_hash(passcode):
    return hashlib.sha256(normalize(passcode).encode("utf-8")).hexdigest()


def main():
    if sys.stdin.isatty():
        first = getpass.getpass("Group passcode: ")
        second = getpass.getpass("Again: ")
        if first != second:
            print("Error: the two entries differ.", file=sys.stderr)
            return 1
        passcode = first
    else:
        passcode = sys.stdin.readline().rstrip("\n")
    if not normalize(passcode):
        print("Error: empty passcode.", file=sys.stderr)
        return 1
    print(invite_hash(passcode))
    return 0


if __name__ == "__main__":
    sys.exit(main())
