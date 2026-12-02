// With the placeholder (or missing) Firebase config, the page must look and
// behave exactly as before: no reviews UI and no Firebase network calls.
// Also checks that ?emulator=1 is ignored on a non-local hostname.
// No emulator needed:  npm run test:placeholder

import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { devices } from "playwright";
import { chromium, webkit, buildPreview, serve, FIREBASE_HOSTS, forbiddenHits, assertNoForbiddenRequests } from "./helpers.mjs";

afterEach(assertNoForbiddenRequests);

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

async function site(opts) {
  const dir = buildPreview(opts);
  const { server, port } = await serve(dir);
  cleanups.push(async () => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  return port;
}

async function check(browser, device, url, label) {
  const context = await browser.newContext({ ...devices[device] });
  const page = await context.newPage();
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(url);
  await page.waitForSelector("#grid button.door.open");
  assert.equal(await page.locator("#grid .door").count(), 24, label);
  assert.equal(await page.locator("#grid button.door.open").count(), 7, label); // Dec 5 run, LEAD_DAYS 2: doors 1..7
  await page.locator('#grid button[aria-label^="December 1"]').click();
  await page.waitForSelector("#dlg[open]");
  assert.equal(await page.locator("#dlg-num").textContent(), "Dec 1");
  await page.waitForTimeout(1500); // give any stray module work time to show up
  assert.equal(await page.locator("#rv").count(), 0, label + ": reviews UI must not exist");
  assert.equal(await page.getByText("Reviews").count(), 0, label);
  const firebase = requests.filter((u) => FIREBASE_HOSTS.test(u));
  assert.deepEqual(firebase, [], label + ": no Firebase network calls");
  const origin = new URL(url).origin;
  const foreign = requests.filter((u) => !u.startsWith(origin));
  assert.deepEqual(foreign, [], label + ": only same-origin requests");
  assert.deepEqual(errors, [], label + ": no page errors");
  await context.close();
  return requests.length;
}

for (const [name, engine, device, args] of [
  ["webkit", webkit, "iPhone 13", []],
  ["chromium", chromium, "Pixel 7", ["--host-resolver-rules=MAP beeradvent.test 127.0.0.1"]],
]) {
  test(`${name}: placeholder config shows no reviews UI and makes no Firebase calls`, async () => {
    const port = await site();
    const browser = await engine.launch({ args });
    try {
      const n = await check(browser, device, `http://127.0.0.1:${port}/`, "placeholder");
      console.log(`# ${name}: ${n} requests, all same-origin`);
    } finally { await browser.close(); }
  });

  test(`${name}: missing config file behaves the same`, async () => {
    const port = await site({ config: "missing" });
    const browser = await engine.launch({ args });
    try { await check(browser, device, `http://127.0.0.1:${port}/`, "missing config"); }
    finally { await browser.close(); }
  });
}

test("chromium: ?emulator=1 is ignored on a non-local hostname", async () => {
  const port = await site();
  const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP beeradvent.test 127.0.0.1"] });
  try { await check(browser, "Pixel 7", `http://beeradvent.test:${port}/?emulator=1`, "fake public host"); }
  finally { await browser.close(); }
});

test("guard control: a request to a real Firebase API host is blocked in the browser and recorded", async () => {
  const port = await site();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ ...devices["Pixel 7"] })).newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const results = await page.evaluate(async () => Promise.all([
      "https://firestore.googleapis.com/v1/projects/x/databases/(default)/documents/x",
      "https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=x",
      "https://securetoken.googleapis.com/v1/token?key=x",
      "https://example-project.firebaseapp.com/__/auth/iframe",
    ].map((u) => fetch(u).then(() => "reached", () => "blocked"))));
    assert.deepEqual(results, ["blocked", "blocked", "blocked", "blocked"]);
    assert.equal(forbiddenHits.length, 4, "every attempt was recorded");
    forbiddenHits.splice(0); // expected here; afterEach would otherwise fail this test
  } finally { await browser.close(); }
});

test("committed real config on localhost WITHOUT ?emulator=1: any Firebase call is blocked by the guard", async () => {
  // This is the fall-through a test could hit by forgetting the emulator flag.
  // The page would talk to the real project; the guard must stop it in the browser.
  const port = await site({ config: "committed" });
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ ...devices["Pixel 7"] })).newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector("#grid button.door.open");
    await page.locator('#grid button[aria-label^="December 1"]').click();
    await page.waitForSelector("#dlg[open] #rv:not([hidden])", { timeout: 20000 });
    await page.locator("#rv").getByText("Display name").waitFor({ timeout: 20000 });
    await page.fill("#rv-name", "Tester G");
    await page.fill("#rv-pass", "made up guard test passcode");
    await page.locator("#rv").getByRole("button", { name: "Join" }).click();
    await page.locator("#rv").getByText("Could not join.").waitFor({ timeout: 30000 });
    const hits = forbiddenHits.splice(0);
    console.log("# blocked real-project requests:", hits.map((u) => new URL(u).hostname).join(", "));
    assert.ok(hits.some((u) => new URL(u).hostname === "identitytoolkit.googleapis.com"), "sign-in attempt was caught");
  } finally { await browser.close(); }
});
