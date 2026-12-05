# Beer Advent runbook

For the owner (or whoever runs the calendar). Firebase project: `beeradvent-885ad`
(free Spark plan). Console: https://console.firebase.google.com, pick the project.
Site: https://dsbrenna.github.io/beeradvent/. Organizer page: the site plus
`organizer.html` (the calendar shows an "Organizer" link to admins only).

## Start a new year in 10 minutes

Do this in October or early November. The first beer is revealed on Nov 29 at
5:00 pm Central, and a list can only be loaded or replaced before that moment.

1. On your phone or computer, open the calendar from the Home Screen icon (the
   same sign-in you joined with), tap "Organizer" at the bottom. If there is no
   link, you are not an admin on this device: see "Make someone an admin".
2. "Year" shows the next season (for example in October it shows that year).
   Check it.
3. Paste the 24 beers, one per line. Blank lines and lines starting with `#`
   are ignored; exactly 24 are needed. A CSV works too (first column).
4. Pick "Shuffle for me" (this page does not show the order) or "Keep this
   order" (line 1 is Dec 1). Your browser sends the list when you save; the
   page then reloads and does not show it again. What else is on your screen
   or clipboard is up to you.
5. Tap "Save 24 beers" and confirm. The box empties and the page says
   "24 beers saved for YEAR." with every day "not revealed". The page never
   shows the list again.
6. Typo after the doors started opening? Use "Fix one beer": pick the day,
   type the new name, "Replace this beer". Only days not yet revealed can be
   fixed; revealed beers are locked until the season ends.
7. **`BEERS_URL` in a Firestore year: remove it.** GitHub, Settings, Secrets
   and variables, Actions: delete `BEERS_URL` (or leave it empty) once the
   year's list is saved in Firestore. The daily job then cannot announce or
   publish anything from an old list, even if it cannot reach Firestore for
   its check. (With the secret still set it stands down whenever the check
   succeeds, and falls back to the old list only when the check fails.) Keep
   your own copy of old lists elsewhere.
8. Push alerts: for a year with a Firestore list, the daily job needs the
   Firestore step in `.github/workflows/daily.yml` (see README, "Push for
   Firestore years"). Until that is merged, Firestore years get no push.
9. Make sure the daily workflow is still enabled (see "What to check each November").

The page shows the new season from Nov 1 (Central time) with a countdown.

## Make someone an admin

1. They join on the site first (open a door, display name, passcode).
2. Console, Firestore Database, Data, collection `members`: find their document
   by display name and copy its Document ID.
3. Collection `admins`: Add document, Document ID = that id, one field (for
   example `note`, string, their name). Save. They reload the site.

Admins can: load lists, fix unrevealed beers, delete any review, download
backups, list every member (display names, and each member's invite hash), and
list the reviews of finished seasons. With `ADMIN_READS_RUNNING_SEASON` false
(the provisional setting, awaiting the owner) they read the running season's
reviews like everyone else: only for days they have reviewed. They cannot read
an unrevealed beer.

## Remove a person

1. Console, Firestore, collection `members`: find them by display name, delete
   the document. They can no longer post or read reviews (the calendar stays
   public).
2. Their old reviews stay. To remove those too, an admin opens each door and
   taps "Delete" under their review (an admin must have posted their own
   review for that day first, in the current season).
3. If they were an admin, delete their document in `admins` too.
4. If they know the passcode and should not rejoin, change the passcode (below).

## Change the passcode

1. Pick a new passcode: 4 or more random words.
2. Run `python3 scripts/invite_hash.py`, type it twice, copy the printed hash.
3. Console, Firestore, collection `invites`: Add document, Document ID = the
   hash, one field (`note`, string, for example the year). Save.
4. Delete the old invite document.
5. Send the new passcode in the group chat.

People who already joined stay members (deleting an invite does not remove
anyone). Remove anyone who should not stay (above).

## Restore from backup

Backups: on the organizer page, "Download backup" saves a JSON file with every
revealed beer of every year, every review (with its original times) and every
member's display name. Take one after Dec 24 each year and keep it somewhere
safe; it contains names and comments, not secrets.

What a backup cannot bring back, honestly:

- Beers not yet revealed when it was taken (nobody can read them, admins
  included). Keep your own copy of the list until Dec 24.
- The invite (passcode). Make a new one ("Change the passcode").
- Sign-ins. Firebase Auth accounts are not in Firestore. If the project itself
  is lost, everyone joins again on the new project and gets a new identity; their
  restored reviews stay under their old identity (shown with their name, but not
  editable by them).
- The admins list, except the admin who took the backup.
- The security rules: redeploy them from the repo.

Restore into the real project (owner only; not run by the tests, which use the
emulator; untested against the real project):

1. Install the Google Cloud CLI and sign in with the Google account that owns
   the Firebase project: `gcloud auth login`.
2. Dry run, prints counts only: `python3 scripts/restore_backup.py BACKUP.json --project beeradvent-885ad --dry-run`
3. Restore: `FIRESTORE_TOKEN="$(gcloud auth print-access-token)" python3 scripts/restore_backup.py BACKUP.json --project beeradvent-885ad --real`
   Add `--admins` only if you also want the admins listed in the file back; it
   prints their uids and asks you to type yes. The script checks every document
   against the same limits as the rules first and refuses the whole file, with
   a list of problems, if anything is off; nothing is written in that case.
   It overwrites documents with the same id and never deletes anything. The
   token is your own short-lived login, not a service account key; nothing is
   saved. If Google answers that a quota project is needed, run
   `gcloud auth application-default set-quota-project beeradvent-885ad` and retry.
4. Without the Cloud CLI the only way is typing documents into the console by hand.

The tested path: `npm run test:tools` takes a backup through the rules as an
admin, empties the emulator, runs the same script with `--emulator`, and checks
everything came back with its original times.

## What to check each November

- [ ] **The daily workflow is still on.** GitHub turns off scheduled workflows
      after 60 days without activity in the repo. Actions tab, "Beer Advent
      daily": if it says it is disabled, click "Enable workflow". Any commit
      also resets the 60 days.
- [ ] **The list for this year is saved** (organizer page, Year = this year,
      "24 beers saved") before Nov 29, 5 pm Central.
- [ ] **Firebase SDK version.** `SDK` in `site/fb.js` and `firebase` in
      `package.json` must match (13.4.0 now). Only update it on a branch, run
      every test, then deploy with the checklist below. Do not update it in
      late November.
- [ ] **Quota.** Console, Firestore, Usage: daily reads stay far under the free
      50,000 (each visit costs 1 read for the season, 1 per new door, 2 for a
      member's identity; the ranking costs about 24 to 50). If the quota ever
      runs out, the calendar shows the doors saved on each phone and reviews
      pause until midnight Pacific.
- [ ] **Rules deployed** match the repo (`firestore.rules`). If in doubt, redeploy.
- [ ] **A backup** of last season is saved somewhere.
- [ ] Smoke test on a real iPhone and a real Android phone (deploy checklist step 5).

## Deploy checklist

Deploying means two things: the site (merge to `main`; the next daily run, or
a manual run, publishes `site/`) and the rules (a firebase command). They go
together when `firestore.rules` changed.

1. On the branch: run every suite, one at a time, and read the counts:
   `python3 -m unittest discover -s tests`, `npm run test:season`,
   `npm run test:rules`, `npm run test:rules-v2`, `npm run test:attack-rules`,
   `npm run test:tools`, `npm run test:placeholder`, `npm run test:e2e`,
   `npm run test:e2e-v2`, `npm run test:attack-e2e`.
2. Know the rollback before deploying: the previous tag (`git tag` lists them,
   for example `v1`), and for rules the previous `firestore.rules` from that tag.
   No tag exists yet: before the first v2 deploy, tag the commit that is live
   now: `git tag v1 origin/main && git push origin v1`.
3. Deploy the rules first (they accept both the old and the new page):
   `sh scripts/firebase.sh deploy --only firestore:rules,auth --project beeradvent-885ad`
4. Merge to `main`, then tag the deployed commit and push the tag:
   `git tag v2 && git push origin v2` (next deploy `v3`, and so on). Run the
   workflow manually (Actions, Run workflow, no inputs) or wait for 5 pm Central.
5. Smoke test on a real phone, from the Home Screen icon, signed in (not just
   "the page loads"):
   - The calendar shows this season's open doors with names, and the countdown.
   - Open a revealed door: your review (or the form) appears; post or edit one.
   - Second phone (another member): sees your review only after posting theirs
     (current season).
   - Year picker: pick last year, see its 24 doors and "Show ranking".
   - Organizer (admin phone): the link shows, the page shows the status for the
     next year, "Download backup" gives a file.
   - Airplane mode, reopen the app: the saved doors show with the notice.
6. Watch for 10 minutes: Firebase console, Firestore Usage (no read spike) and
   the Actions run log (green).

Rollback:

- Site: `git checkout main && git revert --no-edit <merge commit>` then push, or
  reset `main` to the previous tag in a new commit:
  `git checkout v1 -- site src && git commit -m "Roll back the site to v1" && git push`,
  then run the workflow manually.
- Rules: `git show v1:firestore.rules > /tmp/rules-v1 && cp /tmp/rules-v1 firestore.rules`,
  then the deploy command in step 3, then restore the file with `git checkout firestore.rules`.
  Rolling the rules back after v2 data exists is safe: older rules simply
  ignore `seasons/`, so v2 years stop showing beers until v2 is back.
