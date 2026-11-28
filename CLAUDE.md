# Beer Advent: project notes

- **Tier:** 1 (prototype, fun project). Tests exist anyway because the reveal rule is the one thing that must not break.
- **Stack:** Python 3.11+ standard library only; static HTML/CSS/JS site with no build step; GitHub Actions cron; GitHub Pages; ntfy for push. Reviews: Firebase Anonymous Auth + Firestore (separate Firebase project), JS SDK 13.4.0 as ES modules from gstatic. Node is dev-only (emulators and tests); nothing in the daily workflow uses it.
- **This repo is PUBLIC.** Never commit the real beer list, the ntfy topic, or any personal details. Commits use the GitHub no-reply address.

## Decisions

- **One public repo, list kept outside it.** The owner's GitHub plan cannot serve Pages from a private repo, and a cross-repo deploy key was not wanted. So code and site are public, and the list lives at a private URL in the `BEERS_URL` secret.
- **One day ahead.** `LEAD_DAYS = 1` in `send_beer.py`: the 5pm run on date X reveals and announces the beer for X+1, so people can buy it the day before. Both scripts and the page's door times follow this one rule.
- **Publish only reached days.** `publish.py` regenerates `revealed.json` in full each run from the list, seed, and date, so a missed day self-heals and unrevealed beers never reach the public site. A test asserts no hidden name appears in the output.
- **Order comes from the list (2026-11-13).** The group randomized the order themselves, so the workflow sets `BEER_ORDER=listed` and line N is Dec N. The owner does not want to see the order again before the reveals: never print, echo, or summarize the list, and never run `--show-schedule`.
- **Shuffle (when BEER_ORDER is not `listed`) keyed on line position, seeded by year.** Editing a beer's text keeps its day. Changing the number or order of lines reshuffles.
- **Pages deployed by Actions artifact** (`upload-pages-artifact` + `deploy-pages`), so no generated files are committed and no extra credentials exist.
- **No service worker.** Cached data would show stale doors; Add to Home Screen works without one.
- **Site renders only from `revealed.json`.** The page never decides on its own that a door is open.

## Reviews: decisions (2026-11-28)

Owner decisions (do not change without the owner): display name plus shared group passcode, no emails or passwords; Firebase Anonymous Auth (one uid per device); Firestore in a new separate Firebase project; 1 to 5 whole stars plus a text comment; others' reviews hidden until you post yours; static page, SDK from the gstatic CDN pinned to an exact version; plain flat style.

Awaiting owner (provisional values, one line each in `REVIEWS_CONFIG` at the top of `site/reviews.js`, mirrored as functions at the top of `firestore.rules`; `tests/js/rules.test.mjs` fails if the two disagree): `EDIT_AFTER_POST` true, `COMMENT_MAX_CHARS` 500, `ADMIN_CAN_DELETE` true, `COMMENT_REQUIRED` false (Claude added this switch because "comment optional or not" is a product call; stars alone currently post).

Claude's build decisions (owner can veto):
- **Rules design.** Paths: `invites/{hash}`, `members/{uid}` `{name, invite}`, `admins/{uid}`, `years/{year}/days/{day}/reviews/{uid}`. Keying by year in the path keeps years apart and lets the read rule depend only on path variables: `list` is allowed when `years/$(year)/days/$(day)/reviews/$(request.auth.uid)` exists. Because the condition never touches `resource.data`, the page's plain unfiltered query on one day's collection is provable by the rules engine (rules are not filters). Collection-group queries have no matching rule, so they are denied.
- **Passcode gate.** Client sends SHA-256 of the passcode (trimmed, lowercased) as `invite` in its member doc; the create rule requires `invites/{invite}` to exist. Clients can never read or list `invites`; `exists()` in rules is not subject to read rules. `invite` must be exactly 64 lowercase hex characters so it cannot reshape the path. Lowercasing was chosen so phone keyboards that capitalize the first letter do not lock people out; `scripts/invite_hash.py` must normalize the same way.
- **Hardening beyond the brief:** a review's `name` must equal the poster's member name (no posting under someone else's name); members can read only their own member doc and only rename themselves (invite fixed, no delete); path segments must be canonical (`5`, not `05`) so one person cannot get two slots for one day; `created`/`updated` must equal `request.time`; the author cannot delete their own review (only an admin can), which keeps "post, read, delete" from becoming a way to peek and then hide.
- **Reveal check in rules** uses the real clock: `request.time >= timestamp.date(year, 12, day) - 1h` (23:00 UTC on Dec D-1, same as `LEAD_DAYS = 1`). It is independent of `revealed.json`, so a late cron run does not block reviews of a beer whose time has passed.
- **Review year comes from `revealed.json`'s `year`** (falls back to the page's `YEAR`). `index.html` fires a `beeradvent:door` event with `{day, year}` only for revealed doors and stores the same on the dialog as `data-day`/`data-year`, so `reviews.js` can catch up if the SDK loads after a door was tapped.
- **Placeholder safety.** `reviews.js` dynamically imports `firebase-config.js`; if it is missing or any value still contains `PASTE_`, the module returns before creating any UI or downloading the SDK. Tested in both engines, including a fake public hostname with `?emulator=1`.
- **Emulator mode** requires hostname `localhost`, `127.0.0.1` or `[::1]` AND `?emulator=1`. It uses project `demo-beeradvent` (the `demo-` prefix means emulator-only, no login).
- **Offline.** The page checks `navigator.onLine` before every read and write and refuses with a visible message when offline, so nothing is queued silently. Every Firestore call has a 15 second timeout with a visible "not confirmed" message.
- **Reads on demand, no live listeners.** Each door opening does a few reads (member, admin, own review, the day's list); "Refresh" re-reads. Keeps cost and complexity down.

## Gotchas

- Workflow logs are public. Do not add steps that print the list or the schedule (`--show-schedule` must never run in CI).
- A manual run with a `date` input publicly reveals beers up to that date.
- Actions cron can run late; the page says the door is due and re-checks every minute.
- **Reviews: one uid per browser storage.** On iPhone, Safari and the Home Screen app have separate storage, so joining in both makes two members, and a review posted in one is not "yours" in the other. Safari can also clear site storage for sites not used in 7 days (not for Home Screen apps), which loses the anonymous session; the person then has to join again, and their old review stays under the old uid. Tell the group to join from the Home Screen icon.
- **Rules settings live in two places** (`REVIEWS_CONFIG` and the functions at the top of `firestore.rules`). The SDK version also lives in two places (`SDK` in `site/reviews.js` and `firebase` in `package.json`).
- **Firestore emulator port is 8085**, not the default 8080, because 8080 is often taken on the dev Mac (an ssh tunnel). Auth emulator 9099.
- **Rules tests use the real clock.** The emulator's `request.time` cannot be faked, so "revealed" tests use last year and "unrevealed" tests use next year plus every not-yet-revealed day of the current year. The exact 23:00 UTC hour boundary is not tested to the minute.
- **WebKit page errors on unload.** WebKit reports the Firestore SDK's aborted channel requests ("Fetch API cannot load ... due to access control checks") as page errors when a page reloads or goes offline. The e2e test filters exactly those, and only at those moments.
- **Deleted reviews re-lock reading.** If an admin deletes someone's review, that person can no longer read the others for that day until they post again. An admin also has to post their own review for a day before they can see (and delete) the others.
