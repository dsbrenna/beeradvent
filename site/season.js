// Beer Advent: season clock and pure helpers shared by the calendar, the
// reviews module and the organizer page. No network, no DOM. Unit-tested in
// tests/js/season.test.mjs (plain node, no emulator).
//
// The rules in firestore.rules enforce the same reveal and archive times with
// the server clock; these functions only decide what the page asks for.

export const DAYS = 24;
export const LEAD_DAYS = 2; // same as LEAD_DAYS in src/send_beer.py and leadDays() in firestore.rules
export const BEER_NAME_MAX_CHARS = 100; // same as beerNameMaxChars() in firestore.rules
const HOUR = 3600000;
const DAY_MS = 86400000;

// Door D of year Y (the beer for Dec D) is revealed at 23:00 UTC on Dec D minus
// LEAD_DAYS: 5:00 pm Central in late November and December (UTC-6). Date.UTC
// rolls Dec 0 and Dec -1 back to Nov 30 and Nov 29.
export function revealAt(year, day) {
  return Date.UTC(year, 11, day - LEAD_DAYS, 23, 0, 0);
}

// "Nov 29", "Dec 3": the Central date a door opens on.
export function revealDateLabel(year, day) {
  const o = new Date(revealAt(year, day));
  return (o.getUTCMonth() === 10 ? "Nov " : "Dec ") + o.getUTCDate();
}

// Archive cutoff: a season is finished from 00:00 UTC on Jan 1 of the next
// year (6:00 pm Central on Dec 31). Mirrors seasonFinished() in firestore.rules.
export function seasonFinished(year, now) {
  return now >= Date.UTC(year + 1, 0, 1);
}

// Season rollover: the page shows season Y from Nov 1 of Y through Oct 31 of
// Y+1, by the date in Central time (UTC-6 is used all year; the hour of the
// switch is not important). Late November before door 1 shows the new season
// with a countdown; January shows the season that just ended.
export function seasonYear(now) {
  const c = new Date(now - 6 * HOUR);
  return c.getUTCMonth() >= 10 ? c.getUTCFullYear() : c.getUTCFullYear() - 1;
}

// The calendar day number in Central time relative to Dec 1 of `year`:
// Nov 30 is 0, Dec 1 is 1, Dec 25 is 25.
export function centralDay(year, now) {
  return Math.floor((now - 6 * HOUR - Date.UTC(year, 11, 1)) / DAY_MS) + 1;
}

// Days of `year` whose reveal time has passed at `now`, in order.
export function openDays(year, now) {
  const out = [];
  for (let d = 1; d <= DAYS; d++) if (revealAt(year, d) <= now) out.push(d);
  return out;
}

// True while doors of `year` have started opening and the season is not
// finished. Mirrors seasonRunning() in firestore.rules.
export function seasonRunning(year, now) {
  return revealAt(year, 1) <= now && !seasonFinished(year, now);
}

// ---------- beer list parsing (same rules as parse_beers in src/send_beer.py) ----------

const HEADER_WORDS = new Set(["beer", "beers", "name"]);

// First CSV field of one line, with Python csv module quoting ("" is a quote).
function firstField(line) {
  if (!line.startsWith('"')) {
    const i = line.indexOf(",");
    return i < 0 ? line : line.slice(0, i);
  }
  let out = "";
  for (let i = 1; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (line[i + 1] === '"') { out += '"'; i++; continue; }
      // Closing quote; Python keeps anything up to the next comma as well.
      const rest = line.slice(i + 1);
      const j = rest.indexOf(",");
      return out + (j < 0 ? rest : rest.slice(0, j));
    }
    out += c;
  }
  return out;
}

// Plain text (one per line) or CSV (first column). Blank lines and lines
// starting with # are ignored; a first line of "beer", "beers" or "name" is a
// header. Returns the cleaned names in order.
export function parseList(text) {
  const beers = [];
  const lines = String(text).replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  for (const line of lines) {
    if (line === "") continue;
    const cell = firstField(line).trim();
    if (!cell || cell.startsWith("#")) continue;
    if (!beers.length && HEADER_WORDS.has(cell.toLowerCase())) continue;
    beers.push(cell);
  }
  return beers;
}

// Beer names: 1..100 characters, at least one visible character, no control
// or invisible format characters. Same character rules as display names
// (validText() in firestore.rules).
const BANNED = /[\p{Cc}\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/u;
const VISIBLE = /[^\p{Z}\p{Cc}\p{Cf}\u115F\u1160\u3164\uFFA0]/u;
export function validBeerName(n) {
  return typeof n === "string" && n.length >= 1 && n.length <= BEER_NAME_MAX_CHARS
    && !BANNED.test(n) && VISIBLE.test(n);
}

// Checks a pasted list. Returns { beers } or { error } with a plain message.
// The message never quotes a beer name (the organizer may not want to see one).
export function checkList(text) {
  const beers = parseList(text);
  if (beers.length !== DAYS) {
    return { error: `The list has ${beers.length} ${beers.length === 1 ? "beer" : "beers"}. It needs exactly ${DAYS}. Blank lines and lines starting with # are ignored.` };
  }
  const bad = [];
  beers.forEach((b, i) => { if (!validBeerName(b)) bad.push(i + 1); });
  if (bad.length) {
    return { error: `Line ${bad.join(", ")} of the list ${bad.length === 1 ? "is" : "are"} too long (over ${BEER_NAME_MAX_CHARS} characters) or ${bad.length === 1 ? "has" : "have"} hidden characters. Fix ${bad.length === 1 ? "it" : "them"} and try again.` };
  }
  return { beers };
}

// Fisher-Yates with an unbiased random index from crypto.getRandomValues.
// `random(n)` may be injected for tests; it must return an integer 0..n-1.
export function cryptoIndex(n) {
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}
export function shuffled(list, random = cryptoIndex) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------- ranking ----------

// entries: [{ day, beer (string or ""), stars: [numbers] }]
// Returns rows sorted by average stars (high first), then more reviews first,
// then day. Ties (same average and same count) share a rank ("1, 2, 2, 4").
// Beers with no reviews come last with rank null.
export function rankBeers(entries) {
  const rows = entries.map((e) => {
    const stars = (e.stars || []).filter((s) => Number.isInteger(s) && s >= 1 && s <= 5);
    const count = stars.length;
    const avg = count ? stars.reduce((a, b) => a + b, 0) / count : null;
    return { day: e.day, beer: e.beer || "", count, avg };
  });
  const rated = rows.filter((r) => r.count > 0)
    .sort((a, b) => (b.avg - a.avg) || (b.count - a.count) || (a.day - b.day));
  const unrated = rows.filter((r) => r.count === 0).sort((a, b) => a.day - b.day);
  rated.forEach((r, i) => {
    const prev = rated[i - 1];
    r.rank = prev && prev.avg === r.avg && prev.count === r.count ? prev.rank : i + 1;
  });
  unrated.forEach((r) => { r.rank = null; });
  return rated.concat(unrated);
}
