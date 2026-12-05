"""Memory of which advent days have already been announced.

The state is one small JSON file, announced.json, on a dedicated orphan branch
named `state` in this repo:

    {"announced": {"2026": [1, 2, 3]}}

It holds day numbers only, never beer names, because the branch is public.
The workflow checks the branch out into a directory (with the job's
GITHUB_TOKEN, contents: write) and GitStateStore commits and pushes one update
per successful send. See CLAUDE.md for why this was chosen over the
alternatives.

Failure policy:
- Read failure (branch, file, or JSON missing or broken): raise StateError.
  The caller sends nothing and exits non-zero. A missing file is NOT treated as
  "nothing announced yet", because that would re-announce the whole season.
- Write failure after a successful send: raise StateError. The caller stops and
  exits non-zero. The next run will send that day again (a possible duplicate
  is preferred over a silent skip).
"""

import json
import os
import subprocess
import time

FILENAME = "announced.json"
BRANCH = "state"
GIT_TIMEOUT = 60
PUSH_ATTEMPTS = 3
PUSH_BACKOFF_SECONDS = (5, 20)
BOT_NAME = "github-actions[bot]"
BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com"


class StateError(Exception):
    """The announcement state could not be read or written."""


def parse_state(text):
    """Parse announced.json text into {year: set(days)}. Raise StateError if malformed."""
    try:
        data = json.loads(text)
    except ValueError as e:
        raise StateError(f"{FILENAME} is not valid JSON: {e}") from e
    announced = data.get("announced") if isinstance(data, dict) else None
    if not isinstance(announced, dict):
        raise StateError(f'{FILENAME} must look like {{"announced": {{"2026": [1, 2]}}}}')
    result = {}
    for year, days in announced.items():
        if not str(year).isdigit() or not isinstance(days, list):
            raise StateError(f"{FILENAME}: bad entry for year {year!r}")
        if not all(isinstance(d, int) and not isinstance(d, bool) for d in days):
            raise StateError(f"{FILENAME}: days for {year} must be whole numbers")
        result[int(year)] = set(days)
    return result


def format_state(state):
    """Serialize {year: set(days)} to stable, sorted JSON text."""
    data = {"announced": {str(y): sorted(state[y]) for y in sorted(state)}}
    return json.dumps(data, indent=2) + "\n"


class GitStateStore:
    """announced.json in a git checkout of the `state` branch, pushed to origin."""

    def __init__(self, directory, sleep=time.sleep):
        self.directory = directory
        self.path = os.path.join(directory, FILENAME)
        self._sleep = sleep

    def _git(self, *args):
        cmd = ["git", "-c", f"user.name={BOT_NAME}", "-c", f"user.email={BOT_EMAIL}",
               "-C", self.directory, *args]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=GIT_TIMEOUT)
        except (OSError, subprocess.TimeoutExpired) as e:
            raise StateError(f"git {args[0]} failed: {e}") from e
        if proc.returncode != 0:
            # git output here is about the state branch only (no secrets, no beer names).
            detail = (proc.stderr or proc.stdout).strip().splitlines()
            raise StateError(f"git {args[0]} failed: {detail[-1] if detail else proc.returncode}")
        return proc.stdout

    def refresh(self):
        """Make the checkout match origin/state exactly, so reads see other runs' writes."""
        if not os.path.isdir(os.path.join(self.directory, ".git")):
            raise StateError(f"no checkout of the {BRANCH!r} branch at {self.directory}")
        self._git("fetch", "--quiet", "origin", BRANCH)
        self._git("reset", "--quiet", "--hard", "FETCH_HEAD")

    def read(self):
        """Return {year: set(days)} from the checkout. Raise StateError if missing or broken."""
        try:
            with open(self.path, encoding="utf-8") as f:
                text = f.read()
        except OSError as e:
            raise StateError(f"cannot read {FILENAME} from the {BRANCH!r} branch: {e}") from e
        return parse_state(text)

    def record(self, year, day):
        """Add day to year, commit, and push. Raise StateError if it cannot be pushed."""
        state = self.read()
        if day in state.get(year, set()):
            return
        state.setdefault(year, set()).add(day)
        tmp = self.path + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(format_state(state))
            os.replace(tmp, self.path)
        except OSError as e:
            raise StateError(f"cannot write {FILENAME}: {e}") from e
        self._git("add", FILENAME)
        self._git("commit", "--quiet", "-m", f"Record Dec {day} {year} as announced")
        last = None
        for attempt in range(PUSH_ATTEMPTS):
            try:
                self._git("push", "--quiet", "origin", f"HEAD:{BRANCH}")
                return
            except StateError as e:
                last = e
                # A rejected (non-fast-forward) push means someone else wrote the
                # state at the same time. Do not merge blindly; stop and be loud.
                if "rejected" in str(e) or "non-fast-forward" in str(e) or "fetch first" in str(e):
                    break
                if attempt < len(PUSH_BACKOFF_SECONDS):
                    self._sleep(PUSH_BACKOFF_SECONDS[attempt])
        raise StateError(f"could not push the {BRANCH!r} branch: {last}")
