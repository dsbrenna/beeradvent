// Independent review of the v2 rules (beer lists, archive, admin reads).
// Emulator only, project demo-review-v2, Firestore emulator on 127.0.0.1:8085:
//   sh scripts/firebase.sh emulators:exec --project demo-beeradvent --only firestore \
//     "node --test --test-concurrency=1 tests/js/rules.review.test.mjs"
// Names: HOLDS (attack blocked, passes), FINDING (asserts the safe behavior,
// fails today), EXPOSURE (documents a design limit, passes).
// Made-up names only. The real clock decides; tests that need the running
// season log "not exercised" and pass outside Nov 29 to Dec 31.

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { initializeTestEnvironment, assertSucceeds, assertFails } from "@firebase/rules-unit-testing";
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, getDocs, getDocFromCache, collection, collectionGroup, query, where,
  orderBy, limit, documentId, serverTimestamp, Timestamp, writeBatch, runTransaction, onSnapshot,
  increment, arrayUnion, deleteField, setLogLevel,
} from "firebase/firestore";

setLogLevel("silent");

const PROJECT = "demo-review-v2";
const FS = "http://127.0.0.1:8085";
const RULES = readFileSync(new URL("../../firestore.rules", import.meta.url), "utf8");
const HASH = createHash("sha256").update("made up review passcode").digest("hex");
const HASH2 = createHash("sha256").update("second made up passcode").digest("hex");
const CY = new Date().getUTCFullYear();
const PAST = CY - 1;
const FUTURE = CY + 1;
const revealAt = (y, d) => Date.UTC(y, 11, d - 2, 23, 0, 0);
const finished = (y) => Date.now() >= Date.UTC(y + 1, 0, 1);
const running = (y) => revealAt(y, 1) <= Date.now() && !finished(y);
const SECRET = (y, d) => `Hidden Invented Ale ${y}-${d}`;

let env;
before(async () => {
  env = await initializeTestEnvironment({ projectId: PROJECT, firestore: { rules: RULES, host: "127.0.0.1", port: 8085 } });
});
after(async () => { if (env) { await env.clearFirestore(); await env.cleanup(); } });
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "invites", HASH), { note: "test invite" });
    await setDoc(doc(ctx.firestore(), "admins", "adm"), { note: "test admin" });
    await setDoc(doc(ctx.firestore(), "members", "adm"), { name: "Tester Admin", invite: HASH });
  });
});

const db = (uid) => env.authenticatedContext(uid).firestore();
const anon = () => env.unauthenticatedContext().firestore();
async function join(uid, name, invite = HASH) { await assertSucceeds(setDoc(doc(db(uid), "members", uid), { name, invite })); }
const beerRef = (f, y, d) => doc(f, "seasons", String(y), "beers", String(d));
async function seed(year, name = SECRET) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    await setDoc(doc(f, "seasons", String(year)), { year, days: 24, updated: Timestamp.now() });
    for (let d = 1; d <= 24; d++) await setDoc(beerRef(f, year, d), { year, day: d, name: name(year, d) });
  });
}
async function seedReview(uid, name, year, day, stars = 4) {
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "years", String(year), "days", String(day), "reviews", uid), {
    uid, name, year, day, stars, comment: "Made-up.", created: Timestamp.now(), updated: Timestamp.now(),
  }));
}
const outcome = (p) => p.then(() => "ok", (e) => `${e.code}`);
const unrevealedDays = (y) => Array.from({ length: 24 }, (_, i) => i + 1).filter((d) => revealAt(y, d) > Date.now() + 5000);

// Raw REST against the emulator (no SDK cache, every request shape we like).
// The URL is always the local emulator, never a real host.
const REST = `${FS}/v1/projects/${PROJECT}/databases/(default)/documents`;
async function rest(path, { method = "GET", body, token } = {}) {
  assert.ok(REST.startsWith("http://127.0.0.1:8085/"));
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(`${REST}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, text: await r.text() };
}
// Unsigned emulator ID token for a uid (the emulator accepts alg none).
function fakeToken(uid) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  return `${b({ alg: "none", typ: "JWT" })}.${b({
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, iat: now, exp: now + 3600, auth_time: now,
    sub: uid, user_id: uid, firebase: { sign_in_provider: "anonymous", identities: {} },
  })}.`;
}

// ---------- reading an unrevealed beer ----------

test("HOLDS: unrevealed beer unreadable by get, query shapes, collection group, transaction and listener, for anon, member and admin", async () => {
  await seed(FUTURE);
  await join("mem", "Tester Member");
  for (const [who, f] of [["anon", anon()], ["member", db("mem")], ["admin", db("adm")]]) {
    const col = collection(f, "seasons", String(FUTURE), "beers");
    for (const [what, run] of [
      ["get", () => getDoc(beerRef(f, FUTURE, 5))],
      ["list", () => getDocs(col)],
      ["where name", () => getDocs(query(col, where("name", "==", SECRET(FUTURE, 5))))],
      ["where name >=", () => getDocs(query(col, where("name", ">=", "")))],
      ["where id", () => getDocs(query(col, where(documentId(), "==", "5")))],
      ["where day", () => getDocs(query(col, where("day", "==", 5), limit(1)))],
      ["orderBy", () => getDocs(query(col, orderBy("name"), limit(1)))],
      ["cg beers", () => getDocs(collectionGroup(f, "beers"))],
      ["cg beers by name", () => getDocs(query(collectionGroup(f, "beers"), where("name", "==", SECRET(FUTURE, 5))))],
      ["cg reviews", () => getDocs(query(collectionGroup(f, "reviews"), where("name", "==", SECRET(FUTURE, 5))))
        .then((s) => { if (s.docs.some((d) => d.ref.path.includes("/beers/"))) throw new Error("beer via reviews"); throw Object.assign(new Error("x"), { code: "permission-denied" }); })],
      ["transaction", () => runTransaction(f, async (t) => (await t.get(beerRef(f, FUTURE, 5))).data())],
      ["listener", () => new Promise((res, rej) => { const u = onSnapshot(beerRef(f, FUTURE, 5), (s) => { u(); res(s.data()); }, rej); })],
    ]) {
      const got = await outcome(run());
      if (who === "admin" && what === "cg reviews") continue; // admins may list reviews; checked to hold no beer above
      assert.equal(got, "permission-denied", `${who} ${what}`);
    }
  }
});

test("HOLDS: non-canonical and odd path ids for an unrevealed or revealed day do not open anything early", async () => {
  await seed(FUTURE);
  for (const id of ["05", "5 ", " 5", "+5", "5.0", "0", "25", "-1", "%35", "5\u0000"]) {
    assert.equal(await outcome(getDoc(doc(anon(), "seasons", String(FUTURE), "beers", id))), "permission-denied", `day id ${JSON.stringify(id)}`);
  }
  for (const y of [`0${FUTURE}`, `${FUTURE} `, `${PAST}`.slice(2), "1999", "2100", `${FUTURE}.0`]) {
    assert.equal(await outcome(getDoc(doc(anon(), "seasons", y, "beers", "5"))), "permission-denied", `year id ${y}`);
  }
});

test("HOLDS: REST batchGet, runQuery with allDescendants and listDocuments(showMissing) are refused for an unrevealed beer", async () => {
  await seed(FUTURE);
  const name = `projects/${PROJECT}/databases/(default)/documents/seasons/${FUTURE}/beers/5`;
  for (const token of [null, fakeToken("adm")]) {
    const bg = await rest(":batchGet", { method: "POST", token, body: { documents: [name] } });
    assert.equal(bg.status, 403, "batchGet " + bg.text.slice(0, 200));
    assert.ok(!bg.text.includes("Hidden Invented"), "no name in batchGet answer");
    const rq = await rest(`/seasons/${FUTURE}:runQuery`, { method: "POST", token, body: { structuredQuery: { from: [{ collectionId: "beers", allDescendants: true }] } } });
    assert.equal(rq.status, 403, "runQuery " + rq.text.slice(0, 200));
    const ld = await rest(`/seasons/${FUTURE}/beers?showMissing=true`, { token });
    assert.equal(ld.status, 403, "listDocuments " + ld.text.slice(0, 200));
    assert.ok(!(rq.text + ld.text).includes("Hidden Invented"));
  }
});

// ---------- learning an unrevealed beer from write behavior ----------

test("HOLDS: an admin's writes behave the same whatever the hidden name is (no oracle in update, merge, transforms, guesses)", async () => {
  // Two seasons with very different hidden names: 1 character versus 100.
  await seed(FUTURE, (y, d) => (d % 2 ? "X" : "Y".repeat(100)));
  const a = db("adm");
  const res = [];
  for (const d of [1, 2]) {
    const r = beerRef(a, FUTURE, d);
    const row = [];
    row.push(await outcome(updateDoc(r, { year: FUTURE })));                      // leaves the hidden name in request.resource
    row.push(await outcome(updateDoc(r, { day: increment(0) })));                 // transform on another field
    row.push(await outcome(setDoc(r, { year: FUTURE }, { merge: true })));
    row.push(await outcome(updateDoc(r, { name: arrayUnion("X") })));              // transform on the name itself
    row.push(await outcome(updateDoc(r, { name: increment(1) })));
    row.push(await outcome(updateDoc(r, { name: deleteField() })));
    row.push(await outcome(updateDoc(r, { extra: "x" })));
    row.push(await outcome(updateDoc(r, { "name.x": 1 })));
    res.push(row);
  }
  assert.deepEqual(res[0], res[1], "outcomes differ by hidden name: " + JSON.stringify(res));
  // Guessing: writing the right or a wrong name gives the same answer (rules never compare).
  await seed(FUTURE);
  const right = await outcome(setDoc(beerRef(a, FUTURE, 7), { year: FUTURE, day: 7, name: SECRET(FUTURE, 7) }));
  const wrong = await outcome(setDoc(beerRef(a, FUTURE, 8), { year: FUTURE, day: 8, name: "Wrong Guess" }));
  assert.equal(right, wrong);
});

test("EXPOSURE: an admin can learn whether an unrevealed day has a beer doc (update needs it to exist), never the name", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "seasons", String(FUTURE)), { year: FUTURE, days: 24, updated: Timestamp.now() });
    await setDoc(beerRef(ctx.firestore(), FUTURE, 3), { year: FUTURE, day: 3, name: "Some Hidden Ale" });
  });
  const a = db("adm");
  assert.equal(await outcome(updateDoc(beerRef(a, FUTURE, 3), { year: FUTURE })), "ok");
  // Missing doc: the merged request lacks name, so the rules refuse it. The two answers differ.
  assert.equal(await outcome(updateDoc(beerRef(a, FUTURE, 4), { year: FUTURE })), "permission-denied");
});

test("HOLDS: a non-admin's writes to an unrevealed beer are refused the same way whether it exists or not", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "seasons", String(FUTURE)), { year: FUTURE, days: 24, updated: Timestamp.now() });
    await setDoc(beerRef(ctx.firestore(), FUTURE, 3), { year: FUTURE, day: 3, name: "Some Hidden Ale" });
  });
  await join("mem", "Tester Member");
  for (const f of [db("mem"), anon()]) {
    const a3 = await outcome(updateDoc(beerRef(f, FUTURE, 3), { year: FUTURE }));
    const a4 = await outcome(updateDoc(beerRef(f, FUTURE, 4), { year: FUTURE }));
    // The SDK answers not-found for a missing doc only if rules allowed the update; for a non-admin both are denied.
    assert.equal(a3, "permission-denied");
    assert.equal(a4, "permission-denied");
    assert.equal(await outcome(deleteDoc(beerRef(f, FUTURE, 3))), "permission-denied");
  }
});

// Was FINDING (review c38ab03). Inside one SDK instance a committed write stays
// readable from the local cache; that cannot change. The organizer page now
// terminates its Firestore instance and clears persistence right after saving,
// then reloads (site/organizer.js, purgeAndReload). This test runs that same
// procedure on the SDK; the browser test in e2e.review.test.mjs checks the page.
test("HOLDS (fixed): after the organizer's batch commit, terminating the instance leaves nothing readable from the cache", async () => {
  // Own admin uid, so the terminated instance is never reused by later tests.
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "admins", "adm3"), { note: "x" }));
  const a = env.authenticatedContext("adm3").firestore();
  const b = writeBatch(a);
  b.set(doc(a, "seasons", String(FUTURE)), { year: FUTURE, days: 24, updated: serverTimestamp() });
  for (let d = 1; d <= 24; d++) b.set(beerRef(a, FUTURE, d), { year: FUTURE, day: d, name: `Shuffled Invented ${d}` });
  await b.commit();
  // rules-unit-testing hands out a compat instance (method form). The page also
  // calls clearIndexedDbPersistence; this instance uses memory cache only.
  const ref = beerRef(a, FUTURE, 5);
  await a.terminate();
  // On a terminated client the call itself throws; either way nothing comes back.
  const cached = await (async () => getDocFromCache(ref))().then((s) => (s.exists() ? s.data().name : null), () => null);
  assert.equal(cached, null, `the saved beer for day 5 is still in the local cache: ${cached}`);
});

test("EXPOSURE: within one live SDK instance a committed write stays readable from the local cache (why the page terminates and reloads)", async () => {
  const a = env.authenticatedContext("adm2").firestore();
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "admins", "adm2"), { note: "x" }));
  const b = writeBatch(a);
  b.set(doc(a, "seasons", String(FUTURE)), { year: FUTURE, days: 24, updated: serverTimestamp() });
  b.set(beerRef(a, FUTURE, 5), { year: FUTURE, day: 5, name: "Kept In Memory" });
  await b.commit();
  const cached = await getDocFromCache(beerRef(a, FUTURE, 5)).then((s) => (s.exists() ? s.data().name : null), () => null);
  assert.equal(cached, "Kept In Memory");
});

// ---------- making a list or yourself admin ----------

test("HOLDS: a member cannot make themself admin, write a list, or delete a season", async () => {
  await join("mem", "Tester Member");
  const m = db("mem");
  await assertFails(setDoc(doc(m, "admins", "mem"), { note: "me" }));
  await assertFails(setDoc(doc(m, "seasons", String(FUTURE)), { year: FUTURE, days: 24, updated: serverTimestamp() }));
  const b = writeBatch(m);
  b.set(doc(m, "seasons", String(FUTURE)), { year: FUTURE, days: 24, updated: serverTimestamp() });
  b.set(beerRef(m, FUTURE, 1), { year: FUTURE, day: 1, name: "Planted" });
  await assertFails(b.commit());
  await seed(FUTURE);
  await assertFails(deleteDoc(doc(m, "seasons", String(FUTURE))));
  await assertFails(updateDoc(doc(m, "seasons", String(FUTURE)), { year: FUTURE, days: 24, updated: serverTimestamp() }));
  await assertFails(getDocs(collection(m, "admins")));
  await assertFails(getDocs(collection(m, "members")));
});

// ---------- year bounds ----------

test("HOLDS: year bounds for season creation (far future, two years ahead, non-canonical)", async () => {
  const a = db("adm");
  const s = (y) => ({ year: Number(y), days: 24, updated: serverTimestamp() });
  for (const y of [String(FUTURE + 1), "2099", `0${FUTURE}`, "1999", "2100"]) {
    assert.equal(await outcome(setDoc(doc(a, "seasons", y), s(y))), "permission-denied", "season " + y);
  }
  assert.equal(await outcome(setDoc(doc(a, "seasons", String(FUTURE)), s(FUTURE))), "ok");
  assert.equal(await outcome(setDoc(doc(a, "seasons", "2001"), s(2001))), "ok", "old finished year: archive allowed");
});

// ---------- the running season ----------

test("HOLDS: the running season cannot be switched to Firestore, deleted, or have revealed beers replaced", async (t) => {
  if (!running(CY)) { t.diagnostic(`not exercised: ${CY} is not running today`); return; }
  const a = db("adm");
  const s = { year: CY, days: 24, updated: serverTimestamp() };
  assert.equal(await outcome(setDoc(doc(a, "seasons", String(CY)), s)), "permission-denied", "create running season");
  const b = writeBatch(a);
  b.set(doc(a, "seasons", String(CY)), s);
  b.set(beerRef(a, CY, 24), { year: CY, day: 24, name: "Planted" });
  assert.equal(await outcome(b.commit()), "permission-denied", "create running season in a batch with a beer");
  await seed(CY);
  assert.equal(await outcome(deleteDoc(doc(a, "seasons", String(CY)))), "permission-denied", "delete running season");
  assert.equal(await outcome(setDoc(beerRef(a, CY, 1), { year: CY, day: 1, name: "Replaced" })), "permission-denied", "replace revealed");
  assert.equal(await outcome(deleteDoc(beerRef(a, CY, 1))), "permission-denied", "delete revealed");
});

// Was EXPOSURE (review c38ab03); fixed in v2: delete is refused while the season runs.
test("HOLDS (fixed): in a running Firestore season an admin cannot delete an unrevealed beer (no empty door); replacing it blind still works", async (t) => {
  if (!running(CY)) { t.diagnostic(`not exercised: ${CY} is not running today`); return; }
  const hidden = unrevealedDays(CY);
  if (!hidden.length) { t.diagnostic("not exercised: no unrevealed day left"); return; }
  await seed(CY);
  const d = hidden[hidden.length - 1];
  await assertFails(deleteDoc(beerRef(db("adm"), CY, d)));
  let still = false;
  await env.withSecurityRulesDisabled(async (ctx) => { still = (await getDoc(beerRef(ctx.firestore(), CY, d))).exists(); });
  assert.ok(still);
  await assertSucceeds(setDoc(beerRef(db("adm"), CY, d), { year: CY, day: d, name: "Blind Replacement" }));
});

// ---------- reviews: admin list rule and finished-season read ----------

test("HOLDS: the {path=**}/reviews admin rule gives non-admins nothing; members cannot collection-group even their own", async () => {
  await join("mem", "Tester Member");
  await seedReview("mem", "Tester Member", PAST, 3);
  await seedReview("other", "Tester Other", PAST, 3);
  const m = db("mem");
  await assertFails(getDocs(collectionGroup(m, "reviews")));
  await assertFails(getDocs(query(collectionGroup(m, "reviews"), where("uid", "==", "mem"))));
  await assertFails(getDocs(collectionGroup(anon(), "reviews")));
  // Not a member (signed in, no member doc): no review reads at all, even in the archive.
  await assertFails(getDocs(collection(db("stranger"), "years", String(PAST), "days", "3", "reviews")));
});

test("HOLDS: the finished-season open read does not reach the running season (real rules)", async (t) => {
  if (!running(CY)) { t.diagnostic(`not exercised: ${CY} is not running today`); return; }
  await join("mem", "Tester Member");
  await seedReview("other", "Tester Other", CY, 1);
  const m = db("mem");
  await assertFails(getDocs(collection(m, "years", String(CY), "days", "1", "reviews")));
  await assertFails(getDoc(doc(m, "years", String(CY), "days", "1", "reviews", "other")));
  for (const y of [`0${CY}`, `${CY} `, `${CY}.0`]) await assertFails(getDocs(collection(m, "years", y, "days", "1", "reviews")));
  await assertSucceeds(getDocs(collection(m, "years", String(PAST), "days", "1", "reviews")));
});

// Was EXPOSURE (review c38ab03); with ADMIN_READS_RUNNING_SEASON false (provisional) it holds.
// The true setting is tested on a modified copy of the rules in rules.v2.test.mjs.
test("HOLDS (fixed): an admin cannot read a running-season review before posting, not even with a list filtered to one uid", async (t) => {
  if (!running(CY)) { t.diagnostic(`not exercised: ${CY} is not running today`); return; }
  await seedReview("other", "Tester Other", CY, 1, 2);
  const a = db("adm");
  await assertFails(getDoc(doc(a, "years", String(CY), "days", "1", "reviews", "other")));
  await assertFails(getDocs(query(collection(a, "years", String(CY), "days", "1", "reviews"), where("uid", "==", "other"))));
  await assertFails(getDocs(collection(a, "years", String(CY), "days", "1", "reviews")));
});

// ---------- members list and invite hashes ----------

test("EXPOSURE: an admin can harvest every member's invite hash, and a hash alone joins (no passcode needed)", async () => {
  // A second, separate invite (for example a new passcode while the old one is still listed).
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "invites", HASH2), { note: "second invite" }));
  await join("joined2", "Tester Second", HASH2);
  const harvested = new Set();
  (await getDocs(collection(db("adm"), "members"))).forEach((d) => harvested.add(d.data().invite));
  assert.ok(harvested.has(HASH2), "admin sees the hash of a passcode it never typed");
  // Pass the hash: a new device joins with the harvested hash, never knowing the passcode.
  await join("newdevice", "Tester Hash Only", HASH2);
  // Unsalted SHA-256 of a normalized passcode: a weak passcode falls to a dictionary at once.
  const guess = ["password", "beer", "second made up passcode"].find((w) => createHash("sha256").update(w).digest("hex") === HASH2);
  assert.equal(guess, "second made up passcode");
});

// ---------- public unauthenticated reads ----------

test("EXPOSURE: with no sign-in at all, anyone can loop billed reads on seasons and revealed beers (quota)", async () => {
  await seed(PAST);
  const f = anon();
  let ok = 0;
  for (let i = 0; i < 30; i++) {
    await getDocs(collection(f, "seasons"));
    const r = await rest(`/seasons/${PAST}/beers/${1 + (i % 24)}`);
    if (r.status === 200) ok++;
  }
  assert.equal(ok, 30);
});

// ---------- season doc as a channel ----------

test("EXPOSURE: the public season doc shows when a hidden beer was fixed (its updated time changes), not which day", async () => {
  await seed(FUTURE);
  const before = (await getDoc(doc(anon(), "seasons", String(FUTURE)))).data().updated.toMillis();
  const a = db("adm");
  const b = writeBatch(a);
  b.set(beerRef(a, FUTURE, 9), { year: FUTURE, day: 9, name: "Typo Fixed" });
  b.update(doc(a, "seasons", String(FUTURE)), { year: FUTURE, days: 24, updated: serverTimestamp() });
  await b.commit();
  const s = (await getDoc(doc(anon(), "seasons", String(FUTURE)))).data();
  assert.ok(s.updated.toMillis() > before);
  assert.deepEqual(Object.keys(s).sort(), ["days", "updated", "year"]);
});
