// Backup, restore and the Firestore push helper, against the Firestore emulator
// with the real rules.
//   npm run test:tools
// - collectBackup (site/backup.js, the code behind "Download backup") run as an
//   admin through the rules, then scripts/restore_backup.py into an emptied
//   emulator, then a read-back comparison and a rules check on restored data.
// - src/firestore_beer.py's REST read against the emulator, signed out, so the
//   rules decide (revealed: name; unrevealed: refused; no list: none).
// Made-up names only. Project demo-beeradvent (emulator only).

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import * as F from "firebase/firestore";
import { ROOT, rulesText } from "./helpers.mjs";
import { collectBackup, backupSummary } from "../../site/backup.js";

F.setLogLevel("silent");
const { doc, setDoc, getDoc, getDocs, collection, collectionGroup, Timestamp } = F;

const PROJECT = "demo-beeradvent";
const EMU = "127.0.0.1:8085";
const CY = new Date().getUTCFullYear();
const PAST = CY - 1;
const FUTURE = CY + 1;
const revealAt = (y, d) => Date.UTC(y, 11, d - 2, 23, 0, 0);
const NAME = (y, d) => `Invented Brew ${y}-${String(d).padStart(2, "0")}`;

let env, tmp;
before(async () => {
  env = await initializeTestEnvironment({ projectId: PROJECT, firestore: { rules: rulesText(), host: "127.0.0.1", port: 8085 } });
  tmp = mkdtempSync(join(tmpdir(), "beeradvent-tools-"));
});
after(async () => { rmSync(tmp, { recursive: true, force: true }); await env.clearFirestore(); await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); });

async function seedAll() {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    for (const y of [PAST, CY, FUTURE]) {
      await setDoc(doc(f, "seasons", String(y)), { year: y, days: 24, updated: Timestamp.fromMillis(Date.UTC(y, 9, 1)) });
      for (let d = 1; d <= 24; d++) await setDoc(doc(f, "seasons", String(y), "beers", String(d)), { year: y, day: d, name: NAME(y, d) });
    }
    await setDoc(doc(f, "admins", "admin1"), { note: "test admin" });
    for (const [uid, name] of [["alice", "Tester A"], ["bob", "Tester B"], ["admin1", "Tester Admin"]]) {
      await setDoc(doc(f, "members", uid), { name, invite: "0".repeat(64) });
    }
    const rv = (uid, name, y, d, stars, comment) => setDoc(doc(f, "years", String(y), "days", String(d), "reviews", uid), {
      uid, name, year: y, day: d, stars, comment, created: Timestamp.fromMillis(Date.UTC(y, 11, d, 1)), updated: Timestamp.fromMillis(Date.UTC(y, 11, d, 2)),
    });
    await rv("alice", "Tester A", PAST, 5, 5, "Made-up comment one.");
    await rv("bob", "Tester B", PAST, 5, 3, "");
    await rv("bob", "Tester B", PAST, 24, 1, "Made-up comment two.");
  });
}

test("backup: an admin gets every revealed beer, members and reviews, and never an unrevealed beer", async () => {
  await seedAll();
  const now = Date.now();
  const b = await collectBackup(F, env.authenticatedContext("admin1").firestore(), { now, uid: "admin1", project: PROJECT });
  const text = JSON.stringify(b);
  assert.equal(Object.keys(b.seasons[String(PAST)].beers).length, 24);
  assert.equal(Object.keys(b.seasons[String(FUTURE)].beers).length, 0);
  const cyOpen = [...Array(24)].filter((_, i) => revealAt(CY, i + 1) <= now).length;
  assert.equal(Object.keys(b.seasons[String(CY)].beers).length, cyOpen);
  for (let d = 1; d <= 24; d++) {
    assert.ok(!text.includes(NAME(FUTURE, d)), "unrevealed beer in backup: day " + d);
    if (revealAt(CY, d) > now) assert.ok(!text.includes(NAME(CY, d)), "unrevealed current-year beer in backup: day " + d);
  }
  assert.equal(b.notIncluded.unrevealedBeers, 24 + (24 - cyOpen));
  // ADMIN_READS_RUNNING_SEASON false: running-season days the admin has not posted on are listed, with the reason.
  const runningNow = cyOpen > 0 && Date.now() < Date.UTC(CY + 1, 0, 1);
  const expectLeft = runningNow ? [{ year: CY, days: Array.from({ length: cyOpen }, (_, i) => i + 1), reason: b.notIncluded.runningSeasonReviews[0]?.reason }] : [];
  assert.deepEqual(b.notIncluded.runningSeasonReviews, expectLeft);
  if (runningNow) assert.match(expectLeft[0].reason, /only after posting their own review for that day/);
  assert.deepEqual(b.members, { admin1: { name: "Tester Admin" }, alice: { name: "Tester A" }, bob: { name: "Tester B" } });
  assert.ok(!text.includes("0".repeat(64)), "invite hashes are not copied into the backup");
  assert.equal(b.reviews.length, 3);
  assert.deepEqual(b.reviews[0], { year: PAST, day: 5, uid: "alice", name: "Tester A", stars: 5, comment: "Made-up comment one.",
    created: new Date(Date.UTC(PAST, 11, 5, 1)).toISOString(), updated: new Date(Date.UTC(PAST, 11, 5, 2)).toISOString() });
  assert.deepEqual(b.admins, ["admin1"]);
  assert.equal(b.format, "beeradvent-backup");
  console.log("# backup summary:", JSON.stringify(backupSummary(b)), `(current year ${CY}: ${cyOpen} revealed)`);
});

test("backup: a member who is not an admin cannot take one", async () => {
  await seedAll();
  await assert.rejects(collectBackup(F, env.authenticatedContext("alice").firestore(), { uid: "alice" }), (e) => e.code === "permission-denied");
  await assert.rejects(collectBackup(F, env.unauthenticatedContext().firestore(), {}), (e) => e.code === "permission-denied");
});

test("restore: backup -> empty emulator -> same data, original timestamps, and the rules still work on it", async () => {
  await seedAll();
  const b = await collectBackup(F, env.authenticatedContext("admin1").firestore(), { uid: "admin1", project: PROJECT });
  const file = join(tmp, "backup.json");
  writeFileSync(file, JSON.stringify(b, null, 2));
  await env.clearFirestore();
  const dry = execFileSync("python3", [join(ROOT, "scripts", "restore_backup.py"), file, "--project", PROJECT, "--dry-run"]).toString();
  assert.match(dry, /\[dry-run\] would write/);
  assert.ok(!dry.includes("Invented Brew") && !dry.includes("Tester"), "dry run prints counts only");
  // Admins only with --admins and a typed "yes".
  const out = execFileSync("python3", [join(ROOT, "scripts", "restore_backup.py"), file, "--emulator", EMU, "--project", PROJECT, "--admins"], { input: "yes\n" }).toString();
  assert.match(out, /These uids would become admins/);
  console.log("# " + out.trim());
  let back;
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    back = await collectBackup(F, f, { uid: "admin1", project: PROJECT });
    const r = (await getDoc(doc(f, "years", String(PAST), "days", "5", "reviews", "alice"))).data();
    assert.equal(r.created.toMillis(), Date.UTC(PAST, 11, 5, 1));
    assert.equal(r.stars, 5);
    assert.equal((await getDoc(doc(f, "admins", "admin1"))).exists(), true);
  });
  // Same content (exportedAt differs).
  // The read-back runs with rules off, so it leaves no running-season day out.
  const strip = (x) => ({ ...x, exportedAt: 0, notIncluded: { ...x.notIncluded, runningSeasonReviews: [] } });
  assert.deepEqual(strip(back), strip(b));
  // Rules on restored data: a restored member reads the finished season; a signed-out visitor reads revealed beers only.
  await assertSucceeds(getDocs(collection(env.authenticatedContext("alice").firestore(), "years", String(PAST), "days", "24", "reviews")));
  await assertSucceeds(getDoc(doc(env.unauthenticatedContext().firestore(), "seasons", String(PAST), "beers", "3")));
});

test("restore: a doctored backup (admins added, stars out of range, odd uid) is refused whole and nothing is written", async () => {
  await seedAll();
  const b = await collectBackup(F, env.authenticatedContext("admin1").firestore(), { uid: "admin1", project: PROJECT });
  b.admins.push("planted-admin");
  b.reviews[b.reviews.length - 1].stars = 99;
  b.members["a/reviews/b"] = { name: "Tester Planted" };
  const file = join(tmp, "doctored.json");
  writeFileSync(file, JSON.stringify(b));
  await env.clearFirestore();
  const r = spawnSync("python3", [join(ROOT, "scripts", "restore_backup.py"), file, "--emulator", EMU, "--project", PROJECT]);
  assert.equal(r.status, 1);
  const err = r.stderr.toString();
  assert.match(err, /nothing was written/);
  assert.match(err, /stars are not a whole number 1 to 5/);
  assert.match(err, /member id 'a\/reviews\/b'/);
  let count = 0;
  await env.withSecurityRulesDisabled(async (ctx) => {
    for (const c of ["seasons", "members", "admins"]) count += (await getDocs(collection(ctx.firestore(), c))).size;
    count += (await getDocs(collectionGroup(ctx.firestore(), "reviews"))).size;
  });
  assert.equal(count, 0, "a refused restore writes nothing");
  // Without --admins, a valid file never writes an admin.
  delete b.members["a/reviews/b"];
  b.reviews[b.reviews.length - 1].stars = 3;
  writeFileSync(file, JSON.stringify(b));
  const ok = spawnSync("python3", [join(ROOT, "scripts", "restore_backup.py"), file, "--emulator", EMU, "--project", PROJECT]);
  assert.equal(ok.status, 0, ok.stderr.toString());
  let admins = -1;
  await env.withSecurityRulesDisabled(async (ctx) => { admins = (await getDocs(collection(ctx.firestore(), "admins"))).size; });
  assert.equal(admins, 0);
});

test("restore: refuses to run without a clear target, and refuses a real project id on the emulator path", async () => {
  const file = join(tmp, "empty.json");
  writeFileSync(file, JSON.stringify({ format: "beeradvent-backup", version: 1, seasons: {}, members: {}, reviews: [] }));
  const run = (...args) => spawnSync("python3", [join(ROOT, "scripts", "restore_backup.py"), file, ...args], { env: { ...process.env, FIRESTORE_TOKEN: "" } });
  for (const [args, msg] of [
    [["--project", PROJECT], /--emulator HOST:PORT, or --real/],
    [["--project", "some-real-project", "--emulator", EMU], /demo- project id/],
    [["--project", PROJECT, "--emulator", "example.com:8085"], /local host/],
    [["--project", PROJECT, "--emulator", "127.0.0.1:8085@firestore.googleapis.com"], /local host:port/],
    [["--project", "some-real-project", "--real"], /FIRESTORE_TOKEN/],
    [["--project", PROJECT, "--real", "--emulator", EMU], /not both/],
  ]) {
    const r = spawnSync("python3", [join(ROOT, "scripts", "restore_backup.py"), file, ...args], { env: { ...process.env, FIRESTORE_TOKEN: "" } });
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr.toString(), msg);
  }
  const bad = join(tmp, "bad.json");
  writeFileSync(bad, JSON.stringify({ hello: 1 }));
  const r = spawnSync("python3", [join(ROOT, "scripts", "restore_backup.py"), bad, "--project", PROJECT, "--emulator", EMU]);
  assert.equal(r.status, 1);
  assert.match(r.stderr.toString(), /not a Beer Advent backup/);
  void run;
});

// ---------- push helper over REST, signed out, real rules ----------

function py(code, extraEnv = {}) {
  return spawnSync("python3", ["-c", code], {
    cwd: join(ROOT, "src"),
    env: { ...process.env, PYTHONPATH: join(ROOT, "src"), ...extraEnv },
  });
}

test("push helper: reads a revealed beer over REST with no credentials; unrevealed is refused; no list is none", async () => {
  await seedAll();
  const call = (y, d) => py(`
import json, firestore_beer as fb
try:
    print(json.dumps({"ok": fb.fetch_revealed_beer("${PROJECT}", ${y}, ${d}, base="http://${EMU}")}))
except fb.NotRevealed as e:
    print(json.dumps({"refused": str(e)}))
`);
  const out = (r) => { assert.equal(r.status, 0, r.stderr.toString()); return JSON.parse(r.stdout.toString()); };
  assert.deepEqual(out(call(PAST, 24)), { ok: NAME(PAST, 24) });
  const fut = out(call(FUTURE, 1));
  assert.ok(fut.refused, "next year's beer must be refused");
  assert.ok(!JSON.stringify(fut).includes("Invented Brew"));
  assert.deepEqual(out(call(PAST - 3, 1)), { ok: null }, "a year with no list reads as none");
});

test("push helper CLI: a dry run announces the beer revealed at the last 23:00 UTC, even when the run starts late", async () => {
  await seedAll();
  const cli = (now) => spawnSync("python3", [join(ROOT, "src", "firestore_beer.py"), "--dry-run", "--now", now], {
    env: { ...process.env, FIREBASE_PROJECT: PROJECT, FIRESTORE_BASE: `http://${EMU}`, NTFY_TOPIC: "dummy-test-topic" },
  });
  // Last year: Dec 3 at 23:30 UTC reveals Dec 5; a run at 05:00 UTC on Dec 4 (late) still means Dec 5.
  for (const now of [`${PAST}-12-03T23:30:00+00:00`, `${PAST}-12-04T05:00:00+00:00`]) {
    const r = cli(now);
    assert.equal(r.status, 0, r.stderr.toString());
    assert.match(r.stdout.toString(), new RegExp(`Body: Beer for Dec 5 \\(in two days\\): ${NAME(PAST, 5)}`));
  }
  // A year with no Firestore list: a note, no push, exit 0.
  const none = cli(`${PAST - 3}-12-03T23:30:00+00:00`);
  assert.equal(none.status, 0);
  assert.match(none.stdout.toString(), /has no Firestore list/);
  // Next year, pretending the reveal has come: the server still refuses (exit 1), nothing is sent.
  const early = cli(`${FUTURE}-12-03T23:30:00+00:00`);
  assert.equal(early.status, 1);
  assert.match(early.stderr.toString(), /refused/);
  assert.ok(!early.stdout.toString().includes("Body:"));
});
