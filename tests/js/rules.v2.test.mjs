// v2 rules: beer lists in Firestore gated by the real clock, the finished-season
// archive, and the admin backup reads. Run against the emulator:
//   npm run test:rules-v2
// Made-up names only. The emulator's request.time is the real clock and cannot
// be faked, so: "unrevealed" uses next year (always in the future) plus every
// not-yet-revealed day of the current year; "revealed and finished" uses last
// year; "revealed but season still running" exists only from Nov 29 to Dec 31
// of the current year, and those checks log how many days they covered.
//
// Attack-style tests are named as in rules.attack.test.mjs (HOLDS / EXPOSURE).

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { initializeTestEnvironment, assertSucceeds, assertFails } from "@firebase/rules-unit-testing";
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, getDocs, collection, collectionGroup, query, where,
  orderBy, limit, documentId, serverTimestamp, Timestamp, writeBatch, runTransaction, setLogLevel,
} from "firebase/firestore";

setLogLevel("silent");

const RULES = readFileSync(new URL("../../firestore.rules", import.meta.url), "utf8");
const HASH = createHash("sha256").update("made up test passcode").digest("hex");
const NOW = Date.now();
const CY = new Date(NOW).getUTCFullYear();
const PAST = CY - 1;
const FUTURE = CY + 1;
const revealAt = (y, d) => Date.UTC(y, 11, d - 2, 23, 0, 0);
const finished = (y) => Date.now() >= Date.UTC(y + 1, 0, 1);
const running = (y) => revealAt(y, 1) <= Date.now() && !finished(y);
const SECRET = (d) => `Secret Test Brew ${String(d).padStart(2, "0")}`;

let env;
before(async () => { env = await initializeTestEnvironment({ projectId: "demo-rules-v2", firestore: { rules: RULES } }); });
after(async () => { await env.cleanup(); });
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "invites", HASH), { note: "test invite" });
    await setDoc(doc(ctx.firestore(), "admins", "admin1"), { note: "test admin" });
  });
});

const db = (uid) => env.authenticatedContext(uid).firestore();
const anon = () => env.unauthenticatedContext().firestore();
const NAMES = { alice: "Tester A", bob: "Tester B", carol: "Tester C", admin1: "Tester Admin" };
async function join(uid) { await assertSucceeds(setDoc(doc(db(uid), "members", uid), { name: NAMES[uid], invite: HASH })); }
const beerRef = (d, year, day) => doc(d, "seasons", String(year), "beers", String(day));
const seasonRef = (d, year) => doc(d, "seasons", String(year));
const beer = (year, day, name = SECRET(day)) => ({ year, day, name });
const season = (year) => ({ year, days: 24, updated: serverTimestamp() });

// Seed a full list with rules off (as if the organizer had saved it).
async function seed(year) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    await setDoc(seasonRef(f, year), { year, days: 24, updated: Timestamp.now() });
    for (let d = 1; d <= 24; d++) await setDoc(beerRef(f, year, d), beer(year, d));
  });
}
async function reviewAs(uid, year, day, over = {}) {
  return setDoc(doc(db(uid), "years", String(year), "days", String(day), "reviews", uid), {
    uid, name: NAMES[uid], year, day, stars: 4, comment: "Made-up.", created: serverTimestamp(), updated: serverTimestamp(), ...over,
  });
}
async function seedReview(uid, year, day, stars = 4) {
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "years", String(year), "days", String(day), "reviews", uid), {
    uid, name: NAMES[uid], year, day, stars, comment: "Made-up.", created: Timestamp.now(), updated: Timestamp.now(),
  }));
}
const errOf = (p) => p.then(() => null, (e) => e);

// ---------- seasons ----------

test("seasons: anyone can get and list (no names in them); only admins write, with exact shape", async () => {
  await seed(PAST);
  await assertSucceeds(getDoc(seasonRef(anon(), PAST)));
  await assertSucceeds(getDocs(collection(anon(), "seasons")));
  await join("alice");
  await assertFails(setDoc(seasonRef(db("alice"), FUTURE), season(FUTURE)));
  await assertFails(setDoc(seasonRef(anon(), FUTURE), season(FUTURE)));
  const a = db("admin1");
  await assertFails(setDoc(seasonRef(a, FUTURE), { ...season(FUTURE), names: ["x"] }));
  await assertFails(setDoc(seasonRef(a, FUTURE), { ...season(FUTURE), days: 23 }));
  await assertFails(setDoc(seasonRef(a, FUTURE), { ...season(FUTURE), year: CY }));
  await assertFails(setDoc(seasonRef(a, FUTURE), { ...season(FUTURE), updated: Timestamp.fromMillis(0) }));
  await assertFails(setDoc(seasonRef(a, FUTURE), { year: FUTURE, days: 24 }));
  await assertFails(setDoc(doc(a, "seasons", "0" + FUTURE), season(FUTURE)));
  await assertFails(setDoc(seasonRef(a, CY + 2), season(CY + 2)), "more than one year ahead");
  await assertSucceeds(setDoc(seasonRef(a, FUTURE), season(FUTURE)));
  await assertSucceeds(updateDoc(seasonRef(a, FUTURE), { updated: serverTimestamp() }));
  await assertFails(updateDoc(seasonRef(a, FUTURE), { days: 25, updated: serverTimestamp() }));
  await assertFails(updateDoc(seasonRef(db("alice"), FUTURE), { updated: serverTimestamp() }));
  await assertSucceeds(deleteDoc(seasonRef(a, FUTURE)));
});

test("seasons: a finished season can get a list after the fact (archive); a running one cannot be switched", async () => {
  const a = db("admin1");
  await assertSucceeds(setDoc(seasonRef(a, PAST), season(PAST)));
  if (running(CY)) {
    await assertFails(setDoc(seasonRef(a, CY), season(CY)), "running season must stay on revealed.json");
    await seed(CY);
    await assertFails(deleteDoc(seasonRef(a, CY)), "cannot remove a running season's list");
    console.log("# current season is running: create and delete refused");
  } else {
    await assertSucceeds(setDoc(seasonRef(a, CY), season(CY)));
    console.log("# current year not running now: create allowed (running case not exercised)");
  }
});

// ---------- loading a list ----------

test("admin saves season doc and all 24 beers for next year in one batch (the organizer page's write)", async () => {
  const a = db("admin1");
  const batch = writeBatch(a);
  batch.set(seasonRef(a, FUTURE), season(FUTURE));
  for (let d = 1; d <= 24; d++) batch.set(beerRef(a, FUTURE, d), beer(FUTURE, d));
  await assertSucceeds(batch.commit());
  // And replaces the whole list before the season starts (another batch).
  const again = writeBatch(a);
  again.set(seasonRef(a, FUTURE), season(FUTURE));
  for (let d = 1; d <= 24; d++) again.set(beerRef(a, FUTURE, d), beer(FUTURE, d, "Replacement Brew " + d));
  await assertSucceeds(again.commit());
  let stored;
  await env.withSecurityRulesDisabled(async (ctx) => { stored = (await getDocs(collection(ctx.firestore(), "seasons", String(FUTURE), "beers"))).size; });
  assert.equal(stored, 24);
});

test("non-admins cannot write lists: member, signed-out, and a member writing beers into an existing season", async () => {
  await seed(FUTURE);
  await join("alice");
  for (const d of [db("alice"), db("carol"), anon()]) {
    await assertFails(setDoc(beerRef(d, FUTURE, 5), beer(FUTURE, 5, "Hijack")));
    await assertFails(deleteDoc(beerRef(d, FUTURE, 5)));
    const b = writeBatch(d);
    b.set(seasonRef(d, FUTURE), season(FUTURE));
    b.set(beerRef(d, FUTURE, 1), beer(FUTURE, 1));
    await assertFails(b.commit());
  }
  // Admin docs cannot be self-made.
  await assertFails(setDoc(doc(db("alice"), "admins", "alice"), { x: 1 }));
});

test("beer shape: canonical day 1..24, year and day match the path, bounded visible name, no extra fields", async () => {
  await seed(FUTURE);
  const a = db("admin1");
  const w = (day, data) => setDoc(beerRef(a, FUTURE, day), data);
  for (const day of ["0", "25", "05", "-1", "x", "1.0"]) await assertFails(w(day, beer(FUTURE, Number(day) || 1)), "day " + day);
  await assertFails(w(5, beer(FUTURE, 6)));
  await assertFails(w(5, beer(CY, 5)));
  await assertFails(w(5, { ...beer(FUTURE, 5), day: "5" }));
  await assertFails(w(5, { ...beer(FUTURE, 5), extra: 1 }));
  await assertFails(w(5, { year: FUTURE, day: 5 }));
  const zw = String.fromCharCode(0x200b);
  for (const name of ["", " ", zw, "Brew" + String.fromCharCode(0) + "x", "Brew\nNext", "x".repeat(101), 5, null]) {
    await assertFails(w(5, beer(FUTURE, 5, name)), "name " + JSON.stringify(name));
  }
  await assertSucceeds(w(5, beer(FUTURE, 5, "x".repeat(100))));
  await assertSucceeds(w(6, beer(FUTURE, 6, "Brasserie été \u{1F37A} IPA")));
});

test("a beer cannot be written without its season doc (all writes go through the season)", async () => {
  await assertFails(setDoc(beerRef(db("admin1"), FUTURE, 1), beer(FUTURE, 1)));
});

test("blind replace: admin can overwrite an unrevealed beer without reading it", async () => {
  await seed(FUTURE);
  const a = db("admin1");
  await assertSucceeds(setDoc(beerRef(a, FUTURE, 9), beer(FUTURE, 9, "Typo Fixed Brew")));
  await assertFails(getDoc(beerRef(a, FUTURE, 9)), "still unreadable after the fix");
  await assertSucceeds(deleteDoc(beerRef(a, FUTURE, 9)));
});

test("revealed beers of a running season are locked; finished seasons can be fixed (archive)", async () => {
  await seed(PAST);
  await assertSucceeds(setDoc(beerRef(db("admin1"), PAST, 3), beer(PAST, 3, "Archived Brew Fixed")));
  if (running(CY)) {
    await seed(CY);
    let locked = 0, open = 0;
    for (let d = 1; d <= 24; d++) {
      if (Math.abs(revealAt(CY, d) - Date.now()) < 60000) continue;
      const ref = beerRef(db("admin1"), CY, d);
      if (revealAt(CY, d) <= Date.now()) { await assertFails(setDoc(ref, beer(CY, d, "Changed"))); await assertFails(deleteDoc(ref)); locked++; }
      else {
        // Item 7: replacing an unrevealed beer blind is allowed; deleting it is
        // not (it would leave an empty door on its day).
        await assertSucceeds(setDoc(ref, beer(CY, d, "Changed")));
        await assertFails(deleteDoc(ref));
        open++;
      }
    }
    console.log(`# running season: ${locked} revealed days locked, ${open} unrevealed days replaceable but not deletable`);
  } else {
    console.log("# current season not running now: lock of revealed days not exercised");
  }
});

// ---------- reading beers: the time gate ----------

test("HOLDS: an unrevealed beer is unreadable by anyone, admin included, by get, list, query and collection group", async () => {
  await seed(FUTURE);
  await join("alice");
  for (const [who, d] of [["signed-out", anon()], ["member", db("alice")], ["non-member", db("carol")], ["admin", db("admin1")]]) {
    for (const day of [1, 12, 24]) await assertFails(getDoc(beerRef(d, FUTURE, day)), `${who} get ${day}`);
    const col = collection(d, "seasons", String(FUTURE), "beers");
    await assertFails(getDocs(col), who + " list");
    await assertFails(getDocs(query(col, limit(1))), who);
    await assertFails(getDocs(query(col, where("day", "==", 1))), who);
    await assertFails(getDocs(query(col, where("day", "<=", 1))), who);
    await assertFails(getDocs(query(col, where("name", "==", SECRET(1)))), who);
    await assertFails(getDocs(query(col, orderBy("name"))), who);
    await assertFails(getDocs(query(col, where(documentId(), "==", "1"))), who);
    await assertFails(getDocs(collectionGroup(d, "beers")), who + " collection group");
    await assertFails(getDocs(query(collectionGroup(d, "beers"), where("year", "==", FUTURE))), who);
  }
});

test("HOLDS: the current year's beers open exactly by the real clock (get by a signed-out visitor)", async () => {
  await seed(CY);
  let open = 0, closed = 0;
  for (let d = 1; d <= 24; d++) {
    const at = revealAt(CY, d);
    if (Math.abs(at - Date.now()) < 60000) continue;
    if (at <= Date.now()) { const s = await assertSucceeds(getDoc(beerRef(anon(), CY, d))); assert.equal(s.data().name, SECRET(d)); open++; }
    else { await assertFails(getDoc(beerRef(anon(), CY, d))); closed++; }
  }
  assert.ok(open + closed >= 23);
  console.log(`# current year ${CY}: ${open} beers readable, ${closed} refused`);
});

test("revealed beers: readable by anyone signed in or not, one get each; list stays refused; a missing day reads as not found", async () => {
  await seed(PAST);
  await join("alice");
  for (const d of [anon(), db("alice"), db("carol"), db("admin1")]) {
    const s = await assertSucceeds(getDoc(beerRef(d, PAST, 24)));
    assert.equal(s.data().name, SECRET(24));
    await assertFails(getDocs(collection(d, "seasons", String(PAST), "beers")));
  }
  await env.withSecurityRulesDisabled((ctx) => deleteDoc(beerRef(ctx.firestore(), PAST, 7)));
  const missing = await assertSucceeds(getDoc(beerRef(anon(), PAST, 7)));
  assert.equal(missing.exists(), false);
  // Non-canonical path segments are never readable.
  await assertFails(getDoc(doc(anon(), "seasons", String(PAST), "beers", "07")));
  await assertFails(getDoc(doc(anon(), "seasons", "0" + PAST, "beers", "7")));
});

test("HOLDS: the denial for an unrevealed beer says nothing about it: same error whether it exists or not, no name in the message", async () => {
  await seed(FUTURE);
  await env.withSecurityRulesDisabled((ctx) => deleteDoc(beerRef(ctx.firestore(), FUTURE, 8)));
  const a = db("admin1");
  const existing = await errOf(getDoc(beerRef(a, FUTURE, 7)));
  const missing = await errOf(getDoc(beerRef(a, FUTURE, 8)));
  assert.equal(existing.code, "permission-denied");
  assert.equal(missing.code, "permission-denied");
  const norm = (m) => String(m).replace(/\/beers\/\d+/g, "/beers/N").replace(/for '[^']*'/g, "");
  assert.equal(norm(existing.message), norm(missing.message), "the two denials differ");
  for (const e of [existing, missing]) assert.ok(!/Secret Test Brew/.test(String(e.message) + JSON.stringify(e)), "name leaked in error");
  // The get rule depends only on the path and the clock; prove the rule text has no resource reference.
  const m = RULES.match(/match \/beers\/\{day\} \{\s*allow get: if ([^;]*);/);
  assert.ok(m, "beer get rule not found");
  assert.ok(!/resource/.test(m[1]), "beer get rule must not read the document");
});

test("HOLDS: an admin cannot learn an unrevealed beer through writes: transaction read, merge, update with a condition", async () => {
  await seed(FUTURE);
  const a = db("admin1");
  await assertFails(runTransaction(a, async (t) => { const s = await t.get(beerRef(a, FUTURE, 10)); t.set(beerRef(a, FUTURE, 10), s.data()); }));
  // Writes succeed blind; they never return the stored value.
  await assertSucceeds(setDoc(beerRef(a, FUTURE, 10), { name: "Blind Merge" }, { merge: true }));
  await assertFails(getDoc(beerRef(a, FUTURE, 10)));
});

test("HOLDS: reviews cannot exist for an unrevealed beer, so the ranking and the backup cannot carry one", async () => {
  await join("alice");
  for (let d = 1; d <= 24; d++) await assertFails(reviewAs("alice", FUTURE, d));
});

// ---------- archive (finished seasons) ----------

test("archive: in a finished season every member reads every review without posting; non-members still cannot", async () => {
  await join("alice");
  await join("bob");
  await seedReview("alice", PAST, 5, 5);
  await seedReview("carol", PAST, 9, 2);
  const col = (d, day) => collection(d, "years", String(PAST), "days", String(day), "reviews");
  const s = await assertSucceeds(getDocs(col(db("bob"), 5)));
  assert.equal(s.size, 1);
  await assertSucceeds(getDoc(doc(col(db("bob"), 9), "carol")));
  // All 24 days, as the ranking reads them.
  for (let d = 1; d <= 24; d++) await assertSucceeds(getDocs(col(db("bob"), d)));
  await assertFails(getDocs(col(db("carol"), 5)), "non-member");
  await assertFails(getDocs(col(anon(), 5)), "signed out");
  await assertFails(getDocs(collectionGroup(db("bob"), "reviews")), "members still have no collection-group read");
  // Archive reading does not allow writing someone else's review or deleting.
  await assertFails(updateDoc(doc(col(db("bob"), 5), "alice"), { stars: 1, updated: serverTimestamp() }));
  await assertFails(deleteDoc(doc(col(db("bob"), 5), "alice")));
});

test("archive: in the running season, 'post yours first' still holds under the real rules (current-year days only)", async () => {
  await join("alice");
  await join("bob");
  const days = [];
  for (let d = 1; d <= 24; d++) if (revealAt(CY, d) < Date.now() - 60000) days.push(d);
  if (!running(CY) || !days.length) { console.log("# no running-season day now; covered only by the archive-off suites"); return; }
  const d = days[days.length - 1];
  await assertSucceeds(reviewAs("alice", CY, d));
  const col = (x) => collection(x, "years", String(CY), "days", String(d), "reviews");
  await assertFails(getDocs(col(db("bob"))));
  await assertFails(getDoc(doc(col(db("bob")), "alice")));
  await assertSucceeds(reviewAs("bob", CY, d));
  await assertSucceeds(getDocs(col(db("bob"))));
  console.log(`# running season ${CY}, day ${d}: hidden until posted, then readable`);
});

// ---------- admin backup reads ----------

test("backup (ADMIN_READS_RUNNING_SEASON false): an admin lists members and finished-season reviews per day; no collection group", async () => {
  await join("alice");
  await join("bob");
  await seedReview("alice", PAST, 5);
  await seedReview("bob", PAST - 1, 6);
  const a = db("admin1");
  const members = await assertSucceeds(getDocs(collection(a, "members")));
  assert.equal(members.size, 2);
  // The admin is not a member here, so this read comes from the admin clause.
  const s5 = await assertSucceeds(getDocs(collection(a, "years", String(PAST), "days", "5", "reviews")));
  assert.equal(s5.size, 1);
  await assertSucceeds(getDocs(collection(a, "years", String(PAST - 1), "days", "6", "reviews")));
  await assertFails(getDocs(collectionGroup(a, "reviews")), "no collection group while the switch is false");
  await assertFails(getDocs(collection(db("alice"), "members")));
  await assertFails(getDocs(collectionGroup(db("alice"), "reviews")));
  await assertFails(getDocs(collectionGroup(anon(), "reviews")));
  await assertFails(getDocs(collection(a, "invites")));
  await assertFails(getDocs(collection(a, "admins")));
  await assertFails(updateDoc(doc(a, "members", "alice"), { name: "Renamed" }));
});

test("HOLDS (ADMIN_READS_RUNNING_SEASON false): an admin cannot read running-season reviews before posting, by any list", async () => {
  await join("alice");
  await join("admin1");
  const days = [];
  for (let d = 1; d <= 24; d++) if (revealAt(CY, d) < Date.now() - 60000) days.push(d);
  if (!running(CY) || !days.length) { console.log("# no running-season day now; not exercised"); return; }
  const d = days[0];
  await assertSucceeds(reviewAs("alice", CY, d));
  const a = db("admin1");
  const col = collection(a, "years", String(CY), "days", String(d), "reviews");
  await assertFails(getDocs(col));
  await assertFails(getDocs(query(col, where("uid", "==", "alice"))));
  await assertFails(getDocs(collectionGroup(a, "reviews")));
  await assertFails(getDoc(doc(col, "alice")));
  // After posting, the admin reads that day like any member.
  await assertSucceeds(reviewAs("admin1", CY, d));
  await assertSucceeds(getDocs(col));
  console.log(`# running season ${CY}, day ${d}: admin refused until posting`);
});

test("ADMIN_READS_RUNNING_SEASON true (modified copy of the rules): an admin lists every review, running season included", async () => {
  const on = RULES.replace("function adminReadsRunningSeason() { return false; }", "function adminReadsRunningSeason() { return true; }");
  assert.notEqual(on, RULES);
  const e2 = await initializeTestEnvironment({ projectId: "demo-rules-v2-adminread", firestore: { rules: on } });
  try {
    await e2.withSecurityRulesDisabled(async (ctx) => {
      const f = ctx.firestore();
      await setDoc(doc(f, "admins", "admin1"), {});
      for (const [y, d] of [[PAST, 5], [CY, 1]]) {
        await setDoc(doc(f, "years", String(y), "days", String(d), "reviews", "alice"), {
          uid: "alice", name: "Tester A", year: y, day: d, stars: 4, comment: "", created: Timestamp.now(), updated: Timestamp.now(),
        });
      }
    });
    const a = e2.authenticatedContext("admin1").firestore();
    const all = await assertSucceeds(getDocs(collectionGroup(a, "reviews")));
    assert.equal(all.size, 2);
    await assertSucceeds(getDocs(collection(a, "years", String(CY), "days", "1", "reviews")));
    await assertFails(getDoc(doc(a, "years", String(CY), "days", "1", "reviews", "alice")), "single get still refused");
    await assertFails(getDocs(collectionGroup(e2.authenticatedContext("alice").firestore(), "reviews")));
  } finally { await e2.clearFirestore(); await e2.cleanup(); }
});

test("seasonFinished() is pinned: exact text, used only where intended, and probed in the rules engine every day", async () => {
  // A change that opened the running season early (for example comparing with
  // the wrong year) would otherwise only show up from Nov 29 to Dec 31.
  const FN = "function seasonFinished(y) { return request.time >= timestamp.date(y + 1, 1, 1); }";
  assert.equal(RULES.split(FN).length, 2, "seasonFinished() text changed: update the tests and season.js together");
  assert.equal((RULES.match(/function seasonFinished\(/g) || []).length, 1);
  // Probe: the same function in the engine, on a throwaway path added only to this copy.
  const probe = RULES.replace(/\n  \}\n\}\s*$/, "\n    match /probe/{y} { allow get: if seasonFinished(int(y)); }\n  }\n}\n");
  assert.notEqual(probe, RULES, "probe not inserted");
  const e3 = await initializeTestEnvironment({ projectId: "demo-rules-v2-probe", firestore: { rules: probe } });
  try {
    const f = e3.unauthenticatedContext().firestore();
    await assertSucceeds(getDoc(doc(f, "probe", String(CY - 1))), "last year is finished");
    await assertSucceeds(getDoc(doc(f, "probe", String(CY - 5))));
    await assertFails(getDoc(doc(f, "probe", String(CY))), "this year is never finished before next Jan 1");
    await assertFails(getDoc(doc(f, "probe", String(CY + 1))));
  } finally { await e3.cleanup(); }
  // The page uses the same instant.
  const { seasonFinished } = await import("../../site/season.js");
  for (const y of [CY - 1, CY, CY + 1]) assert.equal(seasonFinished(y, Date.now()), Date.now() >= Date.UTC(y + 1, 0, 1));
});

test("HOLDS: the backup cannot include an unrevealed beer: the admin's reads of next year's list all fail", async () => {
  await seed(FUTURE);
  const a = db("admin1");
  await assertSucceeds(getDoc(seasonRef(a, FUTURE)));
  for (let d = 1; d <= 24; d++) await assertFails(getDoc(beerRef(a, FUTURE, d)));
  await assertFails(getDocs(collectionGroup(a, "beers")));
});
