Tier 1: Prototype / experiment (fun project)

# Beer Advent

A beer advent calendar. 24 beers are shuffled once for the year, and one is
revealed for each day from Dec 1 to Dec 24. Each beer is revealed one day ahead,
at about 5:00 pm Central the evening before (Dec 1's beer on Nov 30, Dec 24's on
Dec 23).

- **Web app:** https://dsbrenna.github.io/beeradvent/ (open on a phone, then Add to
  Home Screen for an app icon).
- **Push alert:** the same daily job sends a push through [ntfy](https://ntfy.sh)
  to anyone subscribed to the private topic.

## How it works

One scheduled GitHub Action (`.github/workflows/daily.yml`, several start times a
day, see Schedule below). Each run waits for 5:00 pm Central, then:

1. `src/send_beer.py` reads the list, picks tomorrow's beer, and posts it to ntfy.
2. `src/publish.py` writes `revealed.json` containing only the days up to
   tomorrow, and the job deploys `site/` plus that file to GitHub Pages.

The full list is NOT in this repo. It lives at a private URL stored in the
`BEERS_URL` repository secret, so nobody can peek ahead from the public code or
site. The daily job runs with `BEER_ORDER=listed`, so the list is used in the
order given: line 1 is Dec 1, line 24 is Dec 24. Without that setting the list
is shuffled with a seed based on the year.

## Schedule (why there are seven start times)

GitHub starts scheduled runs late, often by 3 to 7 hours and sometimes by 12 to
23 hours. So the workflow has seven start times in November and December (one,
23:00 UTC, the rest of the year), and every run does the same idempotent thing:

1. **Wait** (`src/daily.py wait`): if an announcement is due at 5:00 pm Central
   today and that is at most 5 hours away, sleep until 5:00 pm. Otherwise go on
   at once.
2. **Announce** (`src/daily.py announce`): the run serves the most recent
   5:00 pm Central that has passed (a run at 1 am serves the previous evening,
   a run at 3 pm serves yesterday). Every beer whose 5 pm has passed and that is
   not recorded as announced is sent, oldest first, and recorded right after its
   send succeeds. If more than 4 are pending, nothing is sent and the run fails
   (that means the state is missing or was reset).
3. **Site** (separate job): `src/publish.py --date <serving date>` and a Pages
   deploy, retried up to 3 times. Because the serving date never runs ahead of
   the clock, a run before 5 pm cannot reveal early.

Exactly-once memory is `announced.json` on the orphan branch `state`
(`{"announced": {"2026": [1, 2, 3]}}`, day numbers only, never beer names). The
workflow's concurrency group runs one run at a time, so two runs never send the
same day. A late announcement says so ("Beer Advent Day 5 (late)") and words the
day honestly ("today", "that was yesterday").

A run fails (and GitHub emails the owner) when: the state cannot be read
(nothing is sent), a send fails, a send succeeded but could not be recorded
(the next run sends that day again: a possible duplicate is preferred over a
silent skip), more than 4 are pending, or the site deploy failed 3 times.
Announcements more than an hour after their 5 pm add a warning to the run.

Rollout to a live calendar: `docs/SCHEDULE_ROLLOUT.md`.

## Editing the beer list

Edit the list at the location behind `BEERS_URL`. It must be exactly 24 beers,
one per line (plain text) or the first column (CSV). Blank lines and lines
starting with `#` are ignored. Any other count makes the daily run fail instead
of guessing.

## Repository secrets

| Secret       | What it is                                              |
|--------------|---------------------------------------------------------|
| `BEERS_URL`  | Private URL of the 24-line list                         |
| `NTFY_TOPIC` | Long unguessable ntfy topic name the alerts are sent to |

No other credentials: the `state` branch is written with the workflow's own
`GITHUB_TOKEN` (`contents: write`, in the announce job only).

## Run locally

No install needed, Python 3.11+ and the standard library only.

```
python3 -m unittest discover -s tests -v
BEERS_URL=beers.example.txt NTFY_TOPIC=dummy python3 src/send_beer.py --date 2026-12-05 --dry-run
BEERS_URL=beers.example.txt python3 src/publish.py --out /tmp/preview --date 2026-12-05
python3 src/daily.py serving-date
BEER_ORDER=listed BEERS_URL=beers.example.txt NTFY_TOPIC=dummy python3 src/daily.py announce --state-dir PATH_TO_A_STATE_CHECKOUT --date 2026-12-05 --dry-run
```

To preview the site, copy `site/*` next to the generated `revealed.json` and run
`python3 -m http.server` in that folder.

## Manual runs (Actions tab, "Run workflow")

A manual run with no inputs behaves like a scheduled one (it may wait up to 5
hours for 5 pm). It queues behind any run already in progress.

- `test_message`: sends a test push now (no waiting, no announcements).
- `dry_run`: no waiting; prints what would be sent, sends nothing, records
  nothing, publishes nothing.
- `date`: no waiting; acts as if the latest 5 pm Central was on that date. It
  really sends and records anything due by then that is not yet recorded, and
  publicly reveals beers up to that date until the next run, so avoid it once
  the real list is in.

## Good to know

- GitHub can start scheduled runs many hours late, or drop them; see Schedule.
- GitHub turns off scheduled workflows after 60 days without repo activity.
- The site goes back to empty with the Dec 31 run (the reveal rule is December
  only, and it looks one day ahead).
- The year is fixed as 2026 in `site/index.html`.

## Files

- `src/send_beer.py`: list loading, shuffle, ntfy send
- `src/publish.py`: writes `revealed.json` for the site
- `src/daily.py`: the scheduled job: wait for 5 pm, serving date, exactly-once announcements
- `src/state.py`: reads and writes `announced.json` on the `state` branch
- `site/`: the static web app and icons
- `scripts/make_icons.py`: regenerates the icons
- `tests/`: unit tests
- `docs/TODO.md`: punch list
