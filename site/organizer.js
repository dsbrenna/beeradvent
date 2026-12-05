// Beer Advent organizer page: load a year's 24 beers, fix one unrevealed beer,
// download a backup. Only admins (admins/{uid}) can use it; the rules enforce
// that, this page only avoids showing a form that would be refused.
//
// The surprise rule: after saving, this page does not show the saved order. It
// shows only counts and revealed / not revealed per day, with no names. The
// server never lets anyone read a beer before its reveal, admins included.
// The organizer's own browser necessarily sends the list, and the Firestore
// SDK keeps what it wrote in memory, so after a save or a fix the page
// terminates its Firestore instance, clears any local persistence and reloads,
// carrying only the success message (no names) across in sessionStorage.

import { connect, el, withTimeout, requireOnline, whoAmI } from "./fb.js";
import {
  DAYS, revealAt, revealDateLabel, seasonFinished, seasonRunning, checkList, shuffled, validBeerName,
  BEER_NAME_MAX_CHARS,
} from "./season.js";
import { collectBackup, backupSummary, LEFT_OUT_REASON } from "./backup.js";

const main = document.getElementById("org-main");
const MESSAGE_KEY = "beeradvent:org-message";

// The message left by purgeAndReload: { year, text } or null. Read once.
function takeMessage() {
  try {
    const raw = sessionStorage.getItem(MESSAGE_KEY);
    sessionStorage.removeItem(MESSAGE_KEY);
    const m = raw && JSON.parse(raw);
    if (m && /^20[0-9][0-9]$/.test(String(m.year)) && typeof m.text === "string") return m;
  } catch (e) { /* storage off */ }
  return null;
}

function show(...kids) {
  main.textContent = "";
  for (const k of kids) if (k) main.append(k);
}
const para = (text, cls) => el("p", { class: cls || null, text });

function defaultYear(now) {
  const y = new Date(now).getUTCFullYear();
  return revealAt(y, 1) > now ? y : y + 1;
}

function errorText(e, what) {
  if (e && e.code === "offline") return `You are offline. ${what} Connect and try again.`;
  if (e && e.code === "timeout") return `Not confirmed. ${what} Check your connection, then check the status before trying again.`;
  if (e && e.code === "permission-denied") return `The server refused this. ${what}`;
  return `Something went wrong. ${what} Check your connection and try again.`;
}

async function start() {
  const c = await connect();
  if (!c) { show(para("The organizer page needs the reviews feature to be set up first.")); return; }
  if (c.error) { show(para("Could not load. Check your connection, then reload the page.", "err")); return; }
  let who;
  try { who = await whoAmI(c); } catch (e) {
    show(para("Could not check who you are. Check your connection, then reload the page.", "err"));
    return;
  }
  if (!who.member) { show(para("This page is for the organizer. Open the calendar, join in any open door, then come back.")); return; }
  if (!who.admin) { show(para("This page is for the organizer only.")); return; }
  new Organizer(c, who).render();
}

class Organizer {
  constructor(c, who) {
    Object.assign(this, { c, who, F: c.F, db: c.db });
    this.year = defaultYear(Date.now());
    this.exists = false;
    this.message = takeMessage();
    if (this.message) this.year = Number(this.message.year);
  }

  // After a save or a fix: drop everything the SDK holds about what was
  // written, then reload. Only the message text (year and day numbers, never a
  // name) survives, in sessionStorage.
  async purgeAndReload(text, year) {
    try { sessionStorage.setItem(MESSAGE_KEY, JSON.stringify({ year, text })); } catch (e) { /* message lost; data is saved */ }
    try { await this.F.terminate(this.db); } catch (e) { /* already gone */ }
    try { await this.F.clearIndexedDbPersistence(this.db); } catch (e) { /* memory cache only */ }
    window.location.reload();
  }

  seasonRef(y = this.year) { return this.F.doc(this.db, "seasons", String(y)); }
  beerRef(day, y = this.year) { return this.F.doc(this.db, "seasons", String(y), "beers", String(day)); }

  render() {
    this.yearInput = el("input", { type: "number", id: "org-year", inputmode: "numeric", value: String(this.year) });
    this.yearInput.addEventListener("change", () => this.pickYear());
    this.statusBox = el("section", { id: "org-status", class: "card", "aria-live": "polite" });
    this.loadBox = el("section", { id: "org-load", class: "card" });
    this.fixBox = el("section", { id: "org-fix", class: "card" });
    const backupMsg = el("p", { id: "org-backup-msg", class: "muted", "aria-live": "polite" });
    const backupBtn = el("button", { type: "button", id: "org-backup", text: "Download backup" });
    backupBtn.addEventListener("click", () => this.backup(backupBtn, backupMsg));
    show(
      el("p", { class: "muted", text: `Signed in as ${this.who.member.name}, organizer.` }),
      el("div", { class: "row" }, el("label", { for: "org-year", text: "Year" }), this.yearInput),
      this.statusBox, this.loadBox, this.fixBox,
      el("section", { class: "card" },
        el("h2", { text: "Backup" }),
        para("Downloads a file with every revealed beer of every year, every review and every member's display name. Beers that are not revealed yet are never in it.", "muted"),
        backupBtn, backupMsg));
    this.refresh(this.message ? this.message.text : undefined);
  }

  pickYear() {
    const raw = String(this.yearInput.value).trim();
    if (!/^20[0-9][0-9]$/.test(raw)) { this.yearInput.value = String(this.year); return; }
    const y = Number(raw);
    if (y === this.year) return; // same year: keep whatever is typed in the box
    this.year = y;
    this.refresh();
  }

  async refresh(message) {
    const year = this.year;
    this.statusBox.textContent = "";
    this.statusBox.append(el("h2", { text: `Status for ${year}` }), para("Checking."));
    this.loadBox.textContent = "";
    this.fixBox.textContent = "";
    try {
      requireOnline();
      this.exists = (await withTimeout(this.F.getDoc(this.seasonRef(year)))).exists();
    } catch (e) {
      if (year !== this.year) return;
      this.statusBox.textContent = "";
      this.statusBox.append(el("h2", { text: `Status for ${year}` }),
        para(errorText(e, "The status could not be checked."), "err"),
        el("button", { type: "button", text: "Try again", onclick: () => this.refresh() }));
      return;
    }
    if (year !== this.year) return;
    this.renderStatus(message);
    this.renderLoad();
    this.renderFix();
  }

  renderStatus(message) {
    const year = this.year;
    const now = Date.now();
    const kids = [el("h2", { text: `Status for ${year}` })];
    if (message) kids.push(el("p", { id: "org-saved", class: "ok", role: "status", text: message }));
    kids.push(para(this.exists ? `24 beers saved for ${year}.` : `No list saved for ${year} yet.`, "strong"));
    if (seasonFinished(year, now)) kids.push(para("This season is finished. Everyone can see all its beers and reviews.", "muted"));
    else if (seasonRunning(year, now)) kids.push(para("Doors for this season are opening now.", "muted"));
    else kids.push(para(`The first door opens ${revealDateLabel(year, 1)} at 5:00 pm Central.`, "muted"));
    if (this.exists) {
      const items = [];
      for (let d = 1; d <= DAYS; d++) {
        const open = revealAt(year, d) <= now;
        items.push(el("li", { class: open ? "on" : "" },
          el("span", { text: `Dec ${d}` }),
          el("span", { text: open ? "revealed" : `not revealed (opens ${revealDateLabel(year, d)})` })));
      }
      kids.push(el("ul", { class: "days", id: "org-days" }, ...items));
    }
    this.statusBox.textContent = "";
    this.statusBox.append(...kids);
  }

  renderLoad() {
    const year = this.year;
    const now = Date.now();
    const box = this.loadBox;
    box.textContent = "";
    box.append(el("h2", { text: this.exists ? "Replace the list" : "Load the list" }));
    if (seasonRunning(year, now)) {
      box.append(para(`Doors for ${year} have started opening, so the whole list can no longer be loaded or replaced.`
        + (this.exists ? " To fix a beer that is not revealed yet, use Fix one beer below." : " This season uses the list from the daily job. You can load it here once the season is finished (from Dec 31 at 6:00 pm Central)."), "muted"));
      return;
    }
    const err = el("p", { class: "err", role: "alert", id: "org-load-err" });
    const text = el("textarea", { id: "org-list", rows: "12", spellcheck: "false", autocapitalize: "off", autocomplete: "off" });
    const keep = el("input", { type: "radio", name: "org-order", id: "org-keep", value: "keep" });
    const shuf = el("input", { type: "radio", name: "org-order", id: "org-shuffle", value: "shuffle", checked: true });
    const save = el("button", { type: "submit", class: "primary", id: "org-save", text: "Save 24 beers" });
    const form = el("form", { novalidate: true },
      el("label", { for: "org-list", text: "Paste the 24 beers, one per line. Blank lines and lines starting with # are ignored." }),
      text,
      el("fieldset", null, el("legend", { text: "Order" }),
        el("div", { class: "opt" }, shuf, el("label", { for: "org-shuffle", text: "Shuffle for me (this page does not show the order)" })),
        el("div", { class: "opt" }, keep, el("label", { for: "org-keep", text: "Keep this order (line 1 is Dec 1)" }))),
      el("p", { class: "muted", text: "Your browser sends the list to the server when you save. The page then reloads and does not show it again, but anything else on your screen or clipboard is up to you." }),
      el("div", { class: "row" }, save), err);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      err.textContent = "";
      const checked = checkList(text.value);
      if (checked.error) { err.textContent = checked.error; return; }
      const order = shuf.checked ? "shuffled" : "in the order pasted";
      const replacing = this.exists ? ` This replaces the list already saved for ${year}.` : "";
      if (!window.confirm(`Save these 24 beers for ${year}, ${order}?${replacing} After saving, this page does not show the list again.`)) return;
      const list = shuf.checked ? shuffled(checked.beers) : checked.beers;
      save.disabled = true; save.textContent = "Saving";
      try {
        requireOnline();
        const batch = this.F.writeBatch(this.db);
        batch.set(this.seasonRef(year), { year, days: DAYS, updated: this.F.serverTimestamp() });
        list.forEach((name, i) => batch.set(this.beerRef(i + 1, year), { year, day: i + 1, name }));
        await withTimeout(batch.commit());
        text.value = "";
        await this.purgeAndReload(`24 beers saved for ${year}.`, year);
      } catch (e) {
        save.disabled = false; save.textContent = "Save 24 beers";
        err.textContent = errorText(e, "The list was not saved.");
      }
    });
    box.append(form);
  }

  renderFix() {
    const year = this.year;
    const now = Date.now();
    const box = this.fixBox;
    box.textContent = "";
    if (!this.exists || seasonFinished(year, now)) { box.classList.add("hidden"); return; }
    const hidden = [];
    for (let d = 1; d <= DAYS; d++) if (revealAt(year, d) > now + 60000) hidden.push(d);
    if (!hidden.length) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    const err = el("p", { class: "err", role: "alert", id: "org-fix-err" });
    const day = el("select", { id: "org-fix-day" }, ...hidden.map((d) => el("option", { value: String(d), text: `Dec ${d}` })));
    const name = el("input", { type: "text", id: "org-fix-name", maxlength: String(BEER_NAME_MAX_CHARS), autocomplete: "off" });
    const btn = el("button", { type: "submit", id: "org-fix-save", text: "Replace this beer" });
    const form = el("form", { novalidate: true },
      para("Replaces one beer that is not revealed yet, for example to fix a typo. You will not see the beer it replaces.", "muted"),
      el("label", { for: "org-fix-day", text: "Day" }), day,
      el("label", { for: "org-fix-name", text: "New beer name" }), name,
      el("div", { class: "row" }, btn), err);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      err.textContent = "";
      const d = Number(day.value);
      const n = name.value.trim();
      if (!validBeerName(n)) { err.textContent = `Type a beer name of 1 to ${BEER_NAME_MAX_CHARS} characters, without hidden characters.`; return; }
      if (!window.confirm(`Replace the beer for Dec ${d}, ${year}? The old one cannot be seen or brought back.`)) return;
      btn.disabled = true;
      try {
        requireOnline();
        const batch = this.F.writeBatch(this.db);
        batch.set(this.beerRef(d, year), { year, day: d, name: n });
        batch.update(this.seasonRef(year), { year, days: DAYS, updated: this.F.serverTimestamp() });
        await withTimeout(batch.commit());
        name.value = "";
        await this.purgeAndReload(`Dec ${d} replaced. It stays hidden until it is revealed.`, year);
      } catch (e) {
        btn.disabled = false;
        err.textContent = errorText(e, "The beer was not replaced.");
      }
    });
    box.append(el("h2", { text: "Fix one beer" }), form);
  }

  async backup(btn, msg) {
    msg.textContent = "Preparing the backup.";
    btn.disabled = true;
    try {
      requireOnline();
      const data = await withTimeout(collectBackup(this.F, this.db, {
        uid: this.c.auth.currentUser.uid, project: this.c.app.options.projectId,
      }), 60000);
      const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
      const a = el("a", { href: URL.createObjectURL(blob), download: `beeradvent-backup-${data.exportedAt.slice(0, 10)}.json` });
      document.body.append(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 10000);
      const s = backupSummary(data);
      const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
      let text = `Backup downloaded: ${n(s.beers, "revealed beer", "revealed beers")} in ${n(s.years, "year", "years")}, ${n(s.reviews, "review", "reviews")}, ${n(s.members, "member", "members")}.`;
      for (const x of s.leftOut) {
        text += ` Not included: reviews of ${x.year} for ${x.days.map((d) => "Dec " + d).join(", ")}, because ${LEFT_OUT_REASON}. Take another backup after the season ends.`;
      }
      msg.textContent = text;
    } catch (e) {
      msg.textContent = errorText(e, "No backup was downloaded.");
    } finally {
      btn.disabled = false;
    }
  }
}

start().catch(() => show(para("Something went wrong. Reload the page.", "err")));
