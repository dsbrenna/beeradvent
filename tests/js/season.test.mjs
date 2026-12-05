// Unit tests for site/season.js (no emulator, no browser).
//   npm run test:season
// Fixture years are arbitrary; nothing here depends on today's date.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers.mjs";
import {
  DAYS, revealAt, revealDateLabel, seasonFinished, seasonYear, centralDay, openDays, seasonRunning,
  parseList, unterminatedQuoteLines, checkList, validBeerName, shuffled, rankBeers,
} from "../../site/season.js";

const Y = 2031; // fixture year
const at = (s) => Date.parse(s);

test("reveal time: 23:00 UTC, two days before the beer's day", () => {
  assert.equal(new Date(revealAt(Y, 1)).toISOString(), `${Y}-11-29T23:00:00.000Z`);
  assert.equal(new Date(revealAt(Y, 3)).toISOString(), `${Y}-12-01T23:00:00.000Z`);
  assert.equal(new Date(revealAt(Y, 24)).toISOString(), `${Y}-12-22T23:00:00.000Z`);
  assert.equal(revealDateLabel(Y, 1), "Nov 29");
  assert.equal(revealDateLabel(Y, 2), "Nov 30");
  assert.equal(revealDateLabel(Y, 3), "Dec 1");
});

test("open days follow the clock exactly at the minute", () => {
  assert.deepEqual(openDays(Y, at(`${Y}-11-29T22:59:59Z`)), []);
  assert.deepEqual(openDays(Y, at(`${Y}-11-29T23:00:00Z`)), [1]);
  assert.deepEqual(openDays(Y, at(`${Y}-12-03T23:30:00Z`)), [1, 2, 3, 4, 5]);
  assert.equal(openDays(Y, at(`${Y}-12-22T23:00:00Z`)).length, 24);
  assert.equal(openDays(Y, at(`${Y + 1}-06-01T00:00:00Z`)).length, 24);
});

test("season rollover: Nov 1 (Central) starts season Y; Oct 31 still shows Y-1", () => {
  assert.equal(seasonYear(at(`${Y}-10-31T12:00:00Z`)), Y - 1);
  assert.equal(seasonYear(at(`${Y}-11-01T05:59:00Z`)), Y - 1); // still Oct 31 in Central
  assert.equal(seasonYear(at(`${Y}-11-01T06:00:00Z`)), Y);
  assert.equal(seasonYear(at(`${Y}-11-20T12:00:00Z`)), Y); // late November, before door 1
  assert.equal(seasonYear(at(`${Y}-12-31T23:00:00Z`)), Y);
  assert.equal(seasonYear(at(`${Y + 1}-01-01T05:00:00Z`)), Y); // still Dec 31 in Central
  assert.equal(seasonYear(at(`${Y + 1}-01-15T12:00:00Z`)), Y); // January after the season
  assert.equal(seasonYear(at(`${Y + 1}-07-04T12:00:00Z`)), Y);
});

test("archive cutoff: finished from 00:00 UTC Jan 1; running between door 1 and then", () => {
  assert.equal(seasonFinished(Y, at(`${Y}-12-31T23:59:59Z`)), false);
  assert.equal(seasonFinished(Y, at(`${Y + 1}-01-01T00:00:00Z`)), true);
  assert.equal(seasonRunning(Y, at(`${Y}-11-29T22:59:00Z`)), false);
  assert.equal(seasonRunning(Y, at(`${Y}-11-29T23:00:00Z`)), true);
  assert.equal(seasonRunning(Y, at(`${Y}-12-31T12:00:00Z`)), true);
  assert.equal(seasonRunning(Y, at(`${Y + 1}-01-01T00:00:00Z`)), false);
});

test("centralDay: Nov 30 is 0, Dec 1 is 1, in Central time", () => {
  assert.equal(centralDay(Y, at(`${Y}-12-01T05:59:00Z`)), 0);
  assert.equal(centralDay(Y, at(`${Y}-12-01T06:00:00Z`)), 1);
  assert.equal(centralDay(Y, at(`${Y}-12-25T12:00:00Z`)), 25);
});

// Parsing: the page and src/send_beer.py must both give exactly the results in
// tests/fixtures/parse_cases.json (tests/test_parse_parity.py checks Python).
const CASES = JSON.parse(readFileSync(join(ROOT, "tests", "fixtures", "parse_cases.json"), "utf8")).cases;

test("parseList and unterminatedQuoteLines match the shared fixture", () => {
  assert.ok(CASES.length >= 20);
  for (const c of CASES) {
    assert.deepEqual(parseList(c.input), c.beers, c.name);
    assert.deepEqual(unterminatedQuoteLines(c.input), c.unterminated, c.name);
  }
});

test("parseList still matches send_beer.parse_beers when both run on the fixture (live cross-check)", () => {
  const out = execFileSync("python3", ["-c",
    "import sys, json; sys.path.insert(0, sys.argv[1]); import send_beer; cases = json.load(sys.stdin)['cases']; print(json.dumps([send_beer.parse_beers(c['input']) for c in cases]))",
    join(ROOT, "src")], { input: readFileSync(join(ROOT, "tests", "fixtures", "parse_cases.json")) });
  assert.deepEqual(JSON.parse(out.toString()), CASES.map((c) => parseList(c.input)));
});

test("checkList: exactly 24 or a plain refusal that quotes no beer", () => {
  const list = Array.from({ length: 24 }, (_, i) => `Invented Brew ${i + 1}`);
  assert.deepEqual(checkList(["# header comment", ...list, ""].join("\n")).beers, list);
  const short = checkList(list.slice(0, 23).join("\n"));
  assert.match(short.error, /has 23 beers\. It needs exactly 24/);
  assert.ok(!short.error.includes("Invented"));
  assert.match(checkList(list.concat(["x"]).join("\n")).error, /has 25 beers/);
  const long = list.slice(); long[4] = "x".repeat(101);
  assert.match(checkList(long.join("\n")).error, /^Line 5 of the list is too long/);
  const open = checkList(['"Never closed', ...list.slice(1)].join("\n"));
  assert.match(open.error, /^Line 1 of the list starts with a double quote that is never closed on the same line/);
  assert.ok(!open.error.includes("Never closed"));
  assert.equal(validBeerName("x".repeat(100)), true);
  assert.equal(validBeerName("Brew" + String.fromCharCode(0x200b)), false);
  assert.equal(validBeerName(" "), false);
});

test("shuffled: a permutation, input untouched, and each position takes every beer over many runs", () => {
  const list = Array.from({ length: DAYS }, (_, i) => "B" + i);
  const copy = list.slice();
  const seenAtFirst = new Set();
  for (let i = 0; i < 2000; i++) {
    const s = shuffled(list);
    assert.deepEqual([...s].sort(), [...list].sort());
    seenAtFirst.add(s[0]);
  }
  assert.deepEqual(list, copy);
  assert.equal(seenAtFirst.size, DAYS);
  // Deterministic with an injected index (Fisher-Yates from the end).
  assert.deepEqual(shuffled(["a", "b", "c"], () => 0), ["b", "c", "a"]);
});

test("rankBeers: by average, then count, ties share a place, no-review beers last", () => {
  const rows = rankBeers([
    { day: 1, beer: "One", stars: [4, 4] },
    { day: 2, beer: "Two", stars: [5] },
    { day: 3, beer: "Three", stars: [4, 4] },
    { day: 4, beer: "Four", stars: [4, 4, 4] },
    { day: 5, beer: "Five", stars: [] },
    { day: 6, beer: "", stars: [2, 9, 3.5] }, // only valid stars count
  ]);
  assert.deepEqual(rows.map((r) => [r.rank, r.day, r.count, r.avg]), [
    [1, 2, 1, 5], [2, 4, 3, 4], [3, 1, 2, 4], [3, 3, 2, 4], [5, 6, 1, 2], [null, 5, 0, null],
  ]);
});

test("one archive cutoff: only season.js computes it, and no page text promises 'Jan 1'", () => {
  // The rules finish a season at 00:00 UTC Jan 1 (6 pm Central Dec 31). Every
  // page decision calls seasonFinished(); member-facing text names that instant.
  const files = ["calendar.js", "reviews.js", "organizer.js", "backup.js", "fb.js", "index.html", "organizer.html", "how-to.html"];
  for (const f of files) {
    const text = readFileSync(join(ROOT, "site", f), "utf8");
    assert.ok(!/Date\.UTC\([^)]*\+ 1, 0, 1/.test(text), `${f} computes its own cutoff`);
    assert.ok(!/\bJan 1\b/.test(text), `${f} says "Jan 1"`);
  }
  assert.equal(seasonFinished(Y, Date.UTC(Y + 1, 0, 1) - 1), false);
  assert.equal(seasonFinished(Y, Date.UTC(Y + 1, 0, 1)), true);
});
