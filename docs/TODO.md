# TODO

Walking skeleton: one daily job reads the list, sends tomorrow's beer to ntfy, and publishes the revealed days to the web app.

## Open

- [ ] Replace placeholder beers with the real 24 (edit the list behind `BEERS_URL`) before Dec 1.
- [ ] Test Add to Home Screen on a real iPhone and a real Android phone.
- [ ] Confirm the first scheduled (not manual) run fires.
- [ ] Schedule fix (branch `schedule-fix`): owner reviews and decides the open questions below, seeds the `state` branch, merges, then verifies the first runs, all per `docs/SCHEDULE_ROLLOUT.md`.
- [ ] After the first in-season day on the new schedule: record the actual start times of all seven runs and whether one waited for 5 pm, to tune the start times for next year.

## Schedule fix: owner decisions needed

- Catch-up cap: up to 4 pushes in one run (`MAX_CATCHUP` in `src/daily.py`); more pending means send nothing and fail.
- Wording: scheduled pushes now read "Beer for Dec N (tomorrow): NAME" instead of "Tomorrow's beer (Dec N): NAME"; late ones get "(late)" in the title and "today" / "that was yesterday" in the body.
- Dec 1: its push was never sent (the Dec 1 11:30 UTC run announced Dec 2). Seed day 1 as announced (no push) or leave it out (one late push "that was N days ago").
- Whether a late announcement (more than 60 minutes after 5 pm) should fail the run (email) instead of only adding a warning.

## Parked (needs owner decision)

- Stage 2: in-app push alerts from the web app.
- Keep all 24 beers visible after December instead of emptying on Dec 31.
