Tier 1: Prototype / experiment (fun project)

# Beer Advent

A beer advent calendar. 24 beers are shuffled once for the year, and one is
revealed for each day from Dec 1 to Dec 24. Each beer is revealed two days ahead,
at about 5:00 pm Central, so there is time to chill it (Dec 1's beer on Nov 29,
Dec 24's on Dec 22).

- **Web app:** https://dsbrenna.github.io/beeradvent/ (open on a phone, then Add to
  Home Screen for an app icon).
- **Push alert:** the same daily job sends a push through [ntfy](https://ntfy.sh)
  to anyone subscribed to the private topic.
- **Reviews (built, not live yet):** group members rate each revealed beer 1 to
  5 stars with a comment, and see everyone else's reviews for a beer only after
  posting their own. Off until the owner finishes the go-live checklist below.

## How it works

One scheduled GitHub Action (`.github/workflows/daily.yml`, 23:00 UTC daily):

1. `src/send_beer.py` reads the list, picks the beer for two days from now, and
   posts it to ntfy (for example "Beer for Dec 1 (in two days): ...").
2. `src/publish.py` writes `revealed.json` containing only the days up to
   two days from now, and the job deploys `site/` plus that file to GitHub Pages.

The full list is NOT in this repo. It lives at a private URL stored in the
`BEERS_URL` repository secret, so nobody can peek ahead from the public code or
site. The daily job runs with `BEER_ORDER=listed`, so the list is used in the
order given: line 1 is Dec 1, line 24 is Dec 24. Without that setting the list
is shuffled with a seed based on the year.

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

## Run locally

No install needed, Python 3.11+ and the standard library only.

```
python3 -m unittest discover -s tests -v
BEERS_URL=beers.example.txt NTFY_TOPIC=dummy python3 src/send_beer.py --date 2026-12-05 --dry-run
BEERS_URL=beers.example.txt python3 src/publish.py --out /tmp/preview --date 2026-12-05
```

To preview the site, copy `site/*` next to the generated `revealed.json` and run
`python3 -m http.server` in that folder.

## Manual runs (Actions tab, "Run workflow")

- `test_message`: sends a test push now.
- `dry_run`: prints what would be sent, sends nothing, publishes nothing.
- `date`: pretends it is that date. This publicly reveals beers up to that date
  until the next run, so avoid it once the real list is in.

## Reviews

Tapping an open door shows the beer and, below it, a Reviews section. First use
asks for a display name and the group passcode. Data lives in Firestore in its
own Firebase project; `firestore.rules` enforces every rule (passcode to join,
own review only, no review before the reveal, others' reviews hidden until you
post). See CLAUDE.md for the design.

The page code is `site/reviews.js` (an ES module loading the Firebase JS SDK
13.4.0 from the gstatic CDN, no build step). The web config is
`site/firebase-config.js`. While that file still holds the `PASTE_` placeholder
values, the reviews feature is completely off: no Reviews section and no
Firebase network calls, so the page is exactly the plain calendar.

Settings awaiting an owner decision sit at the top of `site/reviews.js`
(`REVIEWS_CONFIG`) and are mirrored as functions at the top of
`firestore.rules`. Change both together; a test fails if they disagree. They
are `EDIT_AFTER_POST` (true), `COMMENT_MAX_CHARS` (500), `ADMIN_CAN_DELETE`
(true), `COMMENT_REQUIRED` (false) and `REVIEWS_OPEN_AT_REVEAL` (true: reviews
for a beer open at its reveal, two days before its day; false: on its own day).
`LEAD_DAYS` (2) must match in `REVIEWS_CONFIG`, `firestore.rules`,
`src/send_beer.py` and `site/index.html`; the rules test checks it.

### Go-live checklist (owner)

Firebase project: **beeradvent-885ad**.

Done:

- [x] Firebase project created (beeradvent-885ad, free Spark plan).
- [x] Firestore database created, location `nam5`.
- [x] `firestore.rules` deployed (2026-12-02). **Must be redeployed now:** the
      reviews-open time in that deployed version was one day too early (fixed
      in the repo on 2026-12-02, see CLAUDE.md).
- [x] Anonymous sign-in enabled by config (`"auth": {"providers": {"anonymous": true}}`
      in `firebase.json`, deployed with `--only auth`), and verified.
- [x] Web config committed in `site/firebase-config.js`.

Redeploy rules and auth (rules must be redeployed **every time `firestore.rules`
changes**; the site does not do it):

```
sh scripts/firebase.sh deploy --only firestore:rules,auth --project beeradvent-885ad
```

Remaining:

1. Redeploy the rules with the command above (fixes the one-day-early
   reviews-open time in the version deployed on 2026-12-02).
2. Choose the group passcode: **4 or more random words** (for example picked
   with dice from a word list), not a phrase anyone could guess. Create the
   invite: run `python3 scripts/invite_hash.py`, type the passcode twice
   (nothing is echoed or saved), and copy the printed hash. The script warns and
   asks before printing if the passcode is under 4 words or 16 characters,
   because anyone can guess passcodes against the server with no lockout. In
   Firestore Data, start a collection `invites`, set the Document ID to that
   hash, add one field (for example `note`, string, `2026 group`), Save. The
   passcode is case-insensitive and surrounding spaces are ignored.
3. Optional admin (can delete any review): join on the site first, then find
   your document in the `members` collection (look for your display name) and
   copy its Document ID. Create a collection `admins` with a document whose ID
   is that uid (any one field). Reload the site.
4. Merge the `reviews` branch into `main`. The next 5 pm run deploys it.
5. Smoke test on a real iPhone and a real Android phone, from the Home Screen
   icon: join, post on a revealed beer, check a second person sees it only after
   posting.

### Known limits (read before go-live)

1. **Anyone on the internet can spam requests at the Firebase project** (the web
   config is public by design). Enough junk requests can use up the free daily
   quota, which turns reviews off for everyone until the daily reset (midnight
   Pacific). Staying on the free Spark plan means this can never cost money; it
   can only pause reviews. If it ever happens, the fix is Firebase App Check
   (not set up yet).
2. **One person can create several identities.** Each browser, or a cleared
   browser, gets a new anonymous account, so someone who knows the passcode can
   join several times and post several reviews of one beer. The remedy is the
   organizer's Delete button (see step 7) and, if needed, removing them (item 4).
3. **A manual workflow run with a `date` input reveals doors early, but reviews
   for those doors stay closed** until the normal reveal time, because the rules
   use the real clock, not `revealed.json`.
4. **Removing someone:** in Firestore Data, delete their document in `members`
   (find it by display name). They can no longer post or read. If the passcode
   itself leaked, first create a new invite doc for a new passcode and delete
   the old invite doc, then delete the unwanted members docs. Deleting the
   invite alone does not remove people who already joined. Display names are
   not unique, and names cannot be changed after joining.

### Test the reviews locally

Needs Node (25 works), Python 3.11+, and Java for the emulators (the scripts use
`JAVA_HOME`, or fall back to the JDK inside Android Studio).

```
npm ci
npx playwright install chromium webkit   # once, for the browser tests
npm run test:rules        # rules tests against the Firestore emulator
npm run test:e2e          # real page in WebKit and Chromium against Auth + Firestore emulators
npm run test:placeholder  # placeholder config: no reviews UI, no Firebase calls
npm run test:attack-rules # independent attack tests on the rules
npm run test:attack-e2e   # independent attack tests on the page (Chromium)
python3 -m unittest discover -s tests -v
```

No automated test talks to the real project: browser tests serve a placeholder
config fixture by default, and every browser context blocks and fails on any
request to Firebase or Google API hosts (see CLAUDE.md). Run them one at a time. Each `npm run test:*` except `test:placeholder` starts
and stops its own emulators. Attack tests are named HOLDS (the attack is
blocked), HOLDS (fixed) (was a finding, now fixed) or EXPOSURE (a known limit,
current behavior asserted). Phone-size screenshots
from the e2e run land in `screenshots/` (gitignored).

To click around by hand: `npm run emulators` in one terminal; in another,
build a preview (`BEERS_URL=beers.example.txt python3 src/publish.py --out /tmp/preview --date 2025-12-05`,
then copy `site/*` into `/tmp/preview` and run `python3 -m http.server 8000` there),
and open `http://localhost:8000/?emulator=1`. Emulator mode only works on
localhost or 127.0.0.1; the flag is ignored everywhere else. Use a past year
(as above) so the rules treat the beers as revealed. To join, add an invite doc
in the emulator (see `tests/js/e2e.test.mjs`, `resetData`).

## Good to know

- GitHub can start scheduled runs several minutes late.
- GitHub turns off scheduled workflows after 60 days without repo activity.
- The site goes back to empty with the Dec 31 run. All 24 stay up through the
  Dec 30 run (`publish.py` holds the reveal date at Dec 31 so the two-day lead
  does not empty the site a day early).
- The year is fixed as 2026 in `site/index.html`.

## Files

- `src/send_beer.py`: list loading, shuffle, ntfy send
- `src/publish.py`: writes `revealed.json` for the site
- `site/`: the static web app and icons
- `site/reviews.js`: reviews UI and Firebase calls (settings at the top)
- `site/firebase-config.js`: Firebase web config (placeholder until go-live)
- `firestore.rules`: the server-side rules for reviews
- `firebase.json`: emulator ports (Auth 9099, Firestore 8085) and rules path
- `package.json`, `package-lock.json`: dev-only tooling (firebase-tools, test libraries, Playwright)
- `scripts/make_icons.py`: regenerates the icons
- `scripts/invite_hash.py`: turns the group passcode into the invite document id
- `scripts/firebase.sh`: runs the pinned firebase-tools with Java set up
- `tests/`: Python unit tests; `tests/js/`: rules, e2e and placeholder tests
- `docs/TODO.md`: punch list
