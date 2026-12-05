// v2 end to end: the real pages in WebKit (iPhone 13) and Chromium (Pixel 7)
// against the Auth and Firestore emulators, with the REAL rules (archive on).
//   npm run test:e2e-v2
//
// What the real clock means here (the emulator's request.time cannot be faked):
// - "Last year" (PAST) is fully revealed and a finished season (archive open).
// - "Next year" (FUTURE) is entirely unrevealed; the organizer loads it.
// - The current season (by the rollover rule) is whatever the clock says
//   today: from Nov 29 to Dec 24 some doors are open and some are not; in
//   other months either none (Nov 1 to 28) or all (Jan to Oct, previous year)
//   are open. The test computes the expected doors from the clock and logs
//   the split it actually covered.
// - ?now=... moves only the page's clock (labels, which doors it asks for);
//   the rules still use the real time, so a page clock ahead of the server is
//   refused by the server, which is tested on purpose.
// Made-up names only.

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync, readFileSync } from "node:fs";
import { join as pjoin } from "node:path";
import { devices } from "playwright";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc, getDoc, getDocs, collection, collectionGroup, Timestamp, setLogLevel } from "firebase/firestore";
import { ROOT, buildPreview, serve, inviteHashFromScript, rulesText, chromium, webkit, assertNoForbiddenRequests } from "./helpers.mjs";

afterEach(assertNoForbiddenRequests);
setLogLevel("silent");

const PROJECT = "demo-beeradvent";
const PASSCODE = "Made Up Test Passcode";
const AUTH = "http://127.0.0.1:9099";
const CY = new Date().getUTCFullYear();
const PAST = CY - 1;
const FUTURE = CY + 1;
const revealAt = (y, d) => Date.UTC(y, 11, d - 2, 23, 0, 0);
const NAME = (y, d) => `Invented Brew ${y}-${String(d).padStart(2, "0")}`;
// Season shown by the page today (rollover: Nov 1 in Central time).
function seasonNow() {
  const c = new Date(Date.now() - 6 * 3600000);
  return c.getUTCMonth() >= 10 ? c.getUTCFullYear() : c.getUTCFullYear() - 1;
}

let env, dir, server, port;
const ENGINES = [["webkit", webkit, "iPhone 13"], ["chromium", chromium, "Pixel 7"]];

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT,
    firestore: { rules: rulesText(), host: "127.0.0.1", port: 8085 },
  });
  // A preview whose revealed.json is EMPTY for this season (as after Dec 31),
  // so any beer name the page shows in Firestore mode came from Firestore.
  dir = buildPreview({ date: `${CY + 5}-01-15` });
  ({ server, port } = await serve(dir));
});
after(async () => {
  server && server.close();
  dir && rmSync(dir, { recursive: true, force: true });
  if (env) { await env.clearFirestore(); await env.cleanup(); }
});

async function resetData() {
  await env.clearFirestore();
  await fetch(`${AUTH}/emulator/v1/projects/${PROJECT}/accounts`, { method: "DELETE" });
  const hash = inviteHashFromScript(PASSCODE);
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "invites", hash), { note: "test invite" }));
}
async function seedList(year) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    await setDoc(doc(f, "seasons", String(year)), { year, days: 24, updated: Timestamp.now() });
    for (let d = 1; d <= 24; d++) await setDoc(doc(f, "seasons", String(year), "beers", String(d)), { year, day: d, name: NAME(year, d) });
  });
}

const base = (p = port) => `http://127.0.0.1:${p}`;
async function newPage(browser, device, path) {
  const context = await browser.newContext({ ...devices[device] });
  const page = await context.newPage();
  const errors = [];
  const dialogs = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("dialog", (d) => { dialogs.push(d.message()); d.accept(); });
  if (path) await page.goto(base() + path);
  return { context, page, errors, dialogs };
}
const running = (y) => revealAt(y, 1) <= Date.now() && Date.now() < Date.UTC(y + 1, 0, 1);
const rv = (page) => page.locator("#rv");
const waitIn = (loc, text, timeout = 20000) => loc.getByText(text, { exact: false }).first().waitFor({ timeout });

async function openDoor(page, day) {
  if (await page.locator("#dlg[open]").count()) await page.locator("#dlg form[method=dialog] button").click();
  await page.locator(`#grid button[aria-label^="December ${day}:"], #grid button[aria-label^="December ${day},"]`).click();
  await page.waitForSelector("#dlg[open] #rv:not([hidden])", { timeout: 20000 });
}
async function joinVia(page, day, name) {
  await openDoor(page, day);
  await waitIn(rv(page), "Display name");
  await page.fill("#rv-name", name);
  await page.fill("#rv-pass", PASSCODE);
  await rv(page).getByRole("button", { name: "Join" }).click();
}
async function uidOf(name) {
  let uid = null;
  await env.withSecurityRulesDisabled(async (ctx) => {
    (await getDocs(collection(ctx.firestore(), "members"))).forEach((d) => { if (d.data().name === name) uid = d.id; });
  });
  return uid;
}
async function makeAdmin(name) {
  const uid = await uidOf(name);
  assert.ok(uid, "member " + name);
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "admins", uid), { note: "test admin" }));
  return uid;
}
async function storedList(year) {
  const out = [];
  await env.withSecurityRulesDisabled(async (ctx) => {
    for (let d = 1; d <= 24; d++) {
      const s = await getDoc(doc(ctx.firestore(), "seasons", String(year), "beers", String(d)));
      out.push(s.exists() ? s.data().name : null);
    }
  });
  return out;
}
async function seedReviews(year, list) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    for (const [uid, name, day, stars] of list) {
      await setDoc(doc(ctx.firestore(), "years", String(year), "days", String(day), "reviews", uid), {
        uid, name, year, day, stars, comment: "Made-up comment.", created: Timestamp.now(), updated: Timestamp.now(),
      });
    }
  });
}
// An admin member, ready on the organizer page.
async function adminOnOrganizer(browser, device, name) {
  await seedList(PAST);
  const u = await newPage(browser, device, `/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
  await u.page.waitForSelector("#grid button.door.open");
  await joinVia(u.page, 1, name);
  await waitIn(rv(u.page), "No reviews for this beer.");
  await makeAdmin(name);
  await u.page.goto(base() + "/organizer.html?emulator=1");
  await u.page.waitForSelector("#org-year", { timeout: 20000 });
  return u;
}
async function pickYear(page, year) {
  await page.fill("#org-year", String(year));
  await page.dispatchEvent("#org-year", "change");
  await waitIn(page.locator("#org-status"), `Status for ${year}`);
  await page.waitForFunction(() => !/Checking\./.test(document.querySelector("#org-status").innerText), null, { timeout: 20000 });
}
const openCount = (page) => page.locator("#grid button.door.open").count();

for (const [engineName, engine, device] of ENGINES) {
  test(`${engineName}: calendar reads last year's list from Firestore, only the doors open by the page clock`, async () => {
    await resetData();
    await seedList(PAST);
    const browser = await engine.launch();
    try {
      const { context, page, errors } = await newPage(browser, device, `/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
      await page.waitForFunction(() => document.querySelectorAll("#grid button.door.open").length === 7, null, { timeout: 20000 });
      assert.equal(await page.locator("#title").textContent(), `Beer Advent ${PAST}`);
      for (const d of [1, 7]) {
        assert.ok((await page.locator(`#grid button[aria-label*="${NAME(PAST, d)}"]`).count()) === 1, "door " + d);
      }
      assert.equal(await page.locator('#grid .door.locked[aria-label^="December 8,"]').count(), 1);
      assert.ok(!(await page.locator("body").innerText()).includes(NAME(PAST, 8)), "door 8 name must not be on the page");
      // Only revealed (by page clock) names were cached.
      const cache = JSON.parse(await page.evaluate((y) => localStorage.getItem("beeradvent:beers:" + y), PAST));
      assert.deepEqual(Object.keys(cache.beers).map(Number).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7]);
      assert.deepEqual(errors, []);
      await context.close();
    } finally { await browser.close(); }
  });
}

const PASTE = (y) => ["# invented list for a test", "", ...Array.from({ length: 24 }, (_, i) => `Pasted Brew ${y} No ${i + 1}`)].join("\n");
const PASTED = (y) => Array.from({ length: 24 }, (_, i) => `Pasted Brew ${y} No ${i + 1}`);

for (const [engineName, engine, device] of ENGINES) {
  test(`${engineName}: organizer loads next year's list (shuffled, then kept), fixes one beer, and never shows a name back`, async () => {
    await resetData();
    const browser = await engine.launch();
    try {
      const { page, context, dialogs } = await adminOnOrganizer(browser, device, "Tester Org");
      await pickYear(page, FUTURE);
      await waitIn(page.locator("#org-status"), `No list saved for ${FUTURE} yet.`);
      // Wrong count is refused in the page, without quoting any line.
      await page.fill("#org-list", PASTED(FUTURE).slice(0, 23).join("\n"));
      await page.click("#org-save");
      await waitIn(page.locator("#org-load"), "The list has 23 beers. It needs exactly 24.");
      // Shuffle (the default).
      await page.fill("#org-list", PASTE(FUTURE));
      await page.click("#org-save");
      await page.waitForSelector("#org-saved", { timeout: 20000 });
      assert.equal(await page.locator("#org-saved").textContent(), `24 beers saved for ${FUTURE}.`);
      await waitIn(page.locator("#org-status"), `24 beers saved for ${FUTURE}.`);
      assert.equal(await page.inputValue("#org-list"), "", "text box cleared");
      const items = await page.locator("#org-days li").allInnerTexts();
      assert.equal(items.length, 24);
      assert.ok(items.every((t) => /not revealed/.test(t)), "all 24 not revealed");
      // Item 1: after saving, the page has terminated and reloaded its Firestore
      // instance, so the SDK cache holds none of the saved beers.
      const fromCache = await page.evaluate(async (y) => {
        const c = await (await import("/fb.js")).connect();
        const out = [];
        for (let d = 1; d <= 24; d++) {
          try {
            const snap = await c.F.getDocFromCache(c.F.doc(c.db, "seasons", String(y), "beers", String(d)));
            out.push(snap.exists() ? snap.data().name : null);
          } catch (e) { out.push(null); }
        }
        return out;
      }, FUTURE);
      assert.deepEqual(fromCache.filter(Boolean), [], "saved beers readable from the SDK cache after saving");
      const shuffledOrder = await storedList(FUTURE);
      assert.deepEqual([...shuffledOrder].sort(), [...PASTED(FUTURE)].sort(), "same 24 beers stored");
      assert.notDeepEqual(shuffledOrder, PASTED(FUTURE), "shuffled (1 in 24! chance of a false failure)");
      // Keep this order.
      await page.fill("#org-list", PASTE(FUTURE));
      await page.check("#org-keep");
      await page.click("#org-save");
      await waitIn(page.locator("#org-status"), `24 beers saved for ${FUTURE}.`);
      await page.waitForFunction(() => document.querySelector("#org-list") && document.querySelector("#org-list").value === "", null, { timeout: 20000 });
      assert.deepEqual(await storedList(FUTURE), PASTED(FUTURE), "kept order");
      // Fix one unrevealed beer blind.
      await page.selectOption("#org-fix-day", "9");
      await page.fill("#org-fix-name", "Typo Fixed Brew");
      await page.click("#org-fix-save");
      await waitIn(page.locator("#org-status"), "Dec 9 replaced. It stays hidden until it is revealed.");
      assert.equal(await page.inputValue("#org-fix-name"), "");
      assert.equal((await storedList(FUTURE))[8], "Typo Fixed Brew");
      // Nothing the organizer saved is visible anywhere on the page, in its storage, or in a confirm dialog.
      const everything = [await page.content(), await page.locator("body").innerText(),
        await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })), dialogs.join("\n")].join("\n");
      for (const n of PASTED(FUTURE).concat(["Typo Fixed Brew"])) assert.ok(!everything.includes(n), "shown back: " + n);
      assert.ok(dialogs.length >= 3 && dialogs.every((m) => !/Pasted Brew/.test(m)), "confirm dialogs name no beer");
      // A running season cannot be loaded or replaced.
      if (running(CY)) {
        await pickYear(page, CY);
        await waitIn(page.locator("#org-load"), `Doors for ${CY} have started opening, so the whole list can no longer be loaded or replaced.`);
        assert.equal(await page.locator("#org-list").count(), 0);
        console.log(`# ${engineName}: running season ${CY} offers no load form`);
      }
      // A finished season can be archived after the fact.
      await pickYear(page, PAST - 1);
      await page.fill("#org-list", PASTE(PAST - 1));
      await page.check("#org-keep");
      await page.click("#org-save");
      await page.waitForFunction(() => document.querySelector("#org-saved") || (document.querySelector("#org-load-err") || {}).textContent, null, { timeout: 20000 });
      assert.equal(await page.locator("#org-load-err").count() ? await page.locator("#org-load-err").textContent() : "", "");
      await waitIn(page.locator("#org-status"), `24 beers saved for ${PAST - 1}.`);
      assert.deepEqual(await storedList(PAST - 1), PASTED(PAST - 1));
      await context.close();
    } finally { await browser.close(); }
  });

  test(`${engineName}: a non-admin cannot reach or use the organizer page, and sees no Organizer link`, async () => {
    await resetData();
    await seedList(PAST);
    const browser = await engine.launch();
    try {
      // Signed out.
      const out = await newPage(browser, device, "/organizer.html?emulator=1");
      await waitIn(out.page.locator("#org-main"), "This page is for the organizer. Open the calendar, join in any open door, then come back.");
      assert.equal(await out.page.locator("#org-list, #org-year, #org-backup").count(), 0);
      await out.context.close();
      // A member who is not an admin.
      const m = await newPage(browser, device, `/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
      await m.page.waitForSelector("#grid button.door.open");
      await joinVia(m.page, 2, "Tester Plain");
      await waitIn(rv(m.page), "No reviews for this beer.");
      assert.equal(await m.page.locator("#org-link:visible").count(), 0, "no Organizer link for a member");
      await m.page.goto(base() + "/organizer.html?emulator=1");
      await waitIn(m.page.locator("#org-main"), "This page is for the organizer only.");
      assert.equal(await m.page.locator("#org-list, #org-year, #org-backup").count(), 0);
      // Then made admin: the link appears on the calendar.
      await makeAdmin("Tester Plain");
      await m.page.goto(base() + `/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
      await m.page.waitForSelector("#org-link:visible", { timeout: 20000 });
      await m.context.close();
    } finally { await browser.close(); }
  });

  test(`${engineName}: Firestore doors open by the real clock; a page clock set ahead cannot open any`, async () => {
    await resetData();
    const S = seasonNow();
    await seedList(S);
    await seedList(FUTURE);
    const browser = await engine.launch();
    try {
      const expected = [];
      for (let d = 1; d <= 24; d++) if (revealAt(S, d) <= Date.now()) expected.push(d);
      const { page, context } = await newPage(browser, device, "/?emulator=1");
      await page.waitForFunction((n) => window.beerAdventState && window.beerAdventState.mode === "firestore"
        && document.querySelectorAll("#grid button.door.open").length === n, expected.length, { timeout: 20000 });
      for (const d of expected) assert.equal(await page.locator(`#grid button[aria-label*="${NAME(S, d)}"]`).count(), 1);
      const text = await page.content();
      for (let d = 1; d <= 24; d++) if (!expected.includes(d)) assert.ok(!text.includes(NAME(S, d)), "unrevealed name on page: " + d);
      console.log(`# ${engineName}: season ${S} by the real clock: ${expected.length} doors open, ${24 - expected.length} closed`);
      // Page clock moved to next December: it asks for doors the server has not revealed and gets nothing.
      await page.goto(base() + `/?emulator=1&now=${FUTURE}-12-10T12:00:00Z`);
      await waitIn(page.locator("#status"), "Door 1 is due.");
      assert.equal(await openCount(page), 0);
      const t2 = await page.content() + await page.evaluate(() => JSON.stringify({ ...localStorage }));
      assert.ok(!t2.includes(`Invented Brew ${FUTURE}`), "a page clock ahead revealed nothing");
      await context.close();
    } finally { await browser.close(); }
  });

  test(`${engineName}: a season with no Firestore list still runs from revealed.json, and switches once a list exists`, async () => {
    await resetData();
    const jdir = buildPreview({ date: `${PAST}-12-05` });
    const { server: js, port: jp } = await serve(jdir);
    const browser = await engine.launch();
    try {
      const context = await browser.newContext({ ...devices[device] });
      const page = await context.newPage();
      await page.goto(`${base(jp)}/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
      await page.waitForFunction(() => window.beerAdventState && window.beerAdventState.mode === "json"
        && document.querySelectorAll("#grid button.door.open").length === 7, null, { timeout: 20000 });
      assert.equal(await page.locator('#grid button[aria-label*="Beer 07"]').count(), 1);
      assert.equal(await page.locator("#title").textContent(), `Beer Advent ${PAST}`);
      await seedList(PAST);
      await page.reload();
      await page.waitForFunction(() => window.beerAdventState && window.beerAdventState.mode === "firestore", null, { timeout: 20000 });
      assert.equal(await page.locator(`#grid button[aria-label*="${NAME(PAST, 7)}"]`).count(), 1);
      assert.equal(await page.locator('#grid button[aria-label*="Beer 07"]').count(), 0);
      await context.close();
    } finally { await browser.close(); js.close(); rmSync(jdir, { recursive: true, force: true }); }
  });

  test(`${engineName}: with Firestore blocked, the saved doors still show with a plain notice`, async () => {
    await resetData();
    await seedList(PAST);
    const browser = await engine.launch();
    try {
      const { page, context } = await newPage(browser, device, `/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
      await page.waitForFunction(() => document.querySelectorAll("#grid button.door.open").length === 7, null, { timeout: 20000 });
      await context.route(/127\.0\.0\.1:8085/, (r) => r.abort());
      await page.reload();
      await waitIn(page.locator("#notice"), "Could not reach the server, so this shows the doors saved on this phone.", 30000);
      assert.equal(await openCount(page), 7);
      assert.equal(await page.locator(`#grid button[aria-label*="${NAME(PAST, 7)}"]`).count(), 1);
      await context.close();
      // A phone with nothing saved, Firestore blocked from the start: a plain notice, no names.
      const fresh = await browser.newContext({ ...devices[device] });
      await fresh.route(/127\.0\.0\.1:8085/, (r) => r.abort());
      const p2 = await fresh.newPage();
      await p2.goto(base() + `/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
      await waitIn(p2.locator("#notice"), "Could not reach the server. Some doors may be missing; the page will try again.", 30000);
      assert.equal(await openCount(p2), 0);
      await fresh.close();
    } finally { await browser.close(); }
  });

  test(`${engineName}: year picker, finished-season archive without posting, and the ranking with ties`, async () => {
    await resetData();
    await seedList(PAST);
    await seedList(PAST - 1);
    await seedReviews(PAST, [["alice", "Tester A", 1, 5], ["bob", "Tester B", 1, 4], ["bob", "Tester B", 2, 5],
      ["alice", "Tester A", 3, 4], ["bob", "Tester B", 3, 5]]);
    const browser = await engine.launch();
    try {
      const { page, context } = await newPage(browser, device, "/?emulator=1");
      await page.waitForSelector("#years:not(.hidden)", { timeout: 20000 });
      const options = await page.locator("#year-pick option").allTextContents();
      assert.ok(options.includes(String(PAST)) && options.includes(String(PAST - 1)), options.join(","));
      assert.ok(options.includes(`${seasonNow()} (this season)`), options.join(","));
      await Promise.all([page.waitForURL(/year=/), page.selectOption("#year-pick", String(PAST))]);
      await page.waitForFunction(() => document.querySelectorAll("#grid button.door.open").length === 24, null, { timeout: 20000 });
      assert.equal(await page.locator("#title").textContent(), `Beer Advent ${PAST}`);
      await waitIn(page.locator("#ranking"), "Join in any open door to see the ranking.");
      // Join, then the door shows everyone's reviews without posting (finished season).
      await joinVia(page, 1, "Tester V");
      await waitIn(rv(page), "This season is finished, so everyone's reviews are open.");
      await waitIn(rv(page), "average from 2 reviews");
      assert.equal(await rv(page).locator(".avg .big").textContent(), "4.5");
      // Item 9: writing a late review in a finished season does not claim the
      // others appear after posting (they are already open); Cancel goes back.
      if (PAST >= new Date().getUTCFullYear() - 1) {
        await rv(page).getByRole("button", { name: "Write your review" }).click();
        await waitIn(rv(page), "Your rating");
        assert.ok(!(await rv(page).innerText()).includes("appear after you post yours"));
        await rv(page).getByRole("button", { name: "Cancel" }).click();
        await waitIn(rv(page), "average from 2 reviews");
      }
      await page.locator("#dlg form[method=dialog] button").click();
      await page.click("#rank-btn");
      await page.waitForSelector("#rank-list li", { timeout: 20000 });
      const rows = await page.locator("#rank-list li").allInnerTexts();
      assert.equal(rows.length, 24);
      const flat = rows.map((r) => r.replace(/\s+/g, " ").trim());
      assert.match(flat[0], new RegExp(`^1\\. ${NAME(PAST, 2)} Dec 2 5\\.0 from 1 review$`));
      assert.match(flat[1], new RegExp(`^2\\. ${NAME(PAST, 1)} Dec 1 4\\.5 from 2 reviews$`));
      assert.match(flat[2], new RegExp(`^2\\. ${NAME(PAST, 3)} Dec 3 4\\.5 from 2 reviews$`));
      assert.match(flat[3], new RegExp(`^${NAME(PAST, 4)} Dec 4 No reviews$`));
      assert.match(flat[23], /Dec 24 No reviews$/);
      await context.close();
    } finally { await browser.close(); }
  });

  test(`${engineName}: current-season ranking includes only the beers the viewer has reviewed`, async () => {
    await resetData();
    const S = seasonNow();
    const open = [];
    for (let d = 1; d <= 24; d++) if (revealAt(S, d) < Date.now() - 60000) open.push(d);
    if (!running(S) || open.length < 2) { console.log(`# ${engineName}: no running season with 2 open doors now; not exercised`); return; }
    await seedList(S);
    await seedReviews(S, [["alice", "Tester A", open[0], 2], ["alice", "Tester A", open[1], 5]]);
    const browser = await engine.launch();
    try {
      const { page, context } = await newPage(browser, device, "/?emulator=1");
      await page.waitForFunction((n) => document.querySelectorAll("#grid button.door.open").length === n, open.length, { timeout: 20000 });
      await joinVia(page, open[0], "Tester W");
      await waitIn(rv(page), "Everyone else's reviews for this beer appear after you post yours.");
      await rv(page).getByRole("radio", { name: "4 stars" }).click();
      await rv(page).getByRole("button", { name: "Post review" }).click();
      await waitIn(rv(page), "average from 2 reviews");
      await page.locator("#dlg form[method=dialog] button").click();
      await waitIn(page.locator("#ranking"), "Only the beers you have reviewed are ranked until the season ends.");
      await page.click("#rank-btn");
      await page.waitForSelector("#rank-list li", { timeout: 20000 });
      const rows = (await page.locator("#rank-list li").allInnerTexts()).map((r) => r.replace(/\s+/g, " ").trim());
      assert.deepEqual(rows, [`1. ${NAME(S, open[0])} Dec ${open[0]} 3.0 from 2 reviews`]);
      console.log(`# ${engineName}: running season ${S}: ranking limited to day ${open[0]} of ${open.length} open`);
      await context.close();
    } finally { await browser.close(); }
  });

  test(`${engineName}: Download backup gives every revealed beer, reviews and names, and no unrevealed beer`, async () => {
    await resetData();
    const browser = await engine.launch();
    try {
      await seedList(FUTURE);
      await seedReviews(PAST, [["alice", "Tester A", 4, 3]]);
      const { page, context } = await adminOnOrganizer(browser, device, "Tester Backup");
      const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), page.click("#org-backup")]);
      assert.match(download.suggestedFilename(), /^beeradvent-backup-\d{4}-\d{2}-\d{2}\.json$/);
      const file = await download.path();
      const text = readFileSync(file, "utf8");
      const b = JSON.parse(text);
      assert.equal(b.format, "beeradvent-backup");
      assert.equal(b.project, PROJECT);
      assert.equal(Object.keys(b.seasons[String(PAST)].beers).length, 24);
      assert.equal(b.seasons[String(PAST)].beers["4"], NAME(PAST, 4));
      assert.deepEqual(b.seasons[String(FUTURE)].beers, {});
      assert.ok(!text.includes(`Invented Brew ${FUTURE}`), "no unrevealed beer in the backup");
      assert.deepEqual(Object.values(b.members).map((m) => m.name), ["Tester Backup"]);
      assert.equal(b.reviews.length, 1);
      assert.equal(b.reviews[0].name, "Tester A");
      await waitIn(page.locator("#org-backup-msg"), "Backup downloaded: 24 revealed beers in 2 years, 1 review, 1 member.");
      // ADMIN_READS_RUNNING_SEASON false: running-season days the admin has not posted on are named as left out.
      const S = seasonNow();
      const leftDays = [];
      for (let d = 1; d <= 24; d++) if (revealAt(S, d) <= Date.now()) leftDays.push(d);
      if (running(S) && leftDays.length) {
        const m = await page.locator("#org-backup-msg").textContent();
        assert.ok(m.includes(`Not included: reviews of ${S} for ${leftDays.map((d) => "Dec " + d).join(", ")}, because an organizer can read a running season's reviews of a day only after posting their own review for that day`), m);
        assert.deepEqual(b.notIncluded.runningSeasonReviews.map((x) => [x.year, x.days]), [[S, leftDays]]);
        console.log(`# ${engineName}: backup names ${leftDays.length} running-season days as left out`);
      }
      await context.close();
    } finally { await browser.close(); }
  });
}
