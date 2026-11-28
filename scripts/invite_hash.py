#!/usr/bin/env python3
"""Print the invite document id for the group passcode (for the reviews feature).

Usage:
    python3 scripts/invite_hash.py
        Prompts for the passcode twice without echoing it, then prints the hash.
    printf '%s\\n' "$PASSCODE" | python3 scripts/invite_hash.py
        Reads one line from stdin (used by the tests; avoid in a shared shell history).
        For a weak passcode, a second stdin line "y" confirms printing anyway.

Use 4 or more random words (for example from a dice word list). Anyone on the
internet can try passcodes against the server with no lockout, so a short or
guessable passcode will eventually be found. Weak passcodes (fewer than 4 words
or fewer than 16 characters) get a warning and need confirmation.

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


MIN_WORDS = 4
MIN_CHARS = 16
WARNING = (
    "Warning: this passcode is weak (fewer than 4 words or fewer than 16 characters).\n"
    "Anyone can guess passcodes against the server with no lockout, so use 4 or more random words."
)


def is_weak(passcode):
    n = normalize(passcode)
    return len(n.split()) < MIN_WORDS or len(n) < MIN_CHARS


def confirm_weak(interactive):
    print(WARNING, file=sys.stderr)
    if interactive:
        answer = input("Print the hash anyway? Type y to continue: ")
    else:
        answer = sys.stdin.readline()
    return answer.strip().lower() in ("y", "yes")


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
    if is_weak(passcode) and not confirm_weak(sys.stdin.isatty()):
        print("Not printed. Choose a longer passcode and run this again.", file=sys.stderr)
        return 1
    print(invite_hash(passcode))
    return 0


if __name__ == "__main__":
    sys.exit(main())
