# Beer Advent: project notes

- **Tier:** 1 (prototype, fun project). Tests exist anyway because the reveal rule is the one thing that must not break.
- **Stack:** Python 3.11+ standard library only; static HTML/CSS/JS site with no build step; GitHub Actions cron; GitHub Pages; ntfy for push.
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

## Schedule: decisions (2026-12-04, Claude's build decisions; owner can veto)

Evidence: the single 23:00 UTC run started 3.5 to 7 hours late for two weeks, then 12.5, 19, 23 and 12.5 hours late (Dec 1 to Dec 4). A run after midnight Chicago computed the next date and skipped Dec 1's push; runs before 5 pm revealed early; one deploy failed with "Fetching artifact metadata failed" and left the site stale.

- **Seven start times, each waits for 5 pm.** `0 23 * * *` (kept, all year) plus six Nov/Dec-only times at :17 past (13, 15, 17, 19, 21, 01 UTC). A run waits (`daily.py wait`) only if an announcement is due at today's 5 pm and it is at most `MAX_WAIT` (5 h) away; job `timeout-minutes` 320 stays under GitHub's 6 h cap. Minutes are free on a public repo.
- **Serving date = most recent 5 pm Central that has passed** (`daily.serving_date`), not "today". Due days are those whose announce date (`Dec N - LEAD_DAYS`) is at or before it. The site job computes it itself after the announce job and passes it to `publish.py --date`, so `publish.py` is unchanged and the no-early-reveal property holds by construction (test `test_due_days_match_what_publish_reveals`). `LEAD_DAYS` is read from `send_beer` at call time so the lead-2-days branch merges with no code change.
- **State on an orphan `state` branch, file `announced.json`, day numbers only.** Written with the job's `GITHUB_TOKEN` (`contents: write` on the announce job only; the site job keeps `pages`/`id-token`). A push by `GITHUB_TOKEN` triggers no workflow, and Pages builds from Actions, so the branch deploys nothing. Rejected: repository variables (`GITHUB_TOKEN` has no variables permission, so it would need a PAT); Actions cache (entries are immutable per key, evicted after 7 days unused, branch-scoped, no atomic update); `announced.json` on the Pages site (the CDN caches reads for minutes, and the write is the very deploy that fails transiently, so a recorded send could be lost and re-sent); issues or comments (noisy, needs `issues: write`, no better atomicity). Git gives an atomic, fast-forward-only update and a public audit trail.
- **No double sends:** the workflow `concurrency` group (`pages`, `cancel-in-progress: false`) runs one run at a time, so "read, send, record" never interleaves. On top of that the state is re-fetched just before each send, and a push that is not a fast-forward fails loudly instead of merging.
- **Failure policy.** Read failure (no branch, no file, bad JSON): send nothing, fail. A missing file is never treated as "nothing announced", which would re-announce the season. Send failure: record nothing, stop (later days wait so order holds), fail. Record failure after a send: stop and fail; the next run sends that day again. A possible duplicate was chosen over a silent skip because a skipped beer is the failure the group actually noticed. More than `MAX_CATCHUP` (4) pending: send nothing, fail (protects against an unseeded or reset state blasting old beers).
- **Wording.** `Beer for Dec N (<when>): NAME`, with `<when>` computed from the Chicago date at send time ("in two days", "tomorrow", "today", "that was yesterday"), so a catch-up never lies. Title gets " (late)" when sent more than 60 minutes after its 5 pm. This replaces main's "Tomorrow's beer (Dec N): NAME" for scheduled sends; `send_beer.py`'s own CLI wording is unchanged.
- **Deploy retried** three times (pauses 1 and 3 minutes, 5 minute timeout each), then the job fails with a clear error. The site job runs even if announcing failed.


## Gotchas

- Workflow logs are public. Do not add steps that print the list or the schedule (`--show-schedule` must never run in CI).
- Scheduled runs: logs print day numbers and dates only, never beer names (a test checks this); only `--dry-run` prints the message.
- The `state` branch must exist before the new workflow runs in season, or every in-season run fails (by design). Seed it as in `docs/SCHEDULE_ROLLOUT.md`. Never delete or reset it mid-season.
- Scheduled runs queue behind a run that is waiting for 5 pm (concurrency group); GitHub keeps only the newest pending run and cancels older pending ones. Cancelled runs are expected and harmless.
- The late-start problem described in the next lines is fixed by the serving date (see Schedule decisions); `0 23 * * *` is kept only as one of several start times.
- A manual run with a `date` input publicly reveals beers up to that date.
- Actions cron can run late; the page says the door is due and re-checks every minute.
