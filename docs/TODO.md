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

## Parked (needs owner decision)

- Reviews: changing a display name needs a design first (renaming was removed from the rules because it allowed posting under another member's name).
- Reviews: should duplicate display names be refused at join? (Allowed today; EXPOSURE test.)
- Reviews: should deleting an invite revoke members who joined with it? (Not today; EXPOSURE test.)
- Reviews: yearly archive view (data is already keyed by year).
- Reviews: Firebase App Check or an API key referrer restriction to dsbrenna.github.io.

- Stage 2: in-app push alerts from the web app.
- Keep all 24 beers visible after December instead of emptying on Dec 31.
