// Beer Advent calendar page. Loaded by index.html as an ES module.
//
// Two sources for the beer names (see CLAUDE.md, "v2: two sources"):
// 1. Firestore, for a year whose list was loaded on the organizer page
//    (seasons/{year} exists). The page works out from the clock which doors
//    are open, reads only those beer docs (the rules refuse unrevealed ones),
//    and caches the revealed names in localStorage, so a repeat visit reads
//    only new doors and the calendar still shows saved doors when Firebase is
//    unreachable or over quota.
// 2. revealed.json, written by the daily GitHub Action, for the current season
//    when it has no Firestore list (the first season ran this way). Exactly
//    the behavior from before v2: the page renders only what revealed.json says.
//
// With the placeholder config (reviews off) only source 2 is used and no
// Firebase request is made.

import {
  DAYS, revealAt, revealDateLabel, seasonFinished, seasonRunning, seasonYear, centralDay, openDays,
} from "./season.js";

const RETRY_MS = 60000;
const CALENDAR_TIMEOUT_MS = 8000;
const CACHE_PREFIX = "beeradvent:beers:";

// Optional ?now=ISO-time overrides the clock for previews and tests. It changes
// labels, countdowns, the season shown and which doors the page asks Firestore
// for. The server still refuses any beer whose real reveal time has not come.
let clockOffset = 0;
const params = new URLSearchParams(window.location.search);
try {
  const q = params.get("now");
  if (q) { const t = Date.parse(q); if (!isNaN(t)) clockOffset = t - Date.now(); }
} catch (e) { /* ignore */ }
const nowMs = () => Date.now() + clockOffset;

const currentSeason = seasonYear(nowMs());
const yearParam = params.get("year");
const viewYear = yearParam && /^[0-9]{4}$/.test(yearParam) ? Number(yearParam) : currentSeason;
const isCurrent = viewYear === currentSeason;

const grid = document.getElementById("grid");
const statusEl = document.getElementById("status");
const hero = document.getElementById("hero");
const noticeEl = document.getElementById("notice");
const dlg = document.getElementById("dlg");
const titleEl = document.getElementById("title");

let mode = "pending";   // "json" | "firestore" | "none"
let revealed = {};      // day -> beer
let dataYear = viewYear;
let count = 0;
let latest = 0;
let loaded = false;
let failed = false;
let notice = "";
let fb = null;          // Firebase connection, when configured
let listToken = null;   // seasons/{year}.updated in ms, for cache validation
let fsFailed = false;   // the last Firestore check failed (retry it)
// revealed.json names are shown only once it is known that this year has no
// Firestore list: Firebase is off (placeholder config), Firestore said so now,
// or Firestore said so earlier while the season was running and it still is
// (the rules forbid creating a list for a running season). Never on a guess,
// so a stale BEERS_URL list can never put names on a Firestore year.
let jsonOk = false;
let jsonData = null;
const NOLIST_PREFIX = "beeradvent:nolist:";
function rememberNoList(year) {
  if (!seasonRunning(year, Date.now())) return;
  try { localStorage.setItem(NOLIST_PREFIX + year, String(Date.now())); } catch (e) { /* ignore */ }
}
function knownNoList(year) {
  try {
    const t = Number(localStorage.getItem(NOLIST_PREFIX + year));
    return t > 0 && seasonRunning(year, t) && seasonRunning(year, Date.now());
  } catch (e) { return false; }
}

// ---------- cache (revealed names only; never anything unrevealed) ----------

function readCache(year) {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_PREFIX + year) || "null");
    if (c && typeof c === "object" && c.beers && typeof c.beers === "object") return c;
  } catch (e) { /* storage off or corrupt */ }
  return null;
}
function writeCache(year, token, beers) {
  try { localStorage.setItem(CACHE_PREFIX + year, JSON.stringify({ token, beers })); } catch (e) { /* storage full or off */ }
}
function dropCache(year) {
  try { localStorage.removeItem(CACHE_PREFIX + year); } catch (e) { /* ignore */ }
}

function setBeers(map, year) {
  const next = {};
  let max = 0, n = 0;
  for (const [k0, beer] of Object.entries(map || {})) {
    const k = Number(k0);
    if (k >= 1 && k <= DAYS && typeof beer === "string" && beer) {
      if (!next[k]) n++;
      next[k] = beer;
      if (k > max) max = k;
    }
  }
  revealed = next;
  latest = max;
  count = n;
  dataYear = year;
}

// ---------- rendering (unchanged look from before v2) ----------

function countdown(ms) {
  let m = Math.floor(ms / 60000);
  if (m < 1) return "less than a minute";
  const d = Math.floor(m / 1440); m -= d * 1440;
  const h = Math.floor(m / 60); m -= h * 60;
  if (d > 0) return d + "d " + h + "h";
  if (h > 0) return h + "h " + m + "m";
  return m + "m";
}

function showDoor(day) {
  if (!revealed[day]) return;
  document.getElementById("dlg-num").textContent = "Dec " + day;
  document.getElementById("dlg-beer").textContent = revealed[day];
  if (typeof dlg.showModal === "function") {
    // reviews.js (optional module) listens for this. Only revealed doors fire it.
    // The data attributes let it catch up if it finishes loading while this is open.
    dlg.setAttribute("data-day", day);
    dlg.setAttribute("data-year", dataYear);
    try {
      document.dispatchEvent(new CustomEvent("beeradvent:door", { detail: { day, year: dataYear } }));
    } catch (e) { /* reviews are optional */ }
    dlg.showModal();
  } else alert("Dec " + day + ": " + revealed[day]);
}

function renderGrid() {
  const today = centralDay(dataYear, nowMs());
  grid.textContent = "";
  for (let day = 1; day <= DAYS; day++) {
    const beer = revealed[day];
    const el = document.createElement(beer ? "button" : "div");
    const num = document.createElement("span");
    num.className = "num";
    num.textContent = day;
    el.appendChild(num);
    if (beer) {
      let cls = "door open";
      let when = "";
      if (day === today) { cls += " today"; when = ", today"; }
      else if (day === today + 1) { cls += " next"; when = ", tomorrow"; }
      else if (day === today + 2) { when = ", day after tomorrow"; }
      el.type = "button";
      el.className = cls;
      el.setAttribute("aria-label", "December " + day + when + ": " + beer);
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = beer;
      el.appendChild(name);
      el.addEventListener("click", () => showDoor(day));
    } else {
      el.className = "door locked";
      el.setAttribute("aria-label", "December " + day + ", not yet revealed");
    }
    grid.appendChild(el);
  }
}

function entry(label, beer, note, kind) {
  const e = document.createElement("div");
  e.className = "entry" + (kind ? " " + kind : "");
  for (const [cls, text] of [["label", label], ["beer", beer], ["note", note]]) {
    if (!text) continue;
    const x = document.createElement("div");
    x.className = cls;
    x.textContent = text;
    e.appendChild(x);
  }
  return e;
}

function renderHero() {
  const items = [];
  const d = centralDay(dataYear, nowMs());
  if (failed && !loaded) {
    items.push(entry("", "", "Could not load the calendar. Retrying."));
  } else if (!loaded) {
    return;
  } else if (mode === "none") {
    items.push(entry("", "", `No beer list was saved for ${viewYear}.`));
  } else if (d > DAYS) {
    items.push(entry("", "", count >= DAYS ? "All 24 beers have been revealed." : "The calendar has ended."));
  } else if (d >= 1) {
    if (revealed[d]) items.push(entry("Today, Dec " + d, revealed[d], "", "key"));
    else items.push(entry("Today, Dec " + d, "", "Updating, check back in a few minutes."));
    if (d + 1 <= DAYS && revealed[d + 1]) items.push(entry("Tomorrow, Dec " + (d + 1), revealed[d + 1], "", "minor"));
    if (d + 2 <= DAYS && revealed[d + 2]) items.push(entry("Day after tomorrow, Dec " + (d + 2), revealed[d + 2], "", "minor"));
  } else if (revealed[1]) {
    // Before Dec 1: d is 0 on Nov 30, -1 on Nov 29.
    const rel = (k) => (k - d === 1 ? "Tomorrow, " : k - d === 2 ? "Day after tomorrow, " : "");
    items.push(entry(rel(1) + "Dec 1", revealed[1], "", "key"));
    if (revealed[2]) items.push(entry(rel(2) + "Dec 2", revealed[2], "", "minor"));
  } else {
    items.push(entry("", "", "The first beer is revealed " + revealDateLabel(dataYear, 1) + " at 5:00 pm Central."));
  }
  hero.textContent = "";
  items.forEach((el) => hero.appendChild(el));
}

function renderStatus() {
  if (failed && !loaded) { statusEl.textContent = ""; return; }
  if (!loaded) return;
  if (mode === "none") { statusEl.textContent = ""; return; }
  if (latest >= DAYS) { statusEl.textContent = "All 24 beers have been revealed."; return; }
  if (centralDay(dataYear, nowMs()) > DAYS) { statusEl.textContent = ""; return; }
  const next = latest + 1;
  const ms = revealAt(dataYear, next) - nowMs();
  if (ms <= 0) { statusEl.textContent = "Door " + next + " is due. Updating, check back in a few minutes."; return; }
  statusEl.textContent = "Door " + next + " opens in " + countdown(ms) + " (" + revealDateLabel(dataYear, next) + ", 5:00 pm Central).";
}

function renderNotice() {
  let text = notice;
  if (!text && loaded && mode === "json" && count === 0 && seasonFinished(viewYear, nowMs()) && dataYear === viewYear) {
    text = `The beers for ${viewYear} are not in the archive yet.`;
  }
  noticeEl.textContent = text;
  noticeEl.classList.toggle("hidden", !text);
}

let lastDay = null;
function render() {
  lastDay = centralDay(dataYear, nowMs());
  titleEl.textContent = "Beer Advent " + dataYear;
  document.title = "Beer Advent " + dataYear;
  renderHero();
  renderGrid();
  renderStatus();
  renderNotice();
  publishState();
}

// For reviews.js (ranking and past years). It may load after this runs, so the
// latest state is also kept on window.
function publishState() {
  if (!loaded) return;
  const detail = { year: dataYear, mode, beers: { ...revealed }, current: isCurrent && dataYear === viewYear };
  window.beerAdventState = detail;
  try { document.dispatchEvent(new CustomEvent("beeradvent:year", { detail })); } catch (e) { /* optional */ }
}

// ---------- source 2: revealed.json ----------

let jsonInFlight = null;
function loadJson() {
  if (jsonInFlight) return jsonInFlight;
  jsonInFlight = fetch("revealed.json?t=" + Date.now(), { cache: "no-store" })
    .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
    .then((data) => { jsonData = data; applyJson(); })
    .catch(() => {
      if (!jsonOk || mode === "firestore" || mode === "none") return;
      failed = true;
      render();
    })
    .finally(() => { jsonInFlight = null; });
  return jsonInFlight;
}

function applyJson() {
  const data = jsonData;
  if (!jsonOk || !data || mode === "firestore" || mode === "none") return;
  const days = data && Array.isArray(data.days) ? data.days : [];
  const map = {};
  days.forEach((d) => { if (d && typeof d.beer === "string") map[Number(d.day)] = d.beer; });
  // Before v2 the page always took the year from revealed.json. It still
  // does when the file has beers; an empty file (after Dec 31) keeps the
  // season year so January shows the season that just ended.
  const fileYear = data && /^[0-9]{4}$/.test(String(data.year)) ? Number(data.year) : viewYear;
  setBeers(map, Object.keys(map).length ? fileYear : viewYear);
  mode = "json";
  loaded = true;
  failed = false;
  render();
}

// ---------- source 1: Firestore ----------

async function loadFirestore() {
  const { F, db } = fb;
  const cache = readCache(viewYear);
  try {
    if (navigator.onLine === false) throw Object.assign(new Error("offline"), { code: "offline" });
    const season = await withTimeout(F.getDoc(F.doc(db, "seasons", String(viewYear))));
    if (!season.exists()) {
      fsFailed = false;
      jsonOk = true;
      rememberNoList(viewYear);
      dropCache(viewYear);
      if (mode === "firestore") { setBeers({}, viewYear); }
      notice = "";
      if (isCurrent) {
        if (mode !== "json") mode = "pending";
        if (jsonData) applyJson(); else loadJson();
      } else {
        mode = "none"; loaded = true; failed = false; render();
      }
      return;
    }
    const u = season.data().updated;
    listToken = u && typeof u.toMillis === "function" ? u.toMillis() : 0;
    let beers = cache && cache.token === listToken ? { ...cache.beers } : {};
    const want = openDays(viewYear, nowMs()).filter((d) => !beers[d]);
    const results = await Promise.allSettled(want.map((d) =>
      withTimeout(F.getDoc(F.doc(db, "seasons", String(viewYear), "beers", String(d))))));
    let unreachable = 0;
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        const v = r.value.exists() ? r.value.data() : null;
        if (v && typeof v.name === "string" && v.name) beers[want[i]] = v.name;
      } else if (!(r.reason && r.reason.code === "permission-denied")) {
        unreachable++;
      }
      // permission-denied: not revealed yet by the server clock (this phone's
      // clock is ahead). The door stays closed and is retried.
    });
    // Keep only doors that are open by this clock (a cached door can never
    // be ahead of the server, but be strict).
    const open = new Set(openDays(viewYear, nowMs()));
    beers = Object.fromEntries(Object.entries(beers).filter(([d]) => open.has(Number(d))));
    fsFailed = false;
    writeCache(viewYear, listToken, beers);
    mode = "firestore";
    setBeers(beers, viewYear);
    loaded = true;
    failed = false;
    notice = unreachable ? "Some doors could not be loaded. Showing what this phone has saved. The page will try again." : "";
    render();
  } catch (e) {
    if (cache) {
      mode = "firestore";
      setBeers(cache.beers, viewYear);
      loaded = true;
      notice = "Could not reach the server, so this shows the doors saved on this phone. The page will try again.";
      render();
    } else if (isCurrent) {
      // No saved doors: show revealed.json (all a list-less season needs) and
      // say that Firestore doors may be missing; retried every minute.
      fsFailed = true;
      notice = "Could not reach the server. Some doors may be missing; the page will try again.";
      showJsonOrNothing();
    } else {
      failed = true;
      notice = `Could not load ${viewYear}. Check your connection and try again.`;
      render();
    }
  }
}

function withTimeout(p) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error("timeout"), { code: "timeout" })), CALENDAR_TIMEOUT_MS); })])
    .finally(() => clearTimeout(t));
}

// Firestore could not say whether this year has a list: show revealed.json only
// if it is already known that the year has none, else an empty calendar.
function showJsonOrNothing() {
  if (jsonOk) {
    if (mode !== "json") mode = "pending";
    if (jsonData) applyJson(); else loadJson();
    return;
  }
  mode = "json";
  setBeers({}, viewYear);
  loaded = true;
  render();
}

// ---------- year picker ----------

async function fillYearPicker() {
  const pick = document.getElementById("year-pick");
  const box = document.getElementById("years");
  const years = new Set([currentSeason, viewYear]);
  try {
    const snap = await withTimeout(fb.F.getDocs(fb.F.collection(fb.db, "seasons")));
    snap.forEach((d) => { if (/^[0-9]{4}$/.test(d.id)) years.add(Number(d.id)); });
  } catch (e) { /* picker shows what it knows */ }
  const sorted = [...years].sort((a, b) => b - a);
  if (sorted.length < 2) return;
  pick.textContent = "";
  for (const y of sorted) {
    const o = document.createElement("option");
    o.value = String(y);
    o.textContent = y === currentSeason ? `${y} (this season)` : String(y);
    if (y === viewYear) o.selected = true;
    pick.appendChild(o);
  }
  pick.onchange = () => {
    const p = new URLSearchParams(window.location.search);
    if (Number(pick.value) === currentSeason) p.delete("year"); else p.set("year", pick.value);
    const qs = p.toString();
    window.location.href = window.location.pathname + (qs ? "?" + qs : "");
  };
  box.classList.remove("hidden");
}

// ---------- start ----------

let lastFetch = 0;
function refresh() {
  lastFetch = Date.now();
  if (fb && (mode === "firestore" || fsFailed)) return loadFirestore();
  if (jsonOk && (mode === "json" || (mode === "pending" && isCurrent))) return loadJson();
  return null;
}

async function start() {
  renderGrid();
  const cache = readCache(viewYear);
  if (cache) {
    mode = "firestore";
    setBeers(cache.beers, viewYear);
    loaded = true;
    render();
  } else if (isCurrent) {
    jsonOk = knownNoList(viewYear);
    loadJson(); // fetched now, shown only once jsonOk
  }
  lastFetch = Date.now();
  let c = null;
  try { c = await (await import("./fb.js")).connect(); } catch (e) { c = null; }
  if (!c) {
    // Firebase off (placeholder config): revealed.json is the only source, as before v2.
    fb = null;
    jsonOk = true;
    if (!isCurrent && !cache) { mode = "none"; loaded = true; render(); }
    else if (isCurrent) { mode = "pending"; if (jsonData) applyJson(); else loadJson(); }
    return;
  }
  if (c.error) {
    fb = null;
    if (cache) { notice = "Could not reach the server, so this shows the doors saved on this phone. Reload the page to try again."; render(); }
    else if (isCurrent) { notice = "Could not reach the server. Some doors may be missing until you reload the page."; showJsonOrNothing(); }
    else { mode = "none"; loaded = true; render(); }
    return;
  }
  fb = c;
  await loadFirestore();
  fillYearPicker();
}

// Update the countdown; refetch every minute once the next door is due, or after a failure.
setInterval(() => {
  if (centralDay(dataYear, nowMs()) !== lastDay) render(); else renderStatus();
  const waiting = loaded && mode !== "none" && latest < DAYS && nowMs() >= revealAt(dataYear, latest + 1);
  const retry = (failed && !loaded) || (notice && fb && (mode === "firestore" || fsFailed));
  if ((waiting || retry) && Date.now() - lastFetch > RETRY_MS) refresh();
}, 1000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
});

// Add to Home Screen hint, hidden when already installed.
const standalone = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone === true;
if (!standalone) {
  const ua = navigator.userAgent || "";
  const ios = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const android = /Android/i.test(ua);
  if (ios) document.getElementById("hint-android").classList.add("hidden");
  if (android) document.getElementById("hint-ios").classList.add("hidden");
  document.getElementById("hint").classList.remove("hidden");
}

start();
