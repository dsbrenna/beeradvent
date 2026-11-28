# Beer Advent: project notes

- **Tier:** 1 (prototype, fun project). Tests exist anyway because the reveal rule is the one thing that must not break.
- **Stack:** Python 3.11+ standard library only; static HTML/CSS/JS site with no build step; GitHub Actions cron; GitHub Pages; ntfy for push.
- **This repo is PUBLIC.** Never commit the real beer list, the ntfy topic, or any personal details. Commits use the GitHub no-reply address.

## Decisions

- **One public repo, list kept outside it.** The owner's GitHub plan cannot serve Pages from a private repo, and a cross-repo deploy key was not wanted. So code and site are public, and the list lives at a private URL in the `BEERS_URL` secret.
- **Two days ahead (2026-11-28).** Owner: "revealed 2 days in advance to allow for fridging". `LEAD_DAYS = 2` in `send_beer.py`: the 5pm run on date X reveals and announces the beer for X+2 (Dec 1's beer on Nov 29, Dec 24's on Dec 22). Both scripts follow it, and `site/index.html` has the same `LEAD_DAYS = 2` for door times and labels; change them together. Before this it was one day ahead (`LEAD_DAYS = 1`, from the start of the project).
- **Year-end emptying kept as before.** `publish.publish_target` holds the reveal date at Dec 31 until the Dec 31 run, so all 24 stay up through the Dec 30 run and the site empties with the Dec 31 run, exactly as with the one-day lead.
- **Push wording follows the lead.** `announcement()` builds "Beer for Dec N (in two days): NAME"; `lead_words()` gives "tomorrow" for a one-day lead.
- **Publish only reached days.** `publish.py` regenerates `revealed.json` in full each run from the list, seed, and date, so a missed day self-heals and unrevealed beers never reach the public site. A test asserts no hidden name appears in the output.
- **Order comes from the list (2026-11-13).** The group randomized the order themselves, so the workflow sets `BEER_ORDER=listed` and line N is Dec N. The owner does not want to see the order again before the reveals: never print, echo, or summarize the list, and never run `--show-schedule`.
- **Shuffle (when BEER_ORDER is not `listed`) keyed on line position, seeded by year.** Editing a beer's text keeps its day. Changing the number or order of lines reshuffles.
- **Pages deployed by Actions artifact** (`upload-pages-artifact` + `deploy-pages`), so no generated files are committed and no extra credentials exist.
- **No service worker.** Cached data would show stale doors; Add to Home Screen works without one.
- **Site renders only from `revealed.json`.** The page never decides on its own that a door is open.

## Gotchas

- Workflow logs are public. Do not add steps that print the list or the schedule (`--show-schedule` must never run in CI).
- A manual run with a `date` input publicly reveals beers up to that date.
- Actions cron can run late; the page says the door is due and re-checks every minute. Late runs that start after midnight Chicago time compute the NEXT date and would reveal a day further ahead; the late runs seen so far (about 04:30 to 04:50 UTC) are still before Chicago midnight (06:00 UTC).
- The workflow step is still named "Send tomorrow's beer"; it was left alone (step names are not changed without the owner).
