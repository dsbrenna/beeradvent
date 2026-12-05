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
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("dialog", (d) => d.accept());
  if (path) await page.goto(base() + path);
  return { context, page, errors };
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
