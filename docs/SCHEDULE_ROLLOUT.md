# Rolling out the schedule fix mid-season

The new workflow remembers which days were announced in `announced.json` on the
`state` branch. That branch does not exist yet. Until it does, every in-season
run sends nothing and fails (on purpose). So the order is: seed, then merge,
then verify.

## 1. Work out which days were already pushed

The old job pushed the beer for (Chicago date when the run STARTED) + `LEAD_DAYS`,
if that was Dec 1 to 24. Every old run that ended in success sent its push (a
failed send fails the run). From start times only (no logs, no beer names):

```
gh run list -R dsbrenna/beeradvent --workflow daily.yml -L 40 \
  --json startedAt,conclusion,event \
  --jq '.[] | select(.event=="schedule" and .conclusion=="success") | .startedAt' |
python3 -c '
import sys; from datetime import datetime, timedelta; from zoneinfo import ZoneInfo
LEAD = 1  # the LEAD_DAYS that was live on main when those runs happened
for line in sys.stdin:
    t = datetime.fromisoformat(line.strip().replace("Z", "+00:00")).astimezone(ZoneInfo("America/Chicago"))
    d = t.date() + timedelta(days=LEAD)
    if d.month == 12 and d.day <= 24: print(t.isoformat(timespec="minutes"), "pushed day", d.day)
'
```

As of 2026-12-04 (start times read from `gh run list`, not from logs, so this is
inferred, not observed): days 2, 3, 4 and 5 were pushed (runs starting Dec 1
05:30, Dec 2 11:59, Dec 3 15:59 and Dec 4 05:26 Chicago time). Day 1 was never
pushed. Re-run the command right before merging, because the old job keeps
running until the merge. A run that failed may still have sent its push (the
deploy runs after the send); check any failed in-season run by hand.

**Owner decision for day 1:** put 1 in the seed (no push for it, ever) or leave
it out (the first new run sends "Beer Advent Day 1 (late)" ... "(that was N days
ago)"). Leaving out more than 4 days makes the first run send nothing and fail.

## 2. Seed the `state` branch (before merging)

In a fresh clone outside any working copy you use (`git switch --orphan`
empties the working tree):

```
git clone https://github.com/dsbrenna/beeradvent.git /tmp/beeradvent-state
cd /tmp/beeradvent-state
git switch --orphan state
printf '{"announced": {"2026": [1, 2, 3, 4, 5]}}\n' > announced.json   # your list from step 1
git add announced.json
git commit -m "Seed the announcement state with the days the old job already pushed"
git push origin state
```

Pushing this branch triggers nothing: the workflow runs only on schedule and
manual dispatch, and Pages is built by Actions, not from a branch.

## 3. Merge

- Merge when no old-style run is in progress or queued (Actions tab), and
  after the day's old run has finished, so nothing the old job sends is missing
  from the seed. If the old job pushed another day since step 2, add it to
  `announced.json` on `state` first (commit and push again).
- Best before noon Central, so the 1:17 pm start can still wait for 5 pm.
- If `lead-2-days` is merged too, the lead changes at the same moment: at the
  next run every day up to (serving date + 2) is due, so one extra day is pushed
  ("in two days") and revealed. Decide that together; do not seed that day.

## 4. What the first run after the merge does (mid-December)

Say the merge lands Dec 10 at 11 am Central, `LEAD_DAYS = 1`, seed `[1 ... 11]`
(the old job's early run that morning had already pushed and revealed Dec 11).

- The first run to start serves Dec 9's 5 pm: days 1 to 10 are due, all seeded,
  so it sends nothing. The site job publishes days 1 to 10. **Door 11 closes
  again** until 5 pm, because the old job had revealed it early; this is the
  fix working, but people may notice.
- The first run that starts between noon and 5 pm waits. At 5:00 pm it serves
  Dec 10: day 11 is due but already in the seed, so no push; the site reveals
  day 11 again.
- If the seed lacks the current day, that run pushes it (marked late if it is
  more than an hour after its 5 pm).
- Every later run that day finds nothing to send and only redeploys the site.

## 5. Verify after the first runs

- Actions tab: the run has two green jobs, `announce` and `site`. The announce
  log shows `serving YYYY-MM-DD: days due 1-N, not yet announced: none` or
  `Sent: Beer Advent Day N`. Logs show day numbers only.
- State: `git fetch origin state && git show origin/state:announced.json`
  includes the day just sent, and `git log origin/state` has one commit per send.
- Exactly one push arrived on a phone.
- Site, day numbers only:
  `curl -s https://dsbrenna.github.io/beeradvent/revealed.json | python3 -c "import json,sys; print([d['day'] for d in json.load(sys.stdin)['days']])"`
- Optional before 5 pm on day one: "Run workflow" with `dry_run` checked. It does
  not wait; it prints `serving ...: not yet announced: none` (or the would-be
  message for a pending, already-due day) and changes nothing.
- Over the first few days, note the start times of all seven runs and whether
  one waited (`waiting 3h43m for 5 pm Central`).

## 6. Rollback

```
git switch main && git pull
git revert -m 1 <merge commit>    # or: git revert <commit> for a squash or fast-forward merge
git push origin main
```

Then cancel any new-style run that is waiting:
`gh run list -R dsbrenna/beeradvent --workflow daily.yml --status in_progress`
and `gh run cancel <id>`. The old single 23:00 UTC run resumes with its known
problems (late, can skip after midnight, can reveal early). The `state` branch
is harmless and can stay; delete it only if wanted:
`git push origin --delete state`.
