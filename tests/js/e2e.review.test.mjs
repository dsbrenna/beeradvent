// Independent review of the v2 pages in a real browser (Chromium, Pixel 7)
// against the Auth and Firestore emulators with the REAL rules:
//   sh scripts/firebase.sh emulators:exec --project demo-beeradvent --only auth,firestore \
//     "node --test --test-concurrency=1 tests/js/e2e.review.test.mjs"
// Every browser context comes from helpers.mjs (real Firebase hosts blocked and
// recorded; afterEach fails the test on any attempt). Made-up names only.
// Names: HOLDS (attack blocked, passes), FINDING (asserts the safe behavior,
// fails today), EXPOSURE (documents a design limit, passes).

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { devices } from "playwright";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc, getDocs, collection, Timestamp, setLogLevel } from "firebase/firestore";
import { buildPreview, serve, inviteHashFromScript, rulesText, chromium, assertNoForbiddenRequests } from "./helpers.mjs";

afterEach(assertNoForbiddenRequests);
setLogLevel("silent");

const PROJECT = "demo-beeradvent";
const PASSCODE = "Made Up Review Passcode";
const AUTH = "http://127.0.0.1:9099";
const CY = new Date().getUTCFullYear();
const PAST = CY - 1;
const FUTURE = CY + 1;
const DEVICE = "Pixel 7";
const XSS = (tag) => `<img src=x onerror="window.__xss='${tag}'">Evil ${tag}`;

let env, dir, server, port;
before(async () => {
  env = await initializeTestEnvironment({ projectId: PROJECT, firestore: { rules: rulesText(), host: "127.0.0.1", port: 8085 } });
  dir = buildPreview({ date: `${CY + 5}-01-15` }); // empty revealed.json: names on the page come from Firestore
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
async function seedList(year, name) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    await setDoc(doc(f, "seasons", String(year)), { year, days: 24, updated: Timestamp.now() });
    for (let d = 1; d <= 24; d++) await setDoc(doc(f, "seasons", String(year), "beers", String(d)), { year, day: d, name: name(d) });
  });
}
const base = (p = port) => `http://127.0.0.1:${p}`;
const rv = (page) => page.locator("#rv");
const waitIn = (loc, text, timeout = 20000) => loc.getByText(text, { exact: false }).first().waitFor({ timeout });
async function newPage(browser, path, p = port) {
  const context = await browser.newContext({ ...devices[DEVICE] });
  const page = await context.newPage();
  page.on("dialog", (d) => d.accept());
  if (path) await page.goto(base(p) + path);
  return { context, page };
}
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
async function makeAdmin(name) {
  let uid = null;
  await env.withSecurityRulesDisabled(async (ctx) => {
    (await getDocs(collection(ctx.firestore(), "members"))).forEach((d) => { if (d.data().name === name) uid = d.id; });
  });
  assert.ok(uid);
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "admins", uid), { note: "test admin" }));
}

test("HOLDS (fixed): after the organizer saves a shuffled list, the saved order can be read back from the page's own Firestore cache", async () => {
  await resetData();
  await seedList(PAST, (d) => `Invented Past ${d}`);
  const browser = await chromium.launch();
  try {
    const { page, context } = await newPage(browser, `/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
    await page.waitForSelector("#grid button.door.open", { timeout: 20000 });
    await joinVia(page, 1, "Tester Org");
    await waitIn(rv(page), "No reviews for this beer.");
    await makeAdmin("Tester Org");
    await page.goto(base() + "/organizer.html?emulator=1");
    await page.waitForSelector("#org-year", { timeout: 20000 });
    await page.fill("#org-year", String(FUTURE));
    await page.dispatchEvent("#org-year", "change");
    await waitIn(page.locator("#org-status"), `No list saved for ${FUTURE} yet.`);
    await page.fill("#org-list", Array.from({ length: 24 }, (_, i) => `Pasted Review Brew ${i + 1}`).join("\n"));
    await page.click("#org-save");
    await page.waitForSelector("#org-saved", { timeout: 20000 });
    // What anyone at the organizer's keyboard can type into the console after saving.
    const order = await page.evaluate(async (y) => {
      const m = await import("/fb.js");
      const c = await m.connect();
      const out = [];
      for (let d = 1; d <= 24; d++) {
        try {
          const s = await c.F.getDocFromCache(c.F.doc(c.db, "seasons", String(y), "beers", String(d)));
          out.push(s.exists() ? s.data().name : null);
        } catch (e) { out.push(null); }
      }
      return out;
    }, FUTURE);
    const leaked = order.filter(Boolean);
    assert.equal(leaked.length, 0, `saved order readable from the SDK cache after saving: ${JSON.stringify(order.slice(0, 3))} ...`);
    await context.close();
  } finally { await browser.close(); }
});

test("HOLDS: a beer name or review text with HTML is shown as text everywhere (calendar, door, ranking, organizer, backup message)", async () => {
  await resetData();
  await seedList(PAST, (d) => XSS(`beer${d}`));
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "years", String(PAST), "days", "1", "reviews", "zed"), {
    uid: "zed", name: "Tester Zed", year: PAST, day: 1, stars: 5, comment: XSS("comment"), created: Timestamp.now(), updated: Timestamp.now(),
  }));
  const browser = await chromium.launch();
  try {
    const { page, context } = await newPage(browser, `/?emulator=1&year=${PAST}`);
    await page.waitForFunction(() => document.querySelectorAll("#grid button.door.open").length === 24, null, { timeout: 20000 });
    await joinVia(page, 1, "Tester Xss");
    await waitIn(rv(page), "average from 1 review");
    await page.locator("#dlg form[method=dialog] button").click();
    await page.click("#rank-btn");
    await page.waitForSelector("#rank-list li", { timeout: 20000 });
    await makeAdmin("Tester Xss");
    await page.goto(base() + "/organizer.html?emulator=1");
    await page.waitForSelector("#org-year", { timeout: 20000 });
    await page.fill("#org-year", String(PAST));
    await page.dispatchEvent("#org-year", "change");
    await waitIn(page.locator("#org-status"), `24 beers saved for ${PAST}.`);
    const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), page.click("#org-backup")]);
    await dl.path();
    await waitIn(page.locator("#org-backup-msg"), "Backup downloaded");
    assert.equal(await page.evaluate(() => window.__xss || null), null);
    assert.equal(await page.locator("img[src=x]").count(), 0);
    await context.close();
  } finally { await browser.close(); }
});

test("HOLDS (fixed): for a year with a Firestore list, revealed.json from a stale BEERS_URL list is shown first, and stays when Firestore is unreachable", async () => {
  // Next season the daily job still runs publish.py from BEERS_URL (it is required and
  // must hold 24 lines). If that secret still points at an older list, revealed.json
  // carries the older names for the new year. The calendar shows them on a first visit
  // until Firestore answers, and keeps them if Firestore does not answer.
  await resetData();
  await seedList(PAST, (d) => `Firestore Truth ${d}`);
  const jdir = buildPreview({ date: `${PAST}-12-05` }); // revealed.json for PAST from beers.example.txt ("Beer 01" ...)
  const { server: js, port: jp } = await serve(jdir);
  const browser = await chromium.launch();
  try {
    // Firestore slow: what does the first paint show?
    const ctx1 = await browser.newContext({ ...devices[DEVICE] });
    await ctx1.route(/127\.0\.0\.1:8085/, async (r) => { await new Promise((res) => setTimeout(res, 2500)); r.continue().catch(() => {}); });
    const p1 = await ctx1.newPage();
    await p1.goto(`${base(jp)}/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
    await p1.waitForSelector("#grid button.door.open", { timeout: 20000 });
    const firstPaint = await p1.locator("#grid").innerText();
    await ctx1.close();
    // Firestore unreachable from the start.
    const ctx2 = await browser.newContext({ ...devices[DEVICE] });
    await ctx2.route(/127\.0\.0\.1:8085/, (r) => r.abort());
    const p2 = await ctx2.newPage();
    await p2.goto(`${base(jp)}/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
    await waitIn(p2.locator("#notice"), "Could not reach the server.", 30000);
    const offline = await p2.locator("#grid").innerText();
    await ctx2.close();
    assert.ok(!/Beer 0[1-7]/.test(firstPaint) && !/Beer 0[1-7]/.test(offline),
      `names not in the year's Firestore list were shown: first paint ${/Beer 0[1-7]/.test(firstPaint)}, Firestore down ${/Beer 0[1-7]/.test(offline)}`);
  } finally { await browser.close(); js.close(); rmSync(jdir, { recursive: true, force: true }); }
});

test("EXPOSURE: a localStorage entry planted by any page on the same origin is trusted and shown as beer names (token copied from the public season doc)", async () => {
  // GitHub Pages serves every project of one account from the same origin, so
  // any other page there can write this key. A token equal to the public season
  // doc's `updated` makes the planted names survive the Firestore check too.
  await resetData();
  await seedList(PAST, (d) => `Firestore Truth ${d}`);
  const browser = await chromium.launch();
  try {
    const { page, context } = await newPage(browser, null);
    await page.goto(base() + "/how-to.html");
    const token = await (async () => {
      let t = 0;
      await env.withSecurityRulesDisabled(async (ctx) => {
        (await getDocs(collection(ctx.firestore(), "seasons"))).forEach((d) => { if (d.id === String(PAST)) t = d.data().updated.toMillis(); });
      });
      return t;
    })();
    await page.evaluate(([y, t]) => localStorage.setItem("beeradvent:beers:" + y, JSON.stringify({ token: t, beers: { 1: "Planted Fake 1", 20: "Planted Fake 20" } })), [PAST, token]);
    await page.goto(base() + `/?emulator=1&now=${PAST}-12-05T23:30:00Z`);
    await page.waitForFunction(() => window.beerAdventState && window.beerAdventState.mode === "firestore", null, { timeout: 20000 });
    await page.waitForTimeout(1500);
    const grid = await page.locator("#grid").innerText();
    assert.ok(grid.includes("Planted Fake 1"), "planted name for an open door survives the Firestore check");
    await context.close();
  } finally { await browser.close(); }
});

test("HOLDS: a page clock moved ahead, with ?year= on an unrevealed year, opens nothing and caches nothing", async () => {
  await resetData();
  await seedList(FUTURE, (d) => `Future Secret ${d}`);
  const browser = await chromium.launch();
  try {
    const { page, context } = await newPage(browser, `/?emulator=1&year=${FUTURE}&now=${FUTURE + 1}-02-01T00:00:00Z`);
    await page.waitForFunction(() => window.beerAdventState && window.beerAdventState.mode === "firestore", null, { timeout: 20000 });
    await page.waitForTimeout(1500);
    const all = (await page.content()) + (await page.evaluate(() => JSON.stringify({ ...localStorage })));
    assert.ok(!all.includes("Future Secret"));
    assert.equal(await page.locator("#grid button.door.open").count(), 0);
    await context.close();
  } finally { await browser.close(); }
});
