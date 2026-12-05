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
// year, which is 6:00 pm Central on Dec 31. The rules use the same instant
// (seasonFinished() in firestore.rules). Every page decision about "finished"
// goes through this one function; user-facing text says "Dec 31 at 6:00 pm
// Central", not "Jan 1".
export const FINISHED_LABEL = "Dec 31 at 6:00 pm Central";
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
// One beer per physical line (CRLF, LF or a lone CR). A leading BOM on the text
// is dropped. Each line's first CSV field is taken with Python csv quoting; a
// quote never continues onto the next line, and an unterminated quote is
// refused by checkList. The field is trimmed of control characters, space
// separators, U+2028, U+2029 and U+FEFF at both ends. Blank results and lines
// starting with # are skipped; a first line of beer, beers or name is a header.
// tests/fixtures/parse_cases.json is read by the JS and the Python tests.

const HEADER_WORDS = new Set(["beer", "beers", "name"]);
const TRIM = /^[\p{Cc}\p{Zs}\u2028\u2029\uFEFF]+|[\p{Cc}\p{Zs}\u2028\u2029\uFEFF]+$/gu;

// [first CSV field of one line, quote closed?]
function firstField(line) {
  if (!line.startsWith('"')) {
    const i = line.indexOf(",");
    return [i < 0 ? line : line.slice(0, i), true];
  }
  let out = "";
  for (let i = 1; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (line[i + 1] === '"') { out += '"'; i++; continue; }
      const rest = line.slice(i + 1);
      const j = rest.indexOf(",");
      return [out + (j < 0 ? rest : rest.slice(0, j)), true];
    }
    out += c;
  }
  return [out, false];
}

function parseLines(text) {
  let t = String(text);
  if (t.startsWith("\uFEFF")) t = t.slice(1);
  const found = [];
  t.split(/\r\n|\r|\n/).forEach((line, idx) => {
    if (line === "") return;
    const [field, closed] = firstField(line);
    const cell = field.replace(TRIM, "");
    if (!cell || cell.startsWith("#")) return;
    if (!found.length && HEADER_WORDS.has(cell.toLowerCase())) return;
    found.push({ line: idx + 1, cell, closed });
  });
  return found;
}

// Plain text (one per line) or CSV (first column). Returns the cleaned names in order.
export function parseList(text) {
  return parseLines(text).map((x) => x.cell);
}

// Line numbers whose opening double quote never closes on the same line.
export function unterminatedQuoteLines(text) {
  return parseLines(text).filter((x) => !x.closed).map((x) => x.line);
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
  const open = unterminatedQuoteLines(text);
  if (open.length) {
    return { error: `Line ${open.join(", ")} of the list ${open.length === 1 ? "starts" : "start"} with a double quote that is never closed on the same line. Remove the quote or close it.` };
  }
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
