// Independent review of the pure helpers in site/season.js (no network, no emulator):
//   node --test --test-concurrency=1 tests/js/season.review.test.mjs
// Names: HOLDS (passes), FINDING (asserts the safe behavior, fails today),
// EXPOSURE (documents a limit, passes). Made-up names only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseList, shuffled, cryptoIndex, seasonYear, seasonFinished, seasonRunning, revealAt, openDays, centralDay,
} from "../../site/season.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function pythonParse(text) {
  try {
    const out = execFileSync("python3", ["-c",
      "import sys, json; sys.path.insert(0, sys.argv[1]); import send_beer; print(json.dumps(send_beer.parse_beers(sys.stdin.buffer.read().decode('utf-8-sig'))))",
      join(ROOT, "src")], { input: text, stdio: ["pipe", "pipe", "pipe"] });
    return JSON.parse(out.toString());
  } catch (e) {
    return "python error: " + String(e.stderr).trim().split("\n").pop();
  }
}

test("HOLDS: parsing matches send_beer on tabs, CRLF, BOM, duplicates, long lines, space-only lines, NBSP", () => {
  const cases = ["\tA\t\nB\tC\n", "A\r\nB\r\n", "﻿A\nB", "A\nA\nA\n", "X".repeat(5000) + "\n", "    \n\t\n", " A \n", '"#not a comment",x\n'];
  for (const c of cases) assert.deepEqual(parseList(c), pythonParse(c), JSON.stringify(c).slice(0, 60));
});

test("HOLDS (fixed): parsing differs from send_beer on quoted multi-line fields, lone CR, NUL and some whitespace", () => {
  const cases = {
    "quoted field across lines": '"Multi\nLine Ale",x\nB\n',
    "lone CR line ends": "A\rB\rC",
    "NUL in a line": "A\u0000B\n",
    "U+001F trailing": "A\u001F\nB\n",
    "U+0085 trailing": "A\u0085\nB\n",
    "BOM in the middle": "A\n﻿B\n",
    "unterminated quote": '"abc\nB\n',
  };
  const diffs = [];
  for (const [label, c] of Object.entries(cases)) {
    const js = parseList(c);
    const py = pythonParse(c);
    if (JSON.stringify(js) !== JSON.stringify(py)) diffs.push(`${label}: page ${JSON.stringify(js)} vs send_beer ${JSON.stringify(py)}`);
  }
  assert.deepEqual(diffs, []);
});

test("HOLDS: cryptoIndex has no modulo bias or off-by-one (rejection limit is a multiple of n)", () => {
  for (const n of [1, 2, 3, 7, 23, 24]) {
    const limit = Math.floor(0x100000000 / n) * n;
    assert.equal(limit % n, 0);
    assert.ok(0x100000000 - limit < n);
    for (let i = 0; i < 2000; i++) { const v = cryptoIndex(n); assert.ok(Number.isInteger(v) && v >= 0 && v < n); }
  }
});

test("HOLDS: shuffle of 4 items gives all 24 permutations evenly (chi-square, 96000 runs)", () => {
  const counts = new Map();
  const N = 96000;
  for (let i = 0; i < N; i++) {
    const k = shuffled(["a", "b", "c", "d"]).join("");
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  assert.equal(counts.size, 24);
  const e = N / 24;
  const chi = [...counts.values()].reduce((s, o) => s + (o - e) ** 2 / e, 0);
  // 23 degrees of freedom: p = 0.001 at about 49.7.
  assert.ok(chi < 49.7, "chi-square " + chi.toFixed(1));
});

test("HOLDS: shuffle of 24: every beer reaches every day about equally (24000 runs)", () => {
  const N = 24000;
  const grid = Array.from({ length: 24 }, () => new Array(24).fill(0));
  const list = Array.from({ length: 24 }, (_, i) => i);
  for (let r = 0; r < N; r++) shuffled(list).forEach((v, pos) => { grid[v][pos]++; });
  const e = N / 24;
  for (const row of grid) for (const c of row) assert.ok(Math.abs(c - e) < 6 * Math.sqrt(e), `cell ${c} vs ${e}`);
});

test("HOLDS: clock edges: Nov 1 Central rollover, 23:00 UTC reveal, Jan 1 UTC archive, leap years", () => {
  const Y = 2028; // leap year
  assert.equal(seasonYear(Date.UTC(Y, 10, 1, 5, 59)), Y - 1); // Oct 31 23:59 Central
  assert.equal(seasonYear(Date.UTC(Y, 10, 1, 6, 0)), Y);
  assert.equal(seasonYear(Date.UTC(Y + 1, 0, 1, 3, 0)), Y); // Dec 31 Central evening
  assert.equal(seasonYear(Date.UTC(Y + 1, 9, 31, 12)), Y);
  assert.deepEqual(openDays(Y, Date.UTC(Y, 10, 29, 22, 59, 59)), []);
  assert.deepEqual(openDays(Y, Date.UTC(Y, 10, 29, 23, 0, 0)), [1]);
  assert.equal(openDays(Y, Date.UTC(Y, 11, 22, 23, 0)).length, 24);
  assert.equal(seasonFinished(Y, Date.UTC(Y, 11, 31, 23, 59, 59)), false);
  assert.equal(seasonFinished(Y, Date.UTC(Y + 1, 0, 1)), true);
  assert.equal(seasonRunning(Y, Date.UTC(Y, 11, 31, 23)), true);
  assert.equal(seasonRunning(Y, Date.UTC(Y + 1, 0, 1)), false);
  assert.equal(revealAt(Y, 1), Date.UTC(Y, 10, 29, 23));
  assert.equal(centralDay(Y, Date.UTC(Y, 11, 1, 6)), 1);
});

test("EXPOSURE: on Dec 31 between 6 pm and midnight Central the page still shows the old season while the server already treats it as finished", () => {
  const Y = 2027;
  const t = Date.UTC(Y + 1, 0, 1, 2, 0); // Dec 31, 8 pm Central
  assert.equal(seasonYear(t), Y);
  assert.equal(seasonFinished(Y, t), true);
});
