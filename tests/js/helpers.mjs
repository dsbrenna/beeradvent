// Shared helpers for the browser tests: build a preview copy of site/ with a
// revealed.json made from beers.example.txt (placeholder names only), and serve
// it from a tiny static server on 127.0.0.1.

import { createServer } from "node:http";
import { mkdtempSync, cpSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname, normalize } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium as rawChromium, webkit as rawWebkit } from "playwright";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));

// Dec 5 of last year: with LEAD_DAYS 2 every door 1..7 is open and, for the rules, already revealed.
export const PREVIEW_YEAR = new Date().getUTCFullYear() - 1;
export const PREVIEW_DATE = `${PREVIEW_YEAR}-12-05`;

// config: "placeholder" (default) serves tests/js/fixtures/firebase-config.placeholder.js,
// "committed" serves site/firebase-config.js as committed (the real project),
// "missing" serves no config file at all.
export function buildPreview({ config = "placeholder", date = PREVIEW_DATE } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "beeradvent-preview-"));
  cpSync(join(ROOT, "site"), dir, { recursive: true });
  if (config === "missing") rmSync(join(dir, "firebase-config.js"));
  else if (config === "placeholder") cpSync(join(ROOT, "tests", "js", "fixtures", "firebase-config.placeholder.js"), join(dir, "firebase-config.js"));
  else if (config !== "committed") throw new Error("unknown config " + config);
  execFileSync("python3", [join(ROOT, "src", "publish.py"), "--out", dir, "--date", date], {
    // publish.py checks Firestore for a list of that year (v2 stand-down). In
    // tests it must never reach a real project: a demo- project on a closed
    // local port makes the check "unknown", so publish uses BEERS_URL as before.
    env: { ...process.env, BEERS_URL: join(ROOT, "beers.example.txt"), BEER_ORDER: "listed", SEED: "",
      FIREBASE_PROJECT: "demo-beeradvent", FIRESTORE_BASE: "http://127.0.0.1:9" },
    stdio: "ignore",
  });
  return dir;
}

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".webmanifest": "application/manifest+json",
};

export function serve(dir) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
      let file = normalize(join(dir, path));
      if (!file.startsWith(dir)) { res.writeHead(403).end(); return; }
      if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
      if (!existsSync(file)) { res.writeHead(404).end("not found"); return; }
      res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
      res.end(readFileSync(file));
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

export function inviteHashFromScript(passcode) {
  return execFileSync("python3", [join(ROOT, "scripts", "invite_hash.py")], { input: passcode + "\n" }).toString().trim();
}

// firestore.rules as text. archive: false switches off only seasonFinished()
// (the v2 finished-season open read), so last year behaves like a running
// season and "post yours first" can be tested on any day of the year.
const ARCHIVE_FN = "function seasonFinished(y) { return request.time >= timestamp.date(y + 1, 1, 1); }";
export function rulesText({ archive = true } = {}) {
  const rules = readFileSync(join(ROOT, "firestore.rules"), "utf8");
  if (archive) return rules;
  const off = rules.replace(ARCHIVE_FN, "function seasonFinished(y) { return false; }");
  if (off === rules) throw new Error("seasonFinished() not found in firestore.rules");
  return off;
}

export const FIREBASE_HOSTS = /gstatic\.com|googleapis\.com|firebaseio|firebaseapp|identitytoolkit|securetoken|:9099|:8085/;

// ---------- No test may ever reach a real Firebase project ----------
// Every browser context created through these engines blocks (aborts inside
// the browser, before anything leaves the machine) and records any request to
// Google or Firebase API hosts. Tests import chromium/webkit from here, never
// from "playwright"; tests/test_browser_guard.py fails if one does.
const FORBIDDEN_HOSTS = new Set([
  "firestore.googleapis.com", "identitytoolkit.googleapis.com", "securetoken.googleapis.com",
]);
export function isForbidden(url) {
  let h;
  try { h = new URL(String(url)).hostname; } catch (e) { return false; }
  return FORBIDDEN_HOSTS.has(h) || h.endsWith(".googleapis.com") || h.endsWith(".firebaseapp.com")
    || h.endsWith(".firebaseio.com") || h.endsWith(".web.app");
}
export const forbiddenHits = [];

async function guardContext(context) {
  await context.route((url) => isForbidden(url), (route) => {
    forbiddenHits.push(route.request().url());
    return route.abort("blockedbyclient");
  });
  return context;
}

function guarded(engine) {
  return {
    name: () => engine.name(),
    async launch(opts) {
      const browser = await engine.launch(opts);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (o) => guardContext(await newContext(o));
      browser.newPage = async (o) => (await browser.newContext(o)).newPage();
      return browser;
    },
  };
}
export const chromium = guarded(rawChromium);
export const webkit = guarded(rawWebkit);

// Call from afterEach in every browser test file.
export function assertNoForbiddenRequests() {
  const hits = forbiddenHits.splice(0);
  if (hits.length) throw new Error("Test tried to reach a real Firebase/Google API (blocked): " + hits.join(", "));
}
