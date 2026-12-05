// Beer Advent backup: everything an admin may read, as one JSON object.
// Used by the organizer page ("Download backup") and by tests/js/tools.test.mjs,
// which restores the result into the emulator with scripts/restore_backup.py.
//
// F is the Firestore module (gstatic in the page, "firebase/firestore" in node).
// What it contains: every season doc; every beer whose reveal time has passed
// (unrevealed beers cannot be read by anyone, admins included, so they are
// counted but never included); every member's display name; every review the
// admin may read. With ADMIN_READS_RUNNING_SEASON false (provisional) that is
// every review of finished seasons, and of the running season only the days
// the admin has posted on; the other running-season days are listed in
// notIncluded.runningSeasonReviews with the reason.
// What it does not contain: invites (clients can never read them), the admins
// list (only the exporting admin's own uid), Auth accounts.

import { DAYS, revealAt, seasonFinished } from "./season.js";

export const LEFT_OUT_REASON = "an organizer can read a running season's reviews of a day only after posting their own review for that day, until the season is finished";

export const BACKUP_FORMAT = "beeradvent-backup";
export const BACKUP_VERSION = 1;

const iso = (t) => (t && typeof t.toDate === "function" ? t.toDate().toISOString() : null);

export async function collectBackup(F, db, { now = Date.now(), uid = null, project = "" } = {}) {
  const seasons = {};
  let unrevealed = 0;
  const seasonSnap = await F.getDocs(F.collection(db, "seasons"));
  for (const s of seasonSnap.docs) {
    if (!/^[0-9]{4}$/.test(s.id)) continue;
    const year = Number(s.id);
    const beers = {};
    const days = [];
    for (let d = 1; d <= DAYS; d++) {
      if (revealAt(year, d) <= now) days.push(d); else unrevealed++;
    }
    const snaps = await Promise.allSettled(days.map((d) => F.getDoc(F.doc(db, "seasons", s.id, "beers", String(d)))));
    snaps.forEach((r, i) => {
      if (r.status === "fulfilled" && r.value.exists()) beers[days[i]] = r.value.data().name;
      else if (r.status === "rejected") {
        if (r.reason && r.reason.code === "permission-denied") unrevealed++; // server clock behind this one
        else throw r.reason;
      }
    });
    seasons[s.id] = { updated: iso(s.data().updated), beers };
  }
  const members = {};
  (await F.getDocs(F.collection(db, "members"))).forEach((m) => { members[m.id] = { name: m.data().name }; });
  const reviews = [];
  const add = (r) => {
    const p = r.ref.path.split("/"); // years/Y/days/D/reviews/U
    if (p.length !== 6 || p[0] !== "years" || p[2] !== "days") return;
    const x = r.data();
    reviews.push({
      year: Number(p[1]), day: Number(p[3]), uid: p[5], name: x.name, stars: x.stars,
      comment: x.comment, created: iso(x.created), updated: iso(x.updated),
    });
  };
  const leftOut = {};
  let all = null;
  try {
    all = await F.getDocs(F.collectionGroup(db, "reviews")); // allowed only with ADMIN_READS_RUNNING_SEASON true
  } catch (e) {
    if (!(e && e.code === "permission-denied")) throw e;
  }
  if (all) {
    all.forEach(add);
  } else {
    // One query per revealed day. Years: every saved season, and every year
    // from the oldest of those (or last year) up to this one, so a season
    // without a saved list (the first one) is still covered.
    const thisYear = new Date(now).getUTCFullYear();
    const years = new Set(Object.keys(seasons).map(Number).filter((y) => y <= thisYear));
    const oldest = Math.min(thisYear - 1, ...years);
    for (let y = oldest; y <= thisYear; y++) years.add(y);
    for (const y of [...years].sort((a, b) => a - b)) {
      const days = [];
      for (let d = 1; d <= DAYS; d++) if (revealAt(y, d) <= now) days.push(d);
      const res = await Promise.allSettled(days.map((d) => F.getDocs(F.collection(db, "years", String(y), "days", String(d), "reviews"))));
      res.forEach((r, i) => {
        if (r.status === "fulfilled") r.value.forEach(add);
        else if (r.reason && r.reason.code === "permission-denied" && !seasonFinished(y, now)) (leftOut[y] = leftOut[y] || []).push(days[i]);
        else throw r.reason;
      });
    }
  }
  reviews.sort((a, b) => (a.year - b.year) || (a.day - b.day) || String(a.created).localeCompare(String(b.created)));
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date(now).toISOString(),
    project,
    admins: uid ? [uid] : [],
    seasons,
    members,
    reviews,
    notIncluded: {
      unrevealedBeers: unrevealed,
      runningSeasonReviews: Object.entries(leftOut).map(([year, days]) => ({ year: Number(year), days, reason: LEFT_OUT_REASON })),
      invites: "never readable by clients",
      authAccounts: "live in Firebase Auth",
    },
  };
}

export function backupSummary(b) {
  const beers = Object.values(b.seasons).reduce((n, s) => n + Object.keys(s.beers).length, 0);
  return {
    beers, members: Object.keys(b.members).length, reviews: b.reviews.length, years: Object.keys(b.seasons).length,
    leftOut: b.notIncluded.runningSeasonReviews || [],
  };
}
