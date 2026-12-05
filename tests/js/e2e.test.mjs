// End to end: the real page, in real browser engines (WebKit as iPhone,
// Chromium as Android), against the Auth and Firestore emulators.
//   npm run test:e2e
// Two made-up users join. The first posts; the second cannot see it until
// posting; then both see both. Also covers wrong passcode, edit, admin delete,
// offline load and offline write. Screenshots (phone size) go to screenshots/.

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, readFileSync } from "node:fs";
import { join as pjoin } from "node:path";
import { devices } from "playwright";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc, getDocs, collection, setLogLevel } from "firebase/firestore";
import { ROOT, PREVIEW_YEAR, buildPreview, serve, inviteHashFromScript, rulesText, FIREBASE_HOSTS, chromium, webkit, assertNoForbiddenRequests } from "./helpers.mjs";

afterEach(assertNoForbiddenRequests);

setLogLevel("silent");

const PROJECT = "demo-beeradvent";
const PASSCODE = "Made Up Test Passcode";
const SHOTS = pjoin(ROOT, "screenshots");
const AUTH = "http://127.0.0.1:9099";

let env, dir, server, port;

before(async () => {
  mkdirSync(SHOTS, { recursive: true });
  env = await initializeTestEnvironment({
    projectId: PROJECT,
    // v2: last year is an open archive under the real rules; these tests are
    // about "post yours first", so they load the rules with only the archive
    // switched off (see rulesText in helpers.mjs and tests/js/e2e.v2.test.mjs).
    firestore: { rules: rulesText({ archive: false }), host: "127.0.0.1", port: 8085 },
  });
  dir = buildPreview();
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
  // The invite id comes from the same script the owner will use.
  const hash = inviteHashFromScript(PASSCODE);
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "invites", hash), { note: "test invite" }));
}

async function uidOf(name) {
  let uid = null;
  await env.withSecurityRulesDisabled(async (ctx) => {
    const snap = await getDocs(collection(ctx.firestore(), "members"));
    snap.forEach((d) => { if (d.data().name === name) uid = d.id; });
  });
  return uid;
}

const url = (extra = "") => `http://127.0.0.1:${port}/?emulator=1&now=${PREVIEW_YEAR}-12-05T18:00:00Z${extra}`;

async function newUser(browser, device) {
  const context = await browser.newContext({ ...devices[device] });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (process.env.E2E_TRACE) console.log("# console", m.type(), m.text().slice(0, 160)); });
  page.on("framenavigated", (f) => { if (process.env.E2E_TRACE && f === page.mainFrame()) console.log("# navigated", errors.length); });
  page.on("dialog", (d) => d.accept());
  await page.goto(url());
  await page.waitForSelector("#grid button.door.open");
  return { context, page, errors };
}

async function openDoor(page, day) {
  if (await page.locator("#dlg[open]").count()) await page.locator("#dlg form[method=dialog] button").click();
  await page.locator(`#grid button[aria-label^="December ${day}:"], #grid button[aria-label^="December ${day},"]`).click();
  await page.waitForSelector("#dlg[open] #rv");
}

const rv = (page) => page.locator("#rv");
async function waitText(page, text) {
  await rv(page).getByText(text, { exact: false }).first().waitFor({ timeout: 20000 });
}

async function join(page, name, pass) {
  await waitText(page, "Display name");
  await page.fill("#rv-name", name);
  await page.fill("#rv-pass", pass);
  await rv(page).getByRole("button", { name: "Join" }).click();
}

async function postReview(page, stars, comment) {
  await rv(page).getByRole("radio", { name: stars === 1 ? "1 star" : `${stars} stars` }).click();
  if (comment !== undefined) await page.fill("#rv-comment", comment);
  await rv(page).getByRole("button", { name: /Post review|Save changes/ }).click();
}

for (const [engineName, engine, device] of [["webkit", webkit, "iPhone 13"], ["chromium", chromium, "Pixel 7"]]) {
  test(`${engineName} (${device}): join, hidden-until-posted, both see both, edit, admin delete, offline`, async () => {
    await resetData();
    const browser = await engine.launch();
    const shot = (page, name) => page.screenshot({ path: pjoin(SHOTS, `${engineName}-${name}.png`) });
    try {
      const a = await newUser(browser, device);
      const b = await newUser(browser, device);

      // Unrevealed door: no dialog, nothing about reviews.
      await a.page.locator('#grid .door.locked[aria-label^="December 8,"]').click();
      assert.equal(await a.page.locator("#dlg[open]").count(), 0);
      assert.equal(await a.page.locator("#rv:visible").count(), 0);
      await shot(a.page, "00-calendar");

      // A: first use asks for name and passcode.
      await openDoor(a.page, 5);
      await waitText(a.page, "Join to rate this beer");
      await shot(a.page, "01-join");

      // Wrong passcode is refused with a clear message.
      await join(a.page, "Tester A", "not the passcode");
      await waitText(a.page, "That passcode is not right.");
      await shot(a.page, "02-wrong-passcode");

      // Right passcode, typed with different case and stray spaces.
      await a.page.fill("#rv-pass", "  made up TEST passcode ");
      await rv(a.page).getByRole("button", { name: "Join" }).click();
      await waitText(a.page, "Posting as Tester A.");
      await waitText(a.page, "Everyone else's reviews for this beer appear after you post yours.");
      await shot(a.page, "03-form");

      // Posting without stars is refused in the page.
      await rv(a.page).getByRole("button", { name: "Post review" }).click();
      await waitText(a.page, "Pick 1 to 5 stars first.");

      await postReview(a.page, 4, "Crisp, a little bitter. Made-up test comment.");
      await waitText(a.page, "Tester A (you)");
      await waitText(a.page, "average from 1 review");
      assert.equal(await rv(a.page).locator(".avg .big").textContent(), "4.0");
      await shot(a.page, "04-a-posted");

      // B joins and sees only the form: nothing of A's review.
      await openDoor(b.page, 5);
      await join(b.page, "Tester B", PASSCODE);
      await waitText(b.page, "Posting as Tester B.");
      const before = await b.page.locator("#dlg").innerText();
      assert.ok(!before.includes("Tester A"), "B must not see A's name before posting");
      assert.ok(!before.includes("Crisp"), "B must not see A's comment before posting");
      assert.ok(!before.includes("average"), "B must not see an average before posting");
      await shot(b.page, "05-b-before-posting");

      // B posts; now both are visible to B.
      await postReview(b.page, 2, "Not for me. Made-up test comment.");
      await waitText(b.page, "Tester B (you)");
      await waitText(b.page, "Tester A");
      await waitText(b.page, "average from 2 reviews");
      assert.equal(await rv(b.page).locator(".avg .big").textContent(), "3.0");
      await shot(b.page, "06-b-after-posting");

      // A refreshes and sees both.
      await rv(a.page).getByRole("button", { name: "Refresh" }).click();
      await waitText(a.page, "average from 2 reviews");
      await waitText(a.page, "Tester B");
      await shot(a.page, "07-a-sees-both");

      // A edits (EDIT_AFTER_POST is true).
      await rv(a.page).getByRole("button", { name: "Edit" }).click();
      await waitText(a.page, "Save changes");
      await shot(a.page, "08-a-editing");
      await postReview(a.page, 5, "Better on a second try. Made-up test comment.");
      await waitText(a.page, "Better on a second try.");
      assert.equal(await rv(a.page).locator(".avg .big").textContent(), "3.5");

      // Make A an admin the way the owner would (console), then reload.
      const uidA = await uidOf("Tester A");
      assert.ok(uidA);
      await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "admins", uidA), { note: "test admin" }));
      assert.deepEqual(a.errors, [], "no page errors for A before reload");
      await a.page.goto(url());
      await a.page.waitForSelector("#grid button.door.open");
      // WebKit reports the SDK's in-flight channel requests, aborted by the
      // reload, as page errors ("Fetch API cannot load ... access control
      // checks"). Seen only at unload; drop exactly those.
      a.errors.splice(0, a.errors.length, ...a.errors.filter((e) => !/Fetch API cannot load .*127\.0\.0\.1:8085/.test(e)));
      await openDoor(a.page, 5);
      await waitText(a.page, "Delete");
      assert.equal(await rv(a.page).getByRole("button", { name: "Delete" }).count(), 2);
      await shot(a.page, "09-admin-delete-buttons");
      // B's review is the second (ordered by time posted).
      await rv(a.page).getByRole("button", { name: "Delete" }).nth(1).click();
      await waitText(a.page, "average from 1 review");
      assert.equal(await rv(a.page).getByText("Tester B").count(), 0);
      // B lost their review, so B is back to the form and sees nothing again.
      await openDoor(b.page, 5);
      await waitText(b.page, "Posting as Tester B.");
      assert.ok(!(await b.page.locator("#dlg").innerText()).includes("Tester A"));
      // Non-admin B sees no Delete button on day 6 after posting there.
      await openDoor(b.page, 6);
      await postReview(b.page, 3, "");
      await waitText(b.page, "average from 1 review");
      assert.equal(await rv(b.page).getByRole("button", { name: "Delete" }).count(), 0);

      // No page errors while online. (Offline, WebKit reports the SDK's own
      // aborted channel requests as page errors; those are not app failures.)
      assert.deepEqual(a.errors, [], "no page errors for A");
      assert.deepEqual(b.errors, [], "no page errors for B");

      // Offline: load fails visibly.
      await b.context.setOffline(true);
      await openDoor(b.page, 4);
      await waitText(b.page, "You are offline, so reviews cannot load.");
      await shot(b.page, "10-offline-load");
      // Offline write fails visibly and nothing is stored.
      await b.context.setOffline(false);
      await rv(b.page).getByRole("button", { name: "Try again" }).click();
      await waitText(b.page, "Posting as Tester B.");
      await b.context.setOffline(true);
      await postReview(b.page, 4, "Should not be stored.");
      await waitText(b.page, "You are offline. Your review was not posted.");
      await shot(b.page, "11-offline-post");
      await b.context.setOffline(false);
      let day4 = 0;
      await env.withSecurityRulesDisabled(async (ctx) => {
        day4 = (await getDocs(collection(ctx.firestore(), "years", String(PREVIEW_YEAR), "days", "4", "reviews"))).size;
      });
      assert.equal(day4, 0, "offline post must not be stored");
      const unexpected = b.errors.filter((e) => !/Fetch API cannot load .*127\.0\.0\.1:8085/.test(e));
      assert.deepEqual(unexpected, [], "only SDK channel errors while offline");
      await a.context.close();
      await b.context.close();
    } finally {
      await browser.close();
    }
  });
}

test("a door shown before its reviews open says when they open, with no form", async () => {
  // A preview for next year's Dec 5 (as a manual run with a date input would show).
  const future = new Date().getUTCFullYear() + 1;
  const fdir = buildPreview({ date: `${future}-12-05` });
  const { server: fserver, port: fport } = await serve(fdir);
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ ...devices["Pixel 7"] })).newPage();
    await page.goto(`http://127.0.0.1:${fport}/?emulator=1`);
    await page.waitForSelector("#grid button.door.open");
    await page.locator('#grid button[aria-label^="December 5"]').click();
    await page.waitForSelector("#dlg[open] #rv:not([hidden])", { timeout: 20000 });
    await waitText(page, "Reviews for this beer open Dec 3 at 5:00 pm Central.");
    assert.equal(await page.locator("#rv-name, #rv-comment").count(), 0);
  } finally { await browser.close(); fserver.close(); rmSync(fdir, { recursive: true, force: true }); }
});

test("with the committed real config, ?emulator=1 on localhost uses demo-beeradvent and the emulators only", async () => {
  await resetData();
  const rdir = buildPreview({ config: "committed" });
  const { server: rserver, port: rport } = await serve(rdir);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ ...devices["Pixel 7"] });
    const page = await context.newPage();
    const requests = [];
    page.on("request", (r) => requests.push(r.url()));
    await page.goto(`http://127.0.0.1:${rport}/?emulator=1&now=${PREVIEW_YEAR}-12-05T18:00:00Z`);
    await page.waitForSelector("#grid button.door.open");
    await openDoor(page, 5);
    await join(page, "Tester E", PASSCODE);
    await waitText(page, "Posting as Tester E.");
    await postReview(page, 3, "Emulator only. Made-up test comment.");
    await waitText(page, "Tester E (you)");
    const hosts = [...new Set(requests.map((u) => new URL(u).host))].sort();
    console.log("# hosts contacted:", hosts.join(", "));
    const allowed = new Set([`127.0.0.1:${rport}`, "127.0.0.1:9099", "127.0.0.1:8085", "www.gstatic.com"]);
    // The Auth SDK loads Google's static gapi iframe loader (no project id, no key,
    // no quota). Allowed only for exactly these static script paths.
    const gapiStatic = (u) => { const x = new URL(u); return x.host === "apis.google.com" && (x.pathname === "/js/api.js" || x.pathname.startsWith("/_/scs/abc-static/")); };
    const other = requests.filter((u) => !allowed.has(new URL(u).host) && !gapiStatic(u));
    assert.deepEqual(other, [], "only the local server, the emulators, the SDK CDN and the static gapi loader");
    assert.ok(!requests.some((u) => /AIza|885ad/.test(u)), "no real api key or project id in any request");
    assert.ok(requests.some((u) => u.includes("127.0.0.1:9099")), "auth went to the Auth emulator");
    const fs = requests.filter((u) => u.includes("127.0.0.1:8085"));
    assert.ok(fs.length > 0, "Firestore went to the emulator");
    assert.ok(fs.every((u) => !u.includes("database=") || u.includes("projects%2Fdemo-beeradvent")), "Firestore project is demo-beeradvent");
    assert.ok(fs.some((u) => u.includes("projects%2Fdemo-beeradvent")));
    assert.ok(!requests.some((u) => u.includes("beeradvent-885ad")), "real project id never appears in a request");
    // The review landed in the emulator's demo project.
    let n = 0;
    await env.withSecurityRulesDisabled(async (ctx) => {
      n = (await getDocs(collection(ctx.firestore(), "years", String(PREVIEW_YEAR), "days", "5", "reviews"))).size;
    });
    assert.equal(n, 1);
    await context.close();
  } finally { await browser.close(); rserver.close(); rmSync(rdir, { recursive: true, force: true }); }
});

test("emulator mode really talks to the emulators (control for the placeholder test)", async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ ...devices["Pixel 7"] });
    const page = await context.newPage();
    const requests = [];
    page.on("request", (r) => requests.push(r.url()));
    await page.goto(url());
    await page.waitForSelector("#grid button.door.open");
    // Tap a door immediately, before the SDK has finished downloading, to
    // check the late-loading module still fills in that open dialog.
    await page.locator('#grid button[aria-label^="December 1"]').click();
    await page.waitForSelector("#dlg[open] #rv:not([hidden])", { timeout: 20000 });
    await waitText(page, "Display name");
    assert.ok(requests.some((u) => FIREBASE_HOSTS.test(u)), "expected SDK or emulator requests");
    await context.close();
  } finally { await browser.close(); }
});
