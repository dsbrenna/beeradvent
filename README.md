Tier 2: Tool I keep (promoted from Tier 1 with v2; see "Tier 2 gap audit" in docs/TODO.md)

# Beer Advent

A beer advent calendar for one group of friends, every year: 24 beers, one for
each day from Dec 1 to Dec 24. Each beer is revealed two days ahead, at 5:00 pm
Central, so there is time to chill it (Dec 1's beer on Nov 29, Dec 24's on Dec 22).
Members rate each beer 1 to 5 stars with a comment and see the others' reviews
for a beer after posting their own. Past years stay browsable, with a ranking.

- **Web app:** https://dsbrenna.github.io/beeradvent/ (open on a phone, then Add
  to Home Screen). Member guide: `site/how-to.html` (linked as "How to use").
- **Organizer:** `organizer.html` on the same site, linked only for admins. Load
  a year's list, fix an unrevealed beer, download a backup. Owner tasks are in
  **docs/RUNBOOK.md** (new year, remove a person, passcode, restore, November
  checks, deploy checklist with rollback and phone smoke test).
- **Push alert:** a daily GitHub Action sends the newly revealed beer through
  [ntfy](https://ntfy.sh) to a private topic.

## Run it cold in 5 minutes

Needs Python 3.11+, Node 20+ (25 works) and Java 11+ for the Firebase emulators
(`scripts/firebase.sh` uses `JAVA_HOME`, or the JDK inside Android Studio).

```
git clone https://github.com/dsbrenna/beeradvent && cd beeradvent
npm ci                                   # pinned dev tools: emulators, test libraries, Playwright
npx playwright install chromium webkit   # once, for the browser tests
python3 -m unittest discover -s tests    # fast, no network
npm run emulators                        # terminal 1: Auth 9099, Firestore 8085, project demo-beeradvent
```

Terminal 2, a local copy of the site with last year's example beers:

```
Y=$(( $(date +%Y) - 1 ))
BEERS_URL=beers.example.txt python3 src/publish.py --out /tmp/preview --date $Y-12-05
cp -R site/. /tmp/preview/ && cd /tmp/preview && python3 -m http.server 8000
```

Open `http://localhost:8000/?emulator=1&now=$Y-12-05T23:30:00Z` (put the year in).
Emulator mode only works on localhost or 127.0.0.1 and never touches the real
project. To join, add an invite doc in the emulator (see `resetData` in
`tests/js/e2e.test.mjs`); to try the organizer page, make your emulator uid an
admin the same way (`admins/{uid}`).

## How it works (v2)

Two sources for the beer names, decided per season by the page:

1. **Firestore list (every year from now on).** An admin pastes the 24 beers on
   the organizer page; they are saved as `seasons/{year}/beers/{day}`. The
   security rules let anyone, signed in or not, read a beer only once the
   database clock has reached its reveal (23:00 UTC, two days before its day).
   Before that nobody can read it, admins included. The page works out from the
   clock which doors are open, reads only those, and keeps the revealed names on
   the phone so repeat visits are cheap and the calendar still shows them when
   Firebase is unreachable.
2. **`revealed.json` (the 2026 season, and any season without a Firestore
   list).** The daily Action (`.github/workflows/daily.yml`, 23:00 UTC) reads the
   private list behind the `BEERS_URL` secret, sends the ntfy push
   (`src/send_beer.py`) and publishes only the revealed days (`src/publish.py`).
   This is unchanged from v1.

The season shown follows the clock: season Y from Nov 1 of Y to Oct 31 of Y+1
(Central). A season is finished from Jan 1 (00:00 UTC) of the next year: then
every member can read all of its reviews without posting, and see its ranking.
No year is written anywhere in the code (a test checks).

Reviews: Firebase Anonymous Auth plus a shared group passcode, display names,
1 to 5 stars and a comment, others hidden until you post (current season).
Firestore rules enforce all of it (`firestore.rules`). CLAUDE.md has every design
decision and the reasons.

Settings awaiting owner decisions sit at the top of `site/reviews.js`
(`REVIEWS_CONFIG`), mirrored as functions at the top of `firestore.rules`; a
test fails if they disagree: `EDIT_AFTER_POST` (true), `COMMENT_MAX_CHARS`
(500), `ADMIN_CAN_DELETE` (true), `COMMENT_REQUIRED` (false),
`REVIEWS_OPEN_AT_REVEAL` (true). `LEAD_DAYS` (2) must match in `firestore.rules`,
`site/season.js`, `site/reviews.js` and `src/send_beer.py`.

## Push for Firestore years (workflow lines to add later)

`src/firestore_beer.py` reads the beer revealed at the most recent 23:00 UTC
through Firestore's public REST endpoint (no credentials; the rules allow it
once revealed) and sends it with the same ntfy code. For a year with no
Firestore list it prints a note and sends nothing, so it can run every day next
to the existing step. It is tested with a mocked HTTP layer and against the
emulator; it has not run against the real project. Not added to the workflow
here (another branch is changing it). The step to add, after "Send tomorrow's beer":

```yaml
      - name: Announce the revealed beer from Firestore
        if: ${{ !inputs.test_message }}
        env:
          NTFY_TOPIC: ${{ secrets.NTFY_TOPIC }}
          FIREBASE_PROJECT: beeradvent-885ad
          INPUT_DRY_RUN: ${{ inputs.dry_run }}
        run: |
          args=()
          if [ "$INPUT_DRY_RUN" = "true" ]; then args+=(--dry-run); fi
          python src/firestore_beer.py "${args[@]}"
```

For a Firestore year the `BEERS_URL` steps have nothing to announce or publish:
leave `BEERS_URL` pointing at the old list (its year no longer matches, so
`send_beer.py` would announce the OLD list's beer for that day). Before the
first Firestore season, the owner must decide how the old step is switched off
(for example remove `BEERS_URL`, or guard the step); see docs/TODO.md.

## Tests

One run at a time, each with `nice`. Every `npm run test:*` except
`test:placeholder` and `test:season` starts and stops its own emulators.

| Command | What it covers |
|---|---|
| `python3 -m unittest discover -s tests` | list parsing, shuffle, reveal dates, publish, push helper (mocked HTTP), restore mapping, config guard, no hard-coded years, browser-guard check |
| `npm run test:season` | `site/season.js`: reveal times, rollover, archive cutoff, list parsing parity with Python, shuffle, ranking |
| `npm run test:rules` | review rules (post-first suites run with the archive switched off) |
| `npm run test:rules-v2` | beer lists, time gate, archive, admin backup reads, attacks on the new surface |
| `npm run test:attack-rules` | independent attack tests on the review rules |
| `npm run test:tools` | backup through the rules, restore into the emulator, push helper over REST |
| `npm run test:placeholder` | placeholder config: no reviews UI, no Firebase calls |
| `npm run test:e2e` | reviews in WebKit (iPhone 13) and Chromium (Pixel 7) |
| `npm run test:e2e-v2` | organizer, Firestore calendar by the real clock, revealed.json mode, cached doors, year picker, archive, ranking, backup download, both engines |
| `npm run test:attack-e2e` | independent attack tests on the reviews page |

No automated test talks to the real project: browser contexts block any request
to Google or Firebase API hosts (`tests/js/helpers.mjs`, enforced by
`tests/test_browser_guard.py`), emulator mode uses project `demo-beeradvent`,
and the restore script refuses any target that is not explicitly the emulator.
The emulator's clock is the real clock, so tests use last year (finished),
next year (unrevealed) and the current season as it stands; see CLAUDE.md,
"Gotchas", for exactly what that does and does not cover.

## Files

- `site/index.html`, `site/calendar.js`: the calendar (two sources, cache, year picker)
- `site/season.js`: reveal times, season rollover, list parsing, shuffle, ranking (pure, unit-tested)
- `site/fb.js`: one Firebase connection for the page; off with the placeholder config
- `site/reviews.js`: reviews in each door, the ranking, the Organizer link
- `site/organizer.html`, `site/organizer.js`: load a list, fix one beer, backup
- `site/backup.js`: what the backup contains
- `site/how-to.html`: member guide
- `site/firebase-config.js`: public Firebase web config (no secrets; a test guards it)
- `firestore.rules`: every rule, enforced by Firestore
- `src/send_beer.py`, `src/publish.py`: the daily job for `BEERS_URL` seasons
- `src/firestore_beer.py`: push for Firestore seasons (not wired into the workflow yet)
- `scripts/restore_backup.py`: restore a backup (emulator, or the real project with the owner's login)
- `scripts/invite_hash.py`: turns the group passcode into the invite document id
- `scripts/firebase.sh`: the pinned firebase-tools with Java set up
- `tests/`: Python tests; `tests/js/`: rules, browser and tool tests
- `docs/RUNBOOK.md`: owner tasks and the deploy checklist; `docs/TODO.md`: punch list

## Repository secrets

| Secret       | What it is                                              |
|--------------|---------------------------------------------------------|
| `BEERS_URL`  | Private URL of the 24-line list (seasons before Firestore lists) |
| `NTFY_TOPIC` | Long unguessable ntfy topic name the alerts are sent to |

No other secret exists. The Firebase web config is public by design.

## Good to know

- Rules are deployed separately from the site: `sh scripts/firebase.sh deploy --only firestore:rules,auth --project beeradvent-885ad`. The v2 rules are NOT deployed yet.
- GitHub starts the scheduled job late (4 to 12 hours seen), and turns scheduled workflows off after 60 days without repo activity. Firestore years do not depend on the job for the calendar, only for the push.
- A manual workflow run with a `date` input publicly reveals `revealed.json` beers up to that date; it cannot reveal Firestore beers.
