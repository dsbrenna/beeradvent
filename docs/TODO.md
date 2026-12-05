# TODO

Walking skeleton: one daily job reads the list, sends the beer for two days ahead to ntfy, and publishes the revealed days to the web app.

## Open

- [ ] Merge `lead-2-days` into `main` before the Nov 29, 5 pm Central run (owner approves). Without it, the Nov 29 run announces nothing and Dec 1's beer comes out Nov 30.
- [ ] Optional: rename the workflow step "Send tomorrow's beer" (left alone on purpose).

- [ ] Replace placeholder beers with the real 24 (edit the list behind `BEERS_URL`) before Dec 1.
- [ ] Test Add to Home Screen on a real iPhone and a real Android phone.
- [ ] Confirm the first scheduled (not manual) run fires.

- [ ] Reviews go-live (owner): run the checklist in README.md, "Go-live checklist". Includes merging the `reviews` branch.
- [ ] Reviews: owner decides EDIT_AFTER_POST (now true), COMMENT_MAX_CHARS (now 500), ADMIN_CAN_DELETE (now true), COMMENT_REQUIRED (now false), REVIEWS_OPEN_AT_REVEAL (now true: reviews open at the reveal, two days ahead; false: on the beer's own day). Change `REVIEWS_CONFIG` in `site/reviews.js` and the matching functions in `firestore.rules` together.
- [ ] Reviews: smoke test on a real iPhone (Safari and Home Screen) and a real Android phone against the real Firebase project. Only emulated WebKit and Chromium were tested.
- [ ] Look into scheduled runs starting around 04:30 to 04:50 UTC (Nov 26 to 28) instead of 23:00 UTC; doors may open hours after 5 pm Central.

## v2 (branch `v2`, not merged, rules not deployed)

- [ ] Owner reviews the `v2` branch and the decisions in CLAUDE.md ("v2: decisions").
- [ ] Do NOT deploy the v2 rules or merge v2 before the 2026 season ends unless the owner decides to: 2026 keeps running from `revealed.json` either way, but a deploy mid-season is a risk with no benefit for 2026. Suggested: deploy in January (docs/RUNBOOK.md, "Deploy checklist"), tag the live commit `v1` first.
- [ ] January 2027: archive 2026 (organizer page, Year 2026, paste the list, "Keep this order"). Until then 2026 shows its reviews by "Dec N" without beer names, because `revealed.json` empties on Dec 31.
- [ ] Before the first Firestore season (2027): decide how the `BEERS_URL` steps in `daily.yml` stop (else `send_beer.py` would announce the OLD list's beer for each day) and add the Firestore push step from README ("Push for Firestore years"). The workflow is owned by another branch.
- [ ] Smoke test v2 on a real iPhone and a real Android phone (RUNBOOK deploy step 5). Only emulated WebKit and Chromium were tested.
- [ ] Restore against the real project has never been run (needs the owner's gcloud login). Try it once on a copy if that matters.

## Tier 2 gap audit (2026-12-04)

- [x] Pinned dependencies (`package-lock.json`, stdlib-only Python).
- [x] Tests for core logic: reveal gate (rules, real clock), season clock, parsing parity, shuffle, ranking, backup/restore, push helper.
- [x] Error handling with a visible message at every network boundary (calendar, reviews, ranking, organizer, backup); year picker falls back silently.
- [x] README runnable cold in 5 minutes; docs/RUNBOOK.md for yearly tasks and deploys.
- [ ] Real-phone smoke test of v2 (owner).
- [ ] First tag (`v1` for the live commit) before the first v2 deploy.

## Parked (needs owner decision)

- v2: `ADMIN_READS_RUNNING_SEASON` (provisional false: admins see running-season reviews only after posting, like everyone; backups during the season leave those days out and say so). True would give complete December backups and let admins read reviews before posting.
- v2 + schedule-fix (trial merge 2026-12-04: only README.md conflicts textually): when they meet, (1) `src/daily.py` `announce()` should return early when `send_beer.stand_down(year)`, before loading `BEERS_URL`; (2) `tests/test_daily.py` must `import netblock` and stub `publish.firestore_status`/`send_beer.firestore_status` like `tests/test_publish.py` (else 61 of its tests error under the block); (3) `src/state.py` has a literal year in a docstring example, which `tests/test_no_hardcoded_years.py` flags.

- v2: which order the organizer page offers first ("Shuffle for me" is the provisional default).
- v2: archive cutoff (provisional: Jan 1, 00:00 UTC) and season rollover (provisional: Nov 1 Central).
- v2: admin backup read covers running-season reviews by list (EXPOSURE test). Keep, or limit to finished seasons and accept December backups without the current reviews?
- v2: late reviews for last season stay allowed after it is finished (rules unchanged: this year or last year). Keep?
- v2: account recovery (reattach a person's history to a new device). Not built; data model left as is, reasoning in CLAUDE.md.

- Reviews: changing a display name needs a design first (renaming was removed from the rules because it allowed posting under another member's name).
- Reviews: should duplicate display names be refused at join? (Allowed today; EXPOSURE test.)
- Reviews: should deleting an invite revoke members who joined with it? (Not today; EXPOSURE test.)
- Reviews: Firebase App Check or an API key referrer restriction to dsbrenna.github.io.

- Stage 2: in-app push alerts from the web app.
- Keep all 24 beers visible after December instead of emptying on Dec 31 (v2 does this for Firestore years; 2026 needs the January archive step above).
