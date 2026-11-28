// Shared helpers for the browser tests: build a preview copy of site/ with a
// revealed.json made from beers.example.txt (placeholder names only), and serve
// it from a tiny static server on 127.0.0.1.

import { createServer } from "node:http";
import { mkdtempSync, cpSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname, normalize } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));

// Dec 5 of last year: with LEAD_DAYS 2 every door 1..7 is open and, for the rules, already revealed.
export const PREVIEW_YEAR = new Date().getUTCFullYear() - 1;
export const PREVIEW_DATE = `${PREVIEW_YEAR}-12-05`;

export function buildPreview({ dropConfig = false, date = PREVIEW_DATE } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "beeradvent-preview-"));
  cpSync(join(ROOT, "site"), dir, { recursive: true });
  if (dropConfig) rmSync(join(dir, "firebase-config.js"));
  execFileSync("python3", [join(ROOT, "src", "publish.py"), "--out", dir, "--date", date], {
    env: { ...process.env, BEERS_URL: join(ROOT, "beers.example.txt"), BEER_ORDER: "listed", SEED: "" },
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

export const FIREBASE_HOSTS = /gstatic\.com|googleapis\.com|firebaseio|firebaseapp|identitytoolkit|securetoken|:9099|:8085/;
