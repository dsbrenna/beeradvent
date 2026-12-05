// Firestore security rules tests. Run against the emulator:
//   npm run test:rules
// Uses made-up names only. Dates are chosen from the real clock (the emulator
// uses its real request.time), so "revealed" and "unrevealed" are real checks.

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from "@firebase/rules-unit-testing";
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, getDocs, collection,
  collectionGroup, query, where, serverTimestamp, Timestamp, setLogLevel,
} from "firebase/firestore";

setLogLevel("silent"); // denied writes are expected here; keep the output readable

const RULES_PATH = new URL("../../firestore.rules", import.meta.url);
const REVIEWS_JS = new URL("../../site/reviews.js", import.meta.url);
const RULES = readFileSync(RULES_PATH, "utf8");

const PASSCODE = "made up test passcode";
const HASH = createHash("sha256").update(PASSCODE).digest("hex");
const WRONG_HASH = createHash("sha256").update("not the passcode").digest("hex");

// When reviews open for Dec `day` of `year`. At reveal: 23:00 UTC on Dec day-2
// (LEAD_DAYS = 2). On the beer's own day: 06:00 UTC on Dec day (midnight Central).
const revealAt = (year, day) => Date.UTC(year, 11, day - 2, 23, 0, 0);
const ownDayAt = (year, day) => Date.UTC(year, 11, day, 6, 0, 0);
const NOW = Date.now();
// A year whose beers are all revealed (last year), and a day that is not yet revealed.
const PAST_YEAR = new Date(NOW).getUTCFullYear() - 1;
const FUTURE_YEAR = new Date(NOW).getUTCFullYear() + 1;
const Y = String(PAST_YEAR);

function envFor(projectId, rules) {
  return initializeTestEnvironment({ projectId, firestore: { rules } });
}

// v2: finished seasons (from Jan 1 of the next year) are an open archive for
// members, so last year's reviews are readable without posting under the real
// rules. The "post yours first" tests below therefore run twice: against RULES
// with only seasonFinished() switched off (envPre, so last year behaves like a
// running season and the test works year-round), and, where the real clock
// allows, against the real RULES on the current season (tests/js/rules.v2.test.mjs).
const ARCHIVE_FN = "function seasonFinished(y) { return request.time >= timestamp.date(y + 1, 1, 1); }";
const RULES_NO_ARCHIVE = RULES.replace(ARCHIVE_FN, "function seasonFinished(y) { return false; }");

let env, envPre;
before(async () => {
  assert.notEqual(RULES_NO_ARCHIVE, RULES, "archive function not found in firestore.rules");
  env = await envFor("demo-rules-main", RULES);
  envPre = await envFor("demo-rules-prearchive", RULES_NO_ARCHIVE);
});
after(async () => { await env.cleanup(); await envPre.cleanup(); });
beforeEach(async () => {
  for (const e of [env, envPre]) {
    await e.clearFirestore();
    await e.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "invites", HASH), { note: "test invite" });
      await setDoc(doc(db, "admins", "admin1"), { note: "test admin" });
    });
  }
});

const db = (uid, e = env) => e.authenticatedContext(uid).firestore();
const anon = () => env.unauthenticatedContext().firestore();
const NAMES = { alice: "Tester A", bob: "Tester B", carol: "Tester C", admin1: "Tester Admin" };

async function join(uid, name = NAMES[uid], e = env) {
  await assertSucceeds(setDoc(doc(db(uid, e), "members", uid), { name, invite: HASH }));
}
function reviewRef(d, uid, year = Y, day = "5") {
  return doc(d, "years", year, "days", day, "reviews", uid);
}
function reviewData(uid, over = {}, year = PAST_YEAR, day = 5) {
  return {
    uid, name: NAMES[uid], year, day, stars: 4, comment: "Nice and crisp.",
    created: serverTimestamp(), updated: serverTimestamp(), ...over,
  };
}
async function post(uid, year = Y, day = "5", over = {}, e = env) {
  await assertSucceeds(setDoc(reviewRef(db(uid, e), uid, year, day), reviewData(uid, over, Number(year), Number(day))));
}

// ---------- config mirror ----------

test("rules settings mirror REVIEWS_CONFIG in site/reviews.js", () => {
  const js = readFileSync(REVIEWS_JS, "utf8");
  const pick = (re, src) => { const m = src.match(re); assert.ok(m, "missing " + re); return m[1]; };
  const pairs = [
    ["EDIT_AFTER_POST", "editAfterPost"],
    ["COMMENT_MAX_CHARS", "commentMaxChars"],
    ["ADMIN_CAN_DELETE", "adminCanDelete"],
    ["COMMENT_REQUIRED", "commentRequired"],
    ["NAME_MAX_CHARS", "nameMaxChars"],
    ["REVIEWS_OPEN_AT_REVEAL", "reviewsOpenAtReveal"],
    ["ADMIN_READS_RUNNING_SEASON", "adminReadsRunningSeason"],
    ["LEAD_DAYS", "leadDays"],
  ];
  for (const [jsKey, fn] of pairs) {
    const jsVal = pick(new RegExp(jsKey + ":\\s*([\\w]+)"), js);
    const ruleVal = pick(new RegExp("function " + fn + "\\(\\)\\s*\\{\\s*return\\s+(\\w+);"), RULES);
    assert.equal(jsVal, ruleVal, `${jsKey} (${jsVal}) != ${fn}() (${ruleVal})`);
  }
  // The lead also lives in the reveal scripts and the calendar page.
  const py = readFileSync(new URL("../../src/send_beer.py", import.meta.url), "utf8");
  const season = readFileSync(new URL("../../site/season.js", import.meta.url), "utf8");
  const rulesLead = pick(/function leadDays\(\)\s*\{\s*return\s+(\d+);/, RULES);
  assert.equal(pick(/^LEAD_DAYS = (\d+)/m, py), rulesLead, "send_beer.py LEAD_DAYS");
  assert.equal(pick(/export const LEAD_DAYS = (\d+);/, season), rulesLead, "site/season.js LEAD_DAYS");
  assert.equal(pick(/export const BEER_NAME_MAX_CHARS = (\d+);/, season),
    pick(/function beerNameMaxChars\(\)\s*\{\s*return\s+(\d+);/, RULES), "beer name cap");
  assert.equal(rulesLead, "2");
});

// ---------- joining ----------

test("wrong passcode cannot join", async () => {
  await assertFails(setDoc(doc(db("alice"), "members", "alice"), { name: "Tester A", invite: WRONG_HASH }));
});

test("right passcode can join", async () => {
  await join("alice");
  await assertSucceeds(getDoc(doc(db("alice"), "members", "alice")));
});

test("signed-out user cannot join", async () => {
  await assertFails(setDoc(doc(anon(), "members", "alice"), { name: "Tester A", invite: HASH }));
});

test("cannot join as someone else's uid", async () => {
  await assertFails(setDoc(doc(db("alice"), "members", "bob"), { name: "Tester B", invite: HASH }));
});

test("member doc validation: name bounds, invite format, no extra fields", async () => {
  const m = (data) => setDoc(doc(db("alice"), "members", "alice"), data);
  await assertFails(m({ name: "", invite: HASH }));
  await assertFails(m({ name: "x".repeat(41), invite: HASH }));
  await assertFails(m({ name: 7, invite: HASH }));
  await assertFails(m({ name: "Tester A", invite: HASH.toUpperCase() }));
  await assertFails(m({ name: "Tester A", invite: "../admins/alice" }));
  await assertFails(m({ name: "Tester A" }));
  await assertFails(m({ name: "Tester A", invite: HASH, admin: true }));
  await assertSucceeds(m({ name: "x".repeat(40), invite: HASH }));
});

test("invites are not readable, listable or writable by clients", async () => {
  await join("alice");
  await assertFails(getDoc(doc(db("alice"), "invites", HASH)));
  await assertFails(getDocs(collection(db("alice"), "invites")));
  await assertFails(setDoc(doc(db("alice"), "invites", WRONG_HASH), { x: 1 }));
  await assertFails(deleteDoc(doc(db("alice"), "invites", HASH)));
});

test("members: only your own doc is readable; no rename, no invite change, no delete", async () => {
  await join("alice");
  await join("bob");
  await assertFails(getDoc(doc(db("alice"), "members", "bob")));
  await assertFails(getDocs(collection(db("alice"), "members")));
  await assertFails(updateDoc(doc(db("alice"), "members", "alice"), { name: "Tester A2" }));
  await assertFails(setDoc(doc(db("alice"), "members", "alice"), { name: "Tester A2", invite: HASH }));
  await assertFails(updateDoc(doc(db("alice"), "members", "alice"), { invite: WRONG_HASH }));
  await assertFails(updateDoc(doc(db("alice"), "members", "bob"), { name: "Hijack" }));
  await assertFails(deleteDoc(doc(db("alice"), "members", "alice")));
});

test("admins: own doc readable, nothing listable or writable", async () => {
  await assertSucceeds(getDoc(doc(db("admin1"), "admins", "admin1")));
  await assertSucceeds(getDoc(doc(db("alice"), "admins", "alice")));
  await assertFails(getDoc(doc(db("alice"), "admins", "admin1")));
  await assertFails(getDocs(collection(db("alice"), "admins")));
  await assertFails(setDoc(doc(db("alice"), "admins", "alice"), { x: 1 }));
});

// ---------- writing reviews ----------

test("non-member cannot write a review", async () => {
  await assertFails(setDoc(reviewRef(db("carol"), "carol"), reviewData("carol")));
});

test("signed-out user cannot write a review", async () => {
  await assertFails(setDoc(reviewRef(anon(), "alice"), reviewData("alice")));
});

test("member can write their own review for a revealed day", async () => {
  await join("alice");
  await post("alice");
});

test("cannot write someone else's review", async () => {
  await join("alice");
  await join("bob");
  // Bob's doc id, Bob's uid field, written by Alice.
  await assertFails(setDoc(reviewRef(db("alice"), "bob"), reviewData("bob")));
  // Bob's doc id, Alice's data.
  await assertFails(setDoc(reviewRef(db("alice"), "bob"), reviewData("alice")));
  // Own doc id but uid field claims Bob.
  await assertFails(setDoc(reviewRef(db("alice"), "alice"), reviewData("alice", { uid: "bob" })));
});

test("cannot use another member's display name", async () => {
  await join("alice");
  await assertFails(setDoc(reviewRef(db("alice"), "alice"), reviewData("alice", { name: "Tester B" })));
});

test("cannot review an unrevealed day (real request.time)", async () => {
  await join("alice");
  // Next year's Dec 1 is always in the future.
  const fy = String(FUTURE_YEAR);
  await assertFails(setDoc(reviewRef(db("alice"), "alice", fy, "1"), reviewData("alice", {}, FUTURE_YEAR, 1)));
  // Every day of the current year that is not yet revealed by the real clock.
  const cy = new Date(NOW).getUTCFullYear();
  let checkedFuture = 0, checkedPast = 0;
  for (let day = 1; day <= 24; day++) {
    const at = revealAt(cy, day);
    // Skip a minute either side of the boundary to avoid flakes.
    if (Math.abs(at - Date.now()) < 60000) continue;
    const ref = reviewRef(db("alice"), "alice", String(cy), String(day));
    if (at > Date.now()) { await assertFails(setDoc(ref, reviewData("alice", {}, cy, day))); checkedFuture++; }
    else { await assertSucceeds(setDoc(ref, reviewData("alice", {}, cy, day))); checkedPast++; }
  }
  assert.equal(checkedFuture + checkedPast >= 23, true);
  console.log(`# current-year days checked: ${checkedPast} revealed (allowed), ${checkedFuture} unrevealed (denied)`);
});

test("with REVIEWS_OPEN_AT_REVEAL false, reviews open on the beer's own day (real request.time)", async () => {
  const rules = RULES.replace("function reviewsOpenAtReveal() { return true; }", "function reviewsOpenAtReveal() { return false; }");
  assert.notEqual(rules, RULES);
  const e2 = await envFor("demo-rules-ownday", rules);
  try {
    await e2.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "invites", HASH), {}));
    const d = e2.authenticatedContext("alice").firestore();
    await assertSucceeds(setDoc(doc(d, "members", "alice"), { name: "Tester A", invite: HASH }));
    // Last year: every own day has passed.
    await assertSucceeds(setDoc(reviewRef(d, "alice", Y, "24"), reviewData("alice", {}, PAST_YEAR, 24)));
    const cy = new Date(NOW).getUTCFullYear();
    let open = 0, closed = 0, betweenRevealAndOwnDay = 0;
    for (let day = 1; day <= 24; day++) {
      const at = ownDayAt(cy, day);
      if (Math.abs(at - Date.now()) < 60000) continue;
      if (revealAt(cy, day) <= Date.now() && at > Date.now()) betweenRevealAndOwnDay++;
      const ref = reviewRef(d, "alice", String(cy), String(day));
      if (at > Date.now()) { await assertFails(setDoc(ref, reviewData("alice", {}, cy, day))); closed++; }
      else { await assertSucceeds(setDoc(ref, reviewData("alice", {}, cy, day))); open++; }
    }
    console.log(`# own-day mode, current year: ${open} open, ${closed} closed (${betweenRevealAndOwnDay} of them revealed but not yet their day)`);
  } finally { await e2.clearFirestore(); await e2.cleanup(); }
});

test("day must be 1..24 in canonical form; year must be a 20xx year", async () => {
  await join("alice");
  for (const day of ["0", "25", "05", "-1", "x", "1.0"]) {
    const n = Number(day);
    await assertFails(setDoc(reviewRef(db("alice"), "alice", Y, day), reviewData("alice", {}, PAST_YEAR, Number.isFinite(n) ? n : 1)), "day " + day);
  }
  await assertFails(setDoc(reviewRef(db("alice"), "alice", "abcd", "5"), reviewData("alice")));
  await assertFails(setDoc(reviewRef(db("alice"), "alice", "1999", "5"), reviewData("alice", {}, 1999, 5)));
  await post("alice", Y, "24");
  await post("alice", Y, "1");
});

test("year and day fields must match the path", async () => {
  await join("alice");
  await assertFails(setDoc(reviewRef(db("alice"), "alice"), reviewData("alice", { day: 6 })));
  await assertFails(setDoc(reviewRef(db("alice"), "alice"), reviewData("alice", { year: PAST_YEAR + 1 })));
  await assertFails(setDoc(reviewRef(db("alice"), "alice"), reviewData("alice", { day: "5" })));
});

test("field validation: stars, comment, extra and missing fields, timestamps", async () => {
  await join("alice");
  const w = (over) => setDoc(reviewRef(db("alice"), "alice"), reviewData("alice", over));
  for (const stars of [0, 6, 3.5, "3", null, -1]) await assertFails(w({ stars }), "stars " + stars);
  await assertFails(w({ comment: "x".repeat(501) }));
  await assertFails(w({ comment: 42 }));
  await assertFails(w({ extra: "nope" }));
  const missing = reviewData("alice"); delete missing.comment;
  await assertFails(setDoc(reviewRef(db("alice"), "alice"), missing));
  await assertFails(w({ created: Timestamp.fromMillis(Date.UTC(2020, 0, 1)) }));
  await assertFails(w({ updated: Timestamp.fromMillis(Date.UTC(2020, 0, 1)) }));
  // Each on its own day, since a second setDoc on the same doc is an update.
  for (const [day, stars] of [[7, 1], [8, 5]]) {
    await assertSucceeds(setDoc(reviewRef(db("alice"), "alice", Y, String(day)), reviewData("alice", { stars }, PAST_YEAR, day)));
  }
});

test("comment boundary: exactly the cap is allowed, empty allowed while COMMENT_REQUIRED is false", async () => {
  await join("alice");
  await assertSucceeds(setDoc(reviewRef(db("alice"), "alice"), reviewData("alice", { comment: "x".repeat(500) })));
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => setDoc(doc(ctx.firestore(), "invites", HASH), {}));
  await join("alice");
  await assertSucceeds(setDoc(reviewRef(db("alice"), "alice"), reviewData("alice", { comment: "" })));
});

// ---------- reading reviews ----------

test("cannot read others' reviews before posting your own, by get and by list (running season; archive off)", async () => {
  const e = envPre;
  await join("alice", undefined, e);
  await join("bob", undefined, e);
  await post("alice", Y, "5", {}, e);
  await assertFails(getDoc(reviewRef(db("bob", e), "alice")));
  await assertFails(getDocs(collection(db("bob", e), "years", Y, "days", "5", "reviews")));
  // Own (missing) review is still checkable, which is how the page decides what to show.
  const own = await assertSucceeds(getDoc(reviewRef(db("bob", e), "bob")));
  assert.equal(own.exists(), false);
});

test("non-member and signed-out user cannot read reviews", async () => {
  await join("alice");
  await post("alice");
  await assertFails(getDoc(reviewRef(db("carol"), "alice")));
  await assertFails(getDocs(collection(db("carol"), "years", Y, "days", "5", "reviews")));
  await assertFails(getDocs(collection(anon(), "years", Y, "days", "5", "reviews")));
});

test("after posting, the page's query (unfiltered list of one day) succeeds and returns both", async () => {
  await join("alice");
  await join("bob");
  await post("alice");
  await post("bob", Y, "5", { stars: 2, comment: "Not for me." });
  // This is the exact query site/reviews.js runs: getDocs(collection(db, "years", y, "days", d, "reviews")).
  const snapA = await assertSucceeds(getDocs(collection(db("alice"), "years", Y, "days", "5", "reviews")));
  const snapB = await assertSucceeds(getDocs(collection(db("bob"), "years", Y, "days", "5", "reviews")));
  assert.deepEqual(snapA.docs.map((d) => d.id).sort(), ["alice", "bob"]);
  assert.equal(snapB.size, 2);
  await assertSucceeds(getDoc(reviewRef(db("bob"), "alice")));
});

test("posting for one day does not unlock another day or another year (running season; archive off)", async () => {
  const e = envPre;
  await join("alice", undefined, e);
  await join("bob", undefined, e);
  await post("alice", Y, "5", {}, e);
  await post("alice", Y, "6", {}, e);
  await post("bob", Y, "5", {}, e);
  await assertFails(getDocs(collection(db("bob", e), "years", Y, "days", "6", "reviews")));
  await assertFails(getDoc(reviewRef(db("bob", e), "alice", Y, "6")));
  const otherYear = String(PAST_YEAR - 1);
  await assertFails(getDocs(collection(db("bob", e), "years", otherYear, "days", "5", "reviews")));
});

test("collection group and filtered cross-day queries are denied", async () => {
  await join("alice");
  await post("alice");
  await assertFails(getDocs(collectionGroup(db("alice"), "reviews")));
  await assertFails(getDocs(query(collectionGroup(db("alice"), "reviews"), where("uid", "==", "alice"))));
});

// ---------- edit and delete ----------

test("edit rule: author may change stars, comment, name, updated; nothing else", async () => {
  await join("alice");
  await join("bob");
  await post("alice");
  const ref = reviewRef(db("alice"), "alice");
  await assertSucceeds(updateDoc(ref, { stars: 5, comment: "Better on a second try.", updated: serverTimestamp() }));
  await assertFails(updateDoc(ref, { stars: 5 })); // updated must be refreshed
  await assertFails(updateDoc(ref, { stars: 9, updated: serverTimestamp() }));
  await assertFails(updateDoc(ref, { comment: "x".repeat(501), updated: serverTimestamp() }));
  await assertFails(updateDoc(ref, { uid: "bob", updated: serverTimestamp() }));
  await assertFails(updateDoc(ref, { year: PAST_YEAR - 1, updated: serverTimestamp() }));
  await assertFails(updateDoc(ref, { day: 6, updated: serverTimestamp() }));
  await assertFails(updateDoc(ref, { created: serverTimestamp(), updated: serverTimestamp() }));
  await assertFails(updateDoc(ref, { extra: 1, updated: serverTimestamp() }));
  // Someone else cannot edit it, even after posting their own.
  await post("bob");
  await assertFails(updateDoc(reviewRef(db("bob"), "alice"), { stars: 1, updated: serverTimestamp() }));
  // A second create on top of an existing review is an update, so it obeys the edit rule too.
  await assertFails(setDoc(ref, reviewData("alice", { stars: 1 })));
});

test("a review edit cannot change the name away from the member name", async () => {
  await join("alice");
  await post("alice");
  const ref = reviewRef(db("alice"), "alice");
  await assertFails(updateDoc(ref, { name: "Tester A2", stars: 3, updated: serverTimestamp() }));
  await assertSucceeds(updateDoc(ref, { name: "Tester A", stars: 3, updated: serverTimestamp() }));
});

test("year window: only this year and last year can be created, by request.time", async () => {
  await join("alice");
  // Last year: every day is revealed, and the year is open.
  await post("alice", Y, "9");
  // Two years ago: revealed long ago, but the year is closed.
  const old = PAST_YEAR - 1;
  await assertFails(setDoc(reviewRef(db("alice"), "alice", String(old), "9"), reviewData("alice", {}, old, 9)));
  await assertFails(setDoc(reviewRef(db("alice"), "alice", "2000", "1"), reviewData("alice", {}, 2000, 1)));
});

test("display names: blank, control and invisible characters are refused; real names in any script are fine", async () => {
  const bad = [" ", "   ", "\u200b", "\u200bTester", "\u202eevil", "Tester\nB", "\n\n\n", "\u0000", "Tes\u0000ter",
    "\tTester", "\ufeffTester", "\u2066x\u2069", "\u3164", "\u00a0\u2003", "\u200d", "Tester\u2028B", "x\u00ady"];
  const good = ["Tester A", "\u0417\u043e\u044f", "\u5c71\u7530", "\u0645\u0631\u064a\u0645", "\u{1F37A}",
    "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}", "\u{1F1EC}\u{1F1E7}", "Tester \u{1F37A}", "Jos\u00e9", "a"];
  const results = [];
  for (const [i, name] of [...bad, ...good].entries()) {
    const uid = "n" + i;
    const ok = await setDoc(doc(db(uid), "members", uid), { name, invite: HASH }).then(() => true, () => false);
    results.push([name, ok, i >= bad.length]);
  }
  const wrong = results.filter(([, ok, expect]) => ok !== expect).map(([n, ok]) => JSON.stringify(n) + (ok ? " accepted" : " refused"));
  assert.deepEqual(wrong, []);
});

test("admin delete: admin may delete any review; others, including the author, may not", async () => {
  await join("alice");
  await join("bob");
  await post("alice");
  await post("bob");
  await assertFails(deleteDoc(reviewRef(db("bob"), "alice")));
  await assertFails(deleteDoc(reviewRef(db("alice"), "alice")));
  await assertSucceeds(deleteDoc(reviewRef(db("admin1"), "alice")));
  let stillThere;
  await env.withSecurityRulesDisabled(async (ctx) => { stillThere = (await getDoc(reviewRef(ctx.firestore(), "alice"))).exists(); });
  assert.equal(stillThere, false);
});

// ---------- the two awaiting-owner switches, flipped ----------

test("with EDIT_AFTER_POST false, edits are denied", async () => {
  const rules = RULES.replace("function editAfterPost() { return true; }", "function editAfterPost() { return false; }");
  assert.notEqual(rules, RULES);
  const e2 = await envFor("demo-rules-noedit", rules);
  try {
    await e2.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "invites", HASH), {}));
    const d = e2.authenticatedContext("alice").firestore();
    await assertSucceeds(setDoc(doc(d, "members", "alice"), { name: "Tester A", invite: HASH }));
    await assertSucceeds(setDoc(reviewRef(d, "alice"), reviewData("alice")));
    await assertFails(updateDoc(reviewRef(d, "alice"), { stars: 1, updated: serverTimestamp() }));
  } finally { await e2.clearFirestore(); await e2.cleanup(); }
});

test("with ADMIN_CAN_DELETE false, admins cannot delete", async () => {
  const rules = RULES.replace("function adminCanDelete() { return true; }", "function adminCanDelete() { return false; }");
  assert.notEqual(rules, RULES);
  const e2 = await envFor("demo-rules-nodelete", rules);
  try {
    await e2.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "invites", HASH), {});
      await setDoc(doc(ctx.firestore(), "admins", "admin1"), {});
    });
    const d = e2.authenticatedContext("alice").firestore();
    await assertSucceeds(setDoc(doc(d, "members", "alice"), { name: "Tester A", invite: HASH }));
    await assertSucceeds(setDoc(reviewRef(d, "alice"), reviewData("alice")));
    await assertFails(deleteDoc(reviewRef(e2.authenticatedContext("admin1").firestore(), "alice")));
  } finally { await e2.clearFirestore(); await e2.cleanup(); }
});
