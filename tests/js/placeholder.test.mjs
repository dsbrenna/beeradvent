// With the placeholder (or missing) Firebase config, the page must look and
// behave exactly as before: no reviews UI and no Firebase network calls.
// Also checks that ?emulator=1 is ignored on a non-local hostname.
// No emulator needed:  npm run test:placeholder

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { chromium, webkit, devices } from "playwright";
import { buildPreview, serve, FIREBASE_HOSTS } from "./helpers.mjs";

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
    const port = await site({ dropConfig: true });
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
