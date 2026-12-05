// Independent review: client-side attacks on site/reviews.js in a real browser
// against the Auth and Firestore emulators.
//   sh scripts/firebase.sh emulators:exec --project demo-beeradvent --only auth,firestore \
//     "node --test --test-concurrency=1 tests/js/e2e.attack.test.mjs"
// Naming as in rules.attack.test.mjs: HOLDS passes today, FINDING asserts the
// safe behavior and fails today. Made-up names only. Chromium only, to keep
// the run short; the code paths under test are engine independent.

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync, readFileSync } from "node:fs";
import { join as pjoin } from "node:path";
import { devices } from "playwright";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc, getDocs, collection, setLogLevel } from "firebase/firestore";
import { ROOT, PREVIEW_YEAR, buildPreview, serve, inviteHashFromScript, rulesText, chromium, assertNoForbiddenRequests } from "./helpers.mjs";

afterEach(assertNoForbiddenRequests);

setLogLevel("silent");

const PROJECT = "demo-beeradvent";
const PASSCODE = "Made Up Test Passcode";
const AUTH = "http://127.0.0.1:9099";
const XSS = `<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>`;

let env, dir, server, port, browser;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT,
    // v2: last year is an open archive under the real rules; these tests are
    // about "post yours first", so they load the rules with only the archive
    // switched off (see rulesText in helpers.mjs and tests/js/e2e.v2.test.mjs).
    firestore: { rules: rulesText({ archive: false }), host: "127.0.0.1", port: 8085 },
  });
  dir = buildPreview();
  ({ server, port } = await serve(dir));
  browser = await chromium.launch();
});
after(async () => {
  browser && await browser.close();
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
async function reviewsOn(day) {
  let docs = [];
  await env.withSecurityRulesDisabled(async (ctx) => {
    docs = (await getDocs(collection(ctx.firestore(), "years", String(PREVIEW_YEAR), "days", String(day), "reviews"))).docs.map((d) => d.data());
  });
  return docs;
}

const url = () => `http://127.0.0.1:${port}/?emulator=1&now=${PREVIEW_YEAR}-12-05T18:00:00Z`;
const rv = (page) => page.locator("#rv");
const waitText = (page, text, timeout = 20000) => rv(page).getByText(text, { exact: false }).first().waitFor({ timeout });

async function newPage(context) {
  const page = await context.newPage();
  page.on("dialog", (d) => d.accept());
  await page.goto(url());
  await page.waitForSelector("#grid button.door.open");
  return page;
}
async function openDoor(page, day) {
  if (await page.locator("#dlg[open]").count()) await page.locator("#dlg form[method=dialog] button").click();
  // v2: the page now works out "today" from the shown season's year (before v2
  // it used a hard-coded year, so ?now in last year never marked a door today),
  // so Dec 5 reads "December 5, today: ...". Match both label forms.
  await page.locator(`#grid button[aria-label^="December ${day}:"], #grid button[aria-label^="December ${day},"]`).click();
  await page.waitForSelector("#dlg[open] #rv");
}
async function join(page, name) {
  await waitText(page, "Display name");
  await page.fill("#rv-name", name);
  await page.fill("#rv-pass", PASSCODE);
  await rv(page).getByRole("button", { name: "Join" }).click();
  await waitText(page, "Posting as");
}
async function postReview(page, stars, comment) {
  await rv(page).getByRole("radio", { name: stars === 1 ? "1 star" : `${stars} stars` }).click();
  if (comment !== undefined) await page.fill("#rv-comment", comment);
  await rv(page).getByRole("button", { name: /Post review|Save changes/ }).click();
}

test("HOLDS: HTML in names and comments is rendered as text (no stored XSS)", async () => {
  await resetData();
  const ctxA = await browser.newContext({ ...devices["Pixel 7"] });
  const ctxB = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const a = await newPage(ctxA);
    await openDoor(a, 5);
    await join(a, `<b>x</b><img src=x onerror=1>`.slice(0, 40));
    await postReview(a, 3, XSS);
    await waitText(a, "(you)");
    const b = await newPage(ctxB);
    await openDoor(b, 5);
    await join(b, "Tester B");
    await postReview(b, 4, "ok");
    await waitText(b, "average from 2 reviews");
    for (const p of [a, b]) {
      assert.equal(await p.evaluate(() => window.__xss), undefined);
      assert.equal(await p.locator("#rv img, #rv script, #rv b").count(), 0);
    }
    assert.ok((await rv(b).innerText()).includes("<img src=x onerror="));
  } finally { await ctxA.close(); await ctxB.close(); }
});

test("HOLDS: 40-char non-Latin and emoji names and a 500-char mixed comment round-trip intact", async () => {
  await resetData();
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const p = await newPage(ctx);
    await openDoor(p, 5);
    const name = "Зоя 山田 \u{1F37A}\u{1F468}‍\u{1F469}‍\u{1F467} مريم".padEnd(40, "x");
    await join(p, name);
    const comment = ("Hoppy \u{1F37A} 漢字 éè ").repeat(40).slice(0, 500);
    await postReview(p, 5, comment);
    await waitText(p, "(you)");
    const [r] = await reviewsOn(5);
    assert.equal(r.name, name);
    assert.equal(r.comment, comment.trim());
  } finally { await ctx.close(); }
});

test("HOLDS: rapid open and close across doors, then post, lands on the last door only", async () => {
  await resetData();
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const p = await newPage(ctx);
    await openDoor(p, 5);
    await join(p, "Tester R");
    for (let i = 0; i < 8; i++) {
      await openDoor(p, 3 + (i % 3)); // 3,4,5,3,4,5,...
    }
    await openDoor(p, 2);
    await waitText(p, "Post review");
    await postReview(p, 2, "for day two");
    await waitText(p, "(you)");
    assert.equal((await reviewsOn(2)).length, 1);
    for (const d of [3, 4, 5]) assert.equal((await reviewsOn(d)).length, 0, "stray review on day " + d);
    assert.equal(await p.locator("#dlg-num").textContent(), "Dec 2");
  } finally { await ctx.close(); }
});

test("HOLDS: double-tapping Post sends one review", async () => {
  await resetData();
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const p = await newPage(ctx);
    await openDoor(p, 5);
    await join(p, "Tester D");
    await rv(p).getByRole("radio", { name: "3 stars" }).click();
    // Three synchronous taps in one task, faster than any human double tap.
    await p.evaluate(() => { const b = document.querySelector("#rv button[type=submit]"); b.click(); b.click(); b.click(); });
    await waitText(p, "(you)");
    assert.equal(await rv(p).getByText("The server did not accept").count(), 0);
    assert.equal((await reviewsOn(5)).length, 1);
  } finally { await ctx.close(); }
});

test("HOLDS (fixed): a second tab (same device) that posts is not told 'not posted' when a review exists", async () => {
  await resetData();
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const p1 = await newPage(ctx);
    await openDoor(p1, 5);
    await join(p1, "Tester T");
    const p2 = await newPage(ctx); // same storage, same uid
    await openDoor(p2, 5);
    await waitText(p2, "Post review");
    await postReview(p1, 4, "first tab");
    await waitText(p1, "(you)");
    await postReview(p2, 1, "second tab");
    await p2.waitForTimeout(3000);
    const msg = await rv(p2).locator(".err").last().textContent();
    console.log("# second tab message:", JSON.stringify(msg));
    assert.equal((await reviewsOn(5)).length, 1);
    assert.ok(!/was not posted/.test(msg), "page says 'not posted' while a review by this person exists: " + msg);
    // It shows the posted state, with the existing review, and says why.
    await waitText(p2, "You had already posted a review for this beer");
    await waitText(p2, "first tab");
  } finally { await ctx.close(); }
});

test("HOLDS (fixed): after a write times out and lands late, a retry shows it as posted, not 'not posted'", async () => {
  await resetData();
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const p = await newPage(ctx);
    await openDoor(p, 5);
    await join(p, "Tester S");
    // Hold Firestore write traffic for 17 s (slow mobile network). navigator.onLine stays true.
    let hold = true;
    await ctx.route(/127\.0\.0\.1:8085\/.*Write\/channel/, async (route) => {
      if (hold) await new Promise((r) => setTimeout(r, 17000));
      await route.continue().catch(() => {});
    });
    await postReview(p, 4, "slow network");
    await waitText(p, "not confirmed as posted", 25000);
    hold = false;
    // Wait for the queued write to reach the server.
    let n = 0;
    for (let i = 0; i < 30 && n === 0; i++) { await p.waitForTimeout(1000); n = (await reviewsOn(5)).length; }
    console.log("# reviews stored after the timeout message:", n);
    // The person does what the message says: try again.
    await rv(p).getByRole("button", { name: "Post review" }).click();
    await p.waitForTimeout(4000);
    const msg = await rv(p).locator(".err").last().textContent();
    console.log("# retry message:", JSON.stringify(msg));
    assert.equal(n, 1, "the timed-out write landed anyway");
    assert.ok(!/was not posted/.test(msg), "retry says 'not posted' although it was: " + msg);
    await waitText(p, "Tester S (you)");
  } finally { await ctx.close(); }
});

test("HOLDS (fixed): the page refuses blank-looking and hidden-character names with a plain message", async () => {
  await resetData();
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const p = await newPage(ctx);
    await openDoor(p, 5);
    await waitText(p, "Display name");
    for (const bad of ["\u200b", "\u202eevil", "Tester\u200bX", "\u3164"]) {
      await p.fill("#rv-name", bad);
      await p.fill("#rv-pass", PASSCODE);
      await rv(p).getByRole("button", { name: "Join" }).click();
      await waitText(p, "Use a name with visible letters, without hidden or control characters.");
    }
    // Nothing was created for those attempts.
    let members = 0;
    await env.withSecurityRulesDisabled(async (c) => { members = (await getDocs(collection(c.firestore(), "members"))).size; });
    assert.equal(members, 0);
    await join(p, "Tester V \u{1F37A}");
  } finally { await ctx.close(); }
});

test("EXPOSURE: clearing site storage gives a new uid; the old review is orphaned and the person can post again", async () => {
  await resetData();
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    let p = await newPage(ctx);
    await openDoor(p, 5);
    await join(p, "Tester C");
    await postReview(p, 5, "first device life");
    await waitText(p, "(you)");
    await p.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase("firebaseLocalStorageDb"); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
    await p.close();
    await ctx.clearCookies();
    p = await newPage(ctx);
    await openDoor(p, 5);
    await waitText(p, "Display name"); // asked to join again
    await join(p, "Tester C");
    await postReview(p, 5, "second device life");
    await waitText(p, "average from 2 reviews");
    assert.equal((await reviewsOn(5)).length, 2);
  } finally { await ctx.close(); }
});
