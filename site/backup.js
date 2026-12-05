// Beer Advent backup: everything an admin may read, as one JSON object.
// Used by the organizer page ("Download backup") and by tests/js/tools.test.mjs,
// which restores the result into the emulator with scripts/restore_backup.py.
//
// F is the Firestore module (gstatic in the page, "firebase/firestore" in node).
// What it contains: every season doc; every beer whose reveal time has passed
// (unrevealed beers cannot be read by anyone, admins included, so they are
// counted but never included); every member's display name; every review.
// What it does not contain: invites (clients can never read them), the admins
// list (only the exporting admin's own uid), Auth accounts.

import { DAYS, revealAt } from "./season.js";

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
  (await F.getDocs(F.collectionGroup(db, "reviews"))).forEach((r) => {
    const p = r.ref.path.split("/"); // years/Y/days/D/reviews/U
    if (p.length !== 6 || p[0] !== "years" || p[2] !== "days") return;
    const x = r.data();
    reviews.push({
      year: Number(p[1]), day: Number(p[3]), uid: p[5], name: x.name, stars: x.stars,
      comment: x.comment, created: iso(x.created), updated: iso(x.updated),
    });
  });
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
    notIncluded: { unrevealedBeers: unrevealed, invites: "never readable by clients", authAccounts: "live in Firebase Auth" },
  };
}

export function backupSummary(b) {
  const beers = Object.values(b.seasons).reduce((n, s) => n + Object.keys(s.beers).length, 0);
  return { beers, members: Object.keys(b.members).length, reviews: b.reviews.length, years: Object.keys(b.seasons).length };
}
