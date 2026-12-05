// Independent review: attacks on firestore.rules beyond tests/js/rules.test.mjs.
// Run against the emulator:
//   sh scripts/firebase.sh emulators:exec --project demo-beeradvent --only firestore \
//     "node --test --test-concurrency=1 tests/js/rules.attack.test.mjs"
//
// Naming:
//   "HOLDS: ..."    the attack is blocked today; the test passes.
//   "FINDING: ..."  asserts the SAFE behavior, so it FAILS against today's
//                   rules and should pass once the finding is fixed.
//   "EXPOSURE: ..." documents current behavior that is a known limit of the
//                   design (passes today); the report explains the risk.
//   "HOLDS (fixed): ..." was a FINDING; the fix landed and it now passes.
// Made-up names only.

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { initializeTestEnvironment, assertSucceeds, assertFails } from "@firebase/rules-unit-testing";
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, getDocs, collection, collectionGroup,
  query, where, orderBy, limit, serverTimestamp, Timestamp, setLogLevel, documentId,
} from "firebase/firestore";

setLogLevel("silent");

const RULES = readFileSync(new URL("../../firestore.rules", import.meta.url), "utf8");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const PASSCODE = "made up test passcode";
const HASH = sha(PASSCODE);
const NEW_HASH = sha("a rotated passcode");
const PAST_YEAR = new Date().getUTCFullYear() - 1;
const Y = String(PAST_YEAR);

// v2: last year is a finished season (open archive for members) under the
// real rules. Tests about "post yours first" use envPre: the same rules with
// only seasonFinished() switched off, so last year behaves like a running
// season year-round. The archive itself is attacked in rules.v2.test.mjs.
const ARCHIVE_FN = "function seasonFinished(y) { return request.time >= timestamp.date(y + 1, 1, 1); }";
const RULES_NO_ARCHIVE = RULES.replace(ARCHIVE_FN, "function seasonFinished(y) { return false; }");

let env, envPre;
before(async () => {
  assert.notEqual(RULES_NO_ARCHIVE, RULES);
  env = await initializeTestEnvironment({ projectId: "demo-rules-attack", firestore: { rules: RULES } });
  envPre = await initializeTestEnvironment({ projectId: "demo-rules-attack-pre", firestore: { rules: RULES_NO_ARCHIVE } });
});
after(async () => { await env.cleanup(); await envPre.cleanup(); });
beforeEach(async () => {
  for (const e of [env, envPre]) {
    await e.clearFirestore();
    await e.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "invites", HASH), { note: "test invite" });
      await setDoc(doc(ctx.firestore(), "admins", "admin1"), { note: "test admin" });
    });
  }
});

let db = (uid) => env.authenticatedContext(uid).firestore();
const NAMES = { alice: "Tester A", bob: "Tester B", mallory: "Tester M", admin1: "Tester Admin" };
const reviewRef = (d, uid, year = Y, day = "5") => doc(d, "years", year, "days", day, "reviews", uid);
const reviewData = (uid, over = {}, year = PAST_YEAR, day = 5) => ({
  uid, name: NAMES[uid], year, day, stars: 4, comment: "Fine.",
  created: serverTimestamp(), updated: serverTimestamp(), ...over,
});
async function join(uid, name = NAMES[uid], invite = HASH) {
  await assertSucceeds(setDoc(doc(db(uid), "members", uid), { name, invite }));
}
async function post(uid, year = Y, day = "5", over = {}) {
  await assertSucceeds(setDoc(reviewRef(db(uid), uid, year, day), reviewData(uid, over, Number(year), Number(day))));
}

// ---------------- findings ----------------

test("HOLDS (fixed): a member cannot rename to another member's display name and post as them", async () => {
  await join("alice");
  await join("mallory");
  await post("alice");
  // Rules only require review.name == poster's own member name, and names are
  // neither unique nor locked, so renaming defeats the "no posting under
  // someone else's name" hardening.
  const renamed = await updateDoc(doc(db("mallory"), "members", "mallory"), { name: NAMES.alice }).then(() => true, () => false);
  const posted = renamed && await setDoc(reviewRef(db("mallory"), "mallory"),
    reviewData("mallory", { name: NAMES.alice, stars: 1, comment: "Awful." })).then(() => true, () => false);
  assert.equal(posted, false, "mallory posted a 1-star review displayed under alice's name");
});

test("EXPOSURE: a member can join under another member's name in the first place", async () => {
  // Awaiting owner decision (duplicate display names). Current behavior asserted.
  await join("alice");
  const ok = await setDoc(doc(db("mallory"), "members", "mallory"), { name: NAMES.alice, invite: HASH }).then(() => true, () => false);
  assert.equal(ok, true, "duplicate display name is currently accepted at join");
});

test("EXPOSURE: deleting (rotating) the invite does not revoke anyone who already joined", async () => {
  // Awaiting owner decision (invite revocation). Current behavior asserted.
  // Remedy today: delete that person's members doc.
  await join("mallory");
  // Owner learns the passcode leaked, deletes the invite and creates a new one.
  await env.withSecurityRulesDisabled(async (ctx) => {
    await deleteDoc(doc(ctx.firestore(), "invites", HASH));
    await setDoc(doc(ctx.firestore(), "invites", NEW_HASH), { note: "rotated" });
  });
  const ok = await setDoc(reviewRef(db("mallory"), "mallory"), reviewData("mallory")).then(() => true, () => false);
  assert.equal(ok, true, "a member who joined with a deleted invite can currently still post");
});

test("HOLDS (fixed): display names that are blank or invisible to a reader are refused", async () => {
  const bad = ["   ", "​", "‮evil", "\n\n\n", "\u0000"];
  const accepted = [];
  for (const [i, name] of bad.entries()) {
    const uid = "u" + i;
    const ok = await setDoc(doc(db(uid), "members", uid), { name, invite: HASH }).then(() => true, () => false);
    if (ok) accepted.push(JSON.stringify(name));
  }
  assert.deepEqual(accepted, [], "accepted names: " + accepted.join(", "));
});

// ---------------- exposures (known limits; documented, pass today) ----------------

test("EXPOSURE: passcode guessing is an online oracle with no lockout from one uid", async () => {
  // 300 wrong guesses in a row from one anonymous uid, then the right one.
  // Every attempt also costs the owner one billed read (the exists() check).
  const tries = [];
  for (let i = 0; i < 300; i++) {
    tries.push(setDoc(doc(db("mallory"), "members", "mallory"), { name: "Guesser", invite: sha("guess" + i) }).then(() => true, () => false));
  }
  const results = await Promise.all(tries);
  assert.equal(results.filter(Boolean).length, 0);
  await assertSucceeds(setDoc(doc(db("mallory"), "members", "mallory"), { name: "Guesser", invite: HASH }));
});

test("EXPOSURE: one person with many anonymous uids gets many reviews (ballot stuffing, throwaway peeks)", async () => {
  for (let i = 0; i < 10; i++) {
    const uid = "sock" + i;
    await assertSucceeds(setDoc(doc(db(uid), "members", uid), { name: "Sock " + i, invite: HASH }));
    await assertSucceeds(setDoc(reviewRef(db(uid), uid), { ...reviewData(uid), name: "Sock " + i, stars: 5 }));
  }
  const snap = await getDocs(collection(db("sock0"), "years", Y, "days", "5", "reviews"));
  assert.equal(snap.size, 10);
});

test("HOLDS (fixed): a member cannot write reviews into old years (only this year and last year)", async () => {
  await join("alice");
  for (const [year, day] of [["2000", "1"], ["2013", "24"], [String(PAST_YEAR - 1), "5"]]) {
    await assertFails(setDoc(reviewRef(db("alice"), "alice", year, day), reviewData("alice", {}, Number(year), Number(day))), year);
  }
  await post("alice", Y, "1");
});

test("EXPOSURE: unlimited edits on one review (write quota burn by an insider)", async () => {
  await join("alice");
  await post("alice");
  for (let i = 0; i < 50; i++) {
    await assertSucceeds(updateDoc(reviewRef(db("alice"), "alice"), { stars: (i % 5) + 1, updated: serverTimestamp() }));
  }
});

// ---------------- length semantics ----------------

test("HOLDS: length caps count UTF-16 units in the emulator, the same as the client's .length and maxlength", async () => {
  // Emulator result only; production rules were not tested (see report).
  await join("alice");
  const ref = reviewRef(db("alice"), "alice");
  await post("alice");
  for (const [c, cap] of [["\u00e9", 500], ["\u6f22", 500], ["\u{1F37A}", 250]]) {
    await assertSucceeds(updateDoc(ref, { comment: c.repeat(cap), updated: serverTimestamp() }), cap + " x " + c);
    await assertFails(updateDoc(ref, { comment: c.repeat(cap + 1), updated: serverTimestamp() }), (cap + 1) + " x " + c);
  }
  await assertSucceeds(setDoc(doc(db("bob"), "members", "bob"), { name: "\u{1F37A}".repeat(20), invite: HASH }));
  await assertFails(setDoc(doc(db("carol"), "members", "carol"), { name: "\u{1F37A}".repeat(21), invite: HASH }));
});

// ---------------- held ----------------

test("HOLDS: no read of others before posting, by get, by every query shape, or by collection group (running season; archive off)", async () => {
  const saved = db;
  db = (uid) => envPre.authenticatedContext(uid).firestore();
  try {
  await join("alice");
  await join("bob");
  await post("alice");
  const b = db("bob");
  const col = collection(b, "years", Y, "days", "5", "reviews");
  await assertFails(getDoc(reviewRef(b, "alice")));
  await assertFails(getDocs(col));
  await assertFails(getDocs(query(col, limit(1))));
  await assertFails(getDocs(query(col, orderBy("stars"))));
  await assertFails(getDocs(query(col, where("uid", "==", "bob"))));
  await assertFails(getDocs(query(col, where(documentId(), "==", "bob"))));
  await assertFails(getDocs(query(col, where("stars", ">=", 1))));
  await assertFails(getDocs(collectionGroup(b, "reviews")));
  await assertFails(getDocs(query(collectionGroup(b, "reviews"), where("uid", "==", "bob"))));
  await assertFails(getDocs(collection(b, "years")));
  await assertFails(getDocs(collection(b, "years", Y, "days")));
  // v2 CHANGED: before v2 an admin was not exempt. Now an admin may LIST
  // reviews (for the backup), so the list succeeds; a single-document get is
  // still refused until the admin posts.
  await join("admin1");
  await assertSucceeds(getDocs(collection(db("admin1"), "years", Y, "days", "5", "reviews")));
  await assertSucceeds(getDocs(collectionGroup(db("admin1"), "reviews")));
  await assertFails(getDoc(reviewRef(db("admin1"), "alice")));
  } finally { db = saved; }
});

test("HOLDS: posting a review on a non-canonical path cannot unlock the canonical day", async () => {
  await join("bob");
  await assertFails(setDoc(doc(db("bob"), "years", Y, "days", "05", "reviews", "bob"), reviewData("bob")));
  await assertFails(setDoc(doc(db("bob"), "years", " " + Y, "days", "5", "reviews", "bob"), reviewData("bob")));
  await assertFails(setDoc(doc(db("bob"), "years", "02025", "days", "5", "reviews", "bob"), reviewData("bob")));
});

test("HOLDS: invite existence cannot be probed through reads or other paths", async () => {
  await join("alice");
  const a = db("alice");
  await assertFails(getDoc(doc(a, "invites", HASH)));
  await assertFails(getDoc(doc(a, "invites", sha("x"))));
  await assertFails(getDocs(collection(a, "invites")));
  await assertFails(getDocs(collectionGroup(a, "invites")));
  // Path-shaped or uppercase invite values are rejected before exists().
  for (const inv of [HASH.toUpperCase(), "../invites/" + HASH, HASH + "/x", HASH.slice(0, 63), ""]) {
    await assertFails(setDoc(doc(db("mallory"), "members", "mallory"), { name: "M", invite: inv }));
  }
});

test("HOLDS: member and admin tampering", async () => {
  await join("alice");
  const a = db("alice");
  const me = doc(a, "members", "alice");
  await assertFails(updateDoc(me, { admin: true }));
  await assertFails(updateDoc(me, { invite: sha("x") }));
  await assertFails(updateDoc(me, { name: "x".repeat(41) }));
  await assertFails(updateDoc(me, { name: 42 }));
  await assertFails(setDoc(doc(a, "admins", "alice"), { note: "me" }));
  await assertFails(setDoc(doc(a, "members", "bob"), { name: "B", invite: HASH }));
  await assertFails(updateDoc(doc(a, "members", "admin1"), { name: "x" }));
  await assertFails(getDocs(collection(a, "members")));
  await assertFails(getDocs(collection(a, "admins")));
  await assertFails(deleteDoc(me));
  await assertFails(setDoc(doc(a, "years", Y), { x: 1 }));
  await assertFails(setDoc(doc(a, "years", Y, "days", "5"), { x: 1 }));
  await assertFails(setDoc(doc(a, "anything", "x"), { x: 1 }));
});

test("HOLDS: forged review fields on create", async () => {
  await join("alice");
  await join("bob");
  const ref = reviewRef(db("alice"), "alice");
  const bad = [
    { name: NAMES.bob },
    { uid: "bob" },
    { year: String(PAST_YEAR) },
    { day: "5" },
    { day: 5.5 },
    { stars: 4.5 },
    { stars: "5" },
    { stars: 0 },
    { stars: 6 },
    { comment: null },
    { comment: ["a"] },
    { comment: { a: 1 } },
    { created: Timestamp.fromMillis(0) },
    { updated: Timestamp.fromMillis(Date.now() + 1e9) },
    { extra: "x" },
    { admin: true },
  ];
  for (const over of bad) await assertFails(setDoc(ref, reviewData("alice", over)), JSON.stringify(over));
  const noComment = reviewData("alice"); delete noComment.comment;
  await assertFails(setDoc(ref, noComment));
});

test("HOLDS: update tricks on an existing review", async () => {
  await join("alice");
  await join("bob");
  await post("alice");
  await post("bob");
  const ref = reviewRef(db("alice"), "alice");
  await assertFails(updateDoc(ref, { name: NAMES.bob, updated: serverTimestamp() }));
  await assertFails(updateDoc(ref, { updated: Timestamp.fromMillis(0) }));
  await assertFails(updateDoc(reviewRef(db("bob"), "alice"), { stars: 1, updated: serverTimestamp() }));
  await assertFails(deleteDoc(reviewRef(db("bob"), "alice")));
  await assertFails(setDoc(ref, { stars: 1, updated: serverTimestamp() }));
  await assertFails(setDoc(ref, { comment: 5, updated: serverTimestamp() }, { merge: true }));
  await assertFails(setDoc(ref, { uid: "bob", updated: serverTimestamp() }, { merge: true }));
});

test("HOLDS: unrevealed days of next year, for every day", async () => {
  await join("alice");
  const fy = String(PAST_YEAR + 2);
  for (let d = 1; d <= 24; d++) {
    await assertFails(setDoc(reviewRef(db("alice"), "alice", fy, String(d)), reviewData("alice", {}, Number(fy), d)));
  }
});
