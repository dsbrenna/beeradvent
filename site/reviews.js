// Beer Advent reviews: 1 to 5 stars and a comment per revealed beer.
// Loaded by index.html as an ES module. index.html works without it.
//
// Safety: if site/firebase-config.js is missing or still the placeholder (and
// emulator mode is off), this module stops before touching the page or the
// network. No reviews UI appears and no Firebase SDK is downloaded.
//
// Emulator mode (local testing only): serve site/ on localhost or 127.0.0.1 and
// add ?emulator=1. Auth and Firestore then point at the local emulators. On any
// other hostname, including the public site, the flag is ignored.

const REVIEWS_CONFIG = {
  // ---- Awaiting owner decision. Each one is mirrored in firestore.rules,
  // ---- which is what actually enforces it. Change both together.
  EDIT_AFTER_POST: true,    // the author can edit their own stars and comment
  COMMENT_MAX_CHARS: 500,   // longest comment, in characters
  ADMIN_CAN_DELETE: true,   // uids listed in the admins collection can delete any review
  COMMENT_REQUIRED: false,  // false means stars alone are enough to post
  ADMIN_READS_RUNNING_SEASON: false, // true: admins may list running-season reviews without
                                     // posting (complete backups); false: hidden until they post, like everyone
  REVIEWS_OPEN_AT_REVEAL: true, // true: reviews open when the beer is revealed (5 pm Central,
                                // LEAD_DAYS before its day); false: on the beer's own day
                                // (midnight Central)
  // ---- Fixed.
  NAME_MAX_CHARS: 40,       // longest display name
  LEAD_DAYS: 2,             // same as LEAD_DAYS in src/send_beer.py and site/index.html
};

import { connect, el, withTimeout, requireOnline, whoAmI } from "./fb.js";
import { DAYS, rankBeers, seasonFinished, FINISHED_LABEL } from "./season.js";

// Display names: mirrors validName() in firestore.rules. At least one visible
// character; no control or invisible format characters (zero-width space, bidi
// overrides, BOM, newlines). Zero-width joiners stay allowed for emoji.
const NAME_BANNED = /[\p{Cc}\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/u;
const NAME_VISIBLE = /[^\p{Z}\p{Cc}\p{Cf}\u115F\u1160\u3164\uFFA0]/u;
function validDisplayName(n) {
  return typeof n === "string" && n.length >= 1 && n.length <= REVIEWS_CONFIG.NAME_MAX_CHARS
    && !NAME_BANNED.test(n) && NAME_VISIBLE.test(n);
}

// Passcode normalization: trim spaces and ignore case, so a phone keyboard that
// capitalizes the first letter does not lock anyone out. scripts/invite_hash.py
// must do exactly the same.
async function inviteHash(passcode) {
  const bytes = new TextEncoder().encode(passcode.trim().toLowerCase());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function start() {
  const c = await connect();
  if (!c) return; // placeholder or missing config: feature off, nothing touched
  const dlg = document.getElementById("dlg");
  if (!dlg || typeof dlg.showModal !== "function" || !window.crypto || !crypto.subtle) return;
  if (c.error) {
    // Configured, but the SDK did not download (offline at page load, or blocked).
    // Say so inside each opened door instead of failing silently.
    showUnavailable(dlg);
    return;
  }
  const ui = new ReviewsUI(dlg, c.auth, c.A, c.db, c.F, c.emu);
  new Ranking(c, ui);
}

function showUnavailable(dlg) {
  document.head.append(el("style", { text: STYLE }));
  const box = el("section", { class: "rv", id: "rv", "aria-live": "polite" },
    el("h2", { text: "Reviews" }),
    el("p", { class: "err", role: "alert", text: "Reviews could not load. Check your connection, then reload the page." }));
  dlg.insertBefore(box, dlg.querySelector("form"));
}

// ---------- small helpers ----------

function starText(n) {
  return "★".repeat(n) + "☆".repeat(5 - n);
}

const STYLE = `
dialog#dlg { max-height: calc(100dvh - 32px); overflow-y: auto; }
.rv { border-top: 1px solid var(--line); padding-top: 16px; margin: 0 0 20px; text-align: left; }
.rv h2 { font-size: 1rem; font-weight: 600; margin: 0 0 8px; }
.rv p { margin: 0 0 10px; }
.rv .muted { color: var(--muted); font-size: .9rem; }
.rv .err { color: var(--accent); font-size: .95rem; font-weight: 500; margin: 8px 0 0; }
.rv .err:empty { display: none; }
.rv form { text-align: left; margin: 0; }
.rv label { display: block; font-size: .9rem; color: var(--muted); margin: 10px 0 4px; }
.rv input[type=text], .rv input[type=password], .rv textarea {
  width: 100%; font: inherit; font-size: 16px; color: var(--text); background: var(--bg);
  border: 1px solid var(--line); border-radius: var(--radius); padding: 10px 12px;
}
.rv textarea { min-height: 88px; resize: vertical; }
.rv input:focus-visible, .rv textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.rv .count { text-align: right; font-size: .8rem; color: var(--muted); margin-top: 2px; font-variant-numeric: tabular-nums; }
.rv .stars { display: flex; gap: 4px; }
.rv .stars button { min-width: 44px; padding: 6px 0; font-size: 1.4rem; line-height: 1; color: var(--faint); }
.rv .stars button.on { color: var(--accent); border-color: var(--accent); }
.rv .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
.rv button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.rv button.small { min-height: 36px; padding: 4px 12px; font-size: .9rem; }
.rv .avg { display: flex; align-items: baseline; gap: 10px; margin-bottom: 12px; }
.rv .avg .big { font-size: 1.6rem; font-weight: 650; font-variant-numeric: tabular-nums; }
.rv .avg .glyphs { color: var(--accent); letter-spacing: 1px; }
.rv ul { list-style: none; margin: 0; padding: 0; }
.rv li { padding: 10px 0; border-top: 1px solid var(--line); }
.rv li .who { display: flex; justify-content: space-between; gap: 8px; font-weight: 600; }
.rv li .who .glyphs { color: var(--accent); font-weight: 400; letter-spacing: 1px; white-space: nowrap; }
.rv li .text { margin-top: 2px; white-space: pre-wrap; overflow-wrap: anywhere; }
.rv li .row { margin-top: 6px; }
`;

// ---------- UI ----------

class ReviewsUI {
  constructor(dlg, auth, authMod, db, fsMod, emu) {
    Object.assign(this, { dlg, auth, A: authMod, db, F: fsMod, emu });
    this.member = undefined; // undefined = not checked yet, null = not a member, else { name }
    this.admin = false;
    this.listeners = []; // called after joining (the ranking listens)
    this.door = null;
    this.token = 0;
    document.head.append(el("style", { text: STYLE }));
    this.box = el("section", { class: "rv", id: "rv", "aria-live": "polite" });
    dlg.insertBefore(this.box, dlg.querySelector("form"));
    this.box.hidden = true;
    document.addEventListener("beeradvent:door", (e) => this.open(e.detail));
    // A door opened while the SDK was still downloading: catch up now.
    if (dlg.open) this.open({ day: dlg.getAttribute("data-day"), year: dlg.getAttribute("data-year") });
  }

  // Each render belongs to one door opening; late async results for an
  // earlier door are dropped.
  fresh(token) { return token === this.token; }

  show(...kids) {
    this.box.textContent = "";
    this.box.append(el("h2", { text: "Reviews" }));
    if (this.emu) this.box.append(el("p", { class: "muted", text: "Emulator mode (local test data)." }));
    for (const k of kids) if (k) this.box.append(k);
  }

  open(detail) {
    const day = Number(detail && detail.day);
    const year = Number(detail && detail.year);
    if (!(day >= 1 && day <= DAYS) || !/^[0-9]{4}$/.test(String(year))) { this.box.hidden = true; return; }
    this.door = { day, year };
    this.box.hidden = false;
    this.load();
  }

  reviewsCol() {
    return this.F.collection(this.db, "years", String(this.door.year), "days", String(this.door.day), "reviews");
  }
  ownRef() {
    return this.F.doc(this.reviewsCol(), this.auth.currentUser.uid);
  }

  // When reviews for this door open, mirroring reviewsOpen() in the rules.
  // Uses the real clock (the page's ?now= preview override does not apply).
  opensAt() {
    const { year, day } = this.door;
    return REVIEWS_CONFIG.REVIEWS_OPEN_AT_REVEAL
      ? Date.UTC(year, 11, day - REVIEWS_CONFIG.LEAD_DAYS, 23, 0, 0)
      : Date.UTC(year, 11, day, 6, 0, 0);
  }
  opensLabel() {
    const o = new Date(this.opensAt());
    if (!REVIEWS_CONFIG.REVIEWS_OPEN_AT_REVEAL) return `on Dec ${this.door.day}`;
    return `${o.getUTCMonth() === 10 ? "Nov" : "Dec"} ${o.getUTCDate()} at 5:00 pm Central`;
  }

  // notice: optional plain line shown above the group's reviews.
  async load(notice) {
    const token = ++this.token;
    if (Date.now() < this.opensAt()) {
      this.show(el("p", { class: "muted", text: `Reviews for this beer open ${this.opensLabel()}.` }));
      return;
    }
    this.show(el("p", { class: "muted", text: "Loading reviews." }));
    try {
      await this.auth.authStateReady();
      const user = this.auth.currentUser;
      if (!user) { this.member = null; }
      else if (this.member === undefined || this.member === null) {
        requireOnline();
        const snap = await withTimeout(this.F.getDoc(this.F.doc(this.db, "members", user.uid)));
        this.member = snap.exists() ? { name: snap.data().name } : null;
        if (this.member) {
          const a = await withTimeout(this.F.getDoc(this.F.doc(this.db, "admins", user.uid)));
          this.admin = a.exists();
        }
      }
      if (!this.fresh(token)) return;
      if (!this.member) { this.renderJoin(); return; }
      requireOnline();
      const own = await withTimeout(this.F.getDoc(this.ownRef()));
      if (!this.fresh(token)) return;
      const finished = seasonFinished(this.door.year, Date.now());
      if (!own.exists() && !finished) { this.renderForm(null); return; }
      let all;
      try {
        all = await withTimeout(this.F.getDocs(this.reviewsCol()));
      } catch (e) {
        // The server did not treat the season as finished (its clock rules):
        // fall back to "post yours first".
        if (e && e.code === "permission-denied" && !own.exists()) { if (this.fresh(token)) this.renderForm(null); return; }
        throw e;
      }
      if (!this.fresh(token)) return;
      // Finished season (archive): everyone's reviews are open without posting.
      this.renderList(all.docs.map((d) => ({ id: d.id, ...d.data() })),
        notice || (!own.exists() ? "This season is finished, so everyone's reviews are open." : null),
        !own.exists());
    } catch (e) {
      if (!this.fresh(token)) return;
      this.renderLoadError(e);
    }
  }

  renderLoadError(e) {
    const msg = e && e.code === "offline"
      ? "You are offline, so reviews cannot load. Connect and try again."
      : "Could not load reviews. Check your connection and try again.";
    this.show(
      el("p", { class: "err", role: "alert", text: msg }),
      el("div", { class: "row" }, el("button", { type: "button", text: "Try again", onclick: () => this.load() }))
    );
  }

  renderJoin() {
    const err = el("p", { class: "err", role: "alert" });
    const name = el("input", {
      type: "text", id: "rv-name", name: "name", maxlength: String(REVIEWS_CONFIG.NAME_MAX_CHARS),
      autocomplete: "nickname", autocapitalize: "words", required: true,
    });
    const pass = el("input", {
      type: "password", id: "rv-pass", name: "passcode", autocomplete: "off",
      autocapitalize: "off", autocorrect: "off", spellcheck: "false", required: true,
    });
    const btn = el("button", { type: "submit", class: "primary", text: "Join" });
    const form = el("form", { novalidate: true },
      el("label", { for: "rv-name", text: "Display name" }), name,
      el("label", { for: "rv-pass", text: "Group passcode" }), pass,
      el("div", { class: "row" }, btn), err);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      err.textContent = "";
      const n = name.value.trim();
      if (!n) { err.textContent = "Enter a display name."; name.focus(); return; }
      if (!validDisplayName(n)) { err.textContent = "Use a name with visible letters, without hidden or control characters."; name.focus(); return; }
      if (!pass.value.trim()) { err.textContent = "Enter the group passcode."; pass.focus(); return; }
      btn.disabled = true; btn.textContent = "Joining";
      const token = this.token;
      try {
        requireOnline();
        const hash = await inviteHash(pass.value);
        if (!this.auth.currentUser) await withTimeout(this.A.signInAnonymously(this.auth));
        const uid = this.auth.currentUser.uid;
        await withTimeout(this.F.setDoc(this.F.doc(this.db, "members", uid), { name: n, invite: hash }));
        this.member = { name: n };
        this.admin = false;
        try { this.admin = (await withTimeout(this.F.getDoc(this.F.doc(this.db, "admins", uid)))).exists(); } catch (e) { /* not fatal */ }
        this.listeners.forEach((f) => f());
        if (this.fresh(token)) this.load();
      } catch (e) {
        btn.disabled = false; btn.textContent = "Join";
        if (e && e.code === "permission-denied") err.textContent = "That passcode is not right. Check it with the group and try again.";
        else if (e && e.code === "offline") err.textContent = "You are offline. Connect and try again.";
        else if (e && e.code === "auth/operation-not-allowed") err.textContent = "Reviews are not set up yet (sign-in is turned off).";
        else err.textContent = "Could not join. Check your connection and try again.";
      }
    });
    this.show(
      el("p", { class: "muted", text: "Join to rate this beer and see what the group thought." }),
      form
    );
  }

  // late: writing a review in a finished season, where everyone's reviews are
  // already open, so the "appear after you post" line would be untrue.
  renderForm(existing, { late = false } = {}) {
    const editing = Boolean(existing);
    let stars = editing ? existing.stars : 0;
    const err = el("p", { class: "err", role: "alert" });
    const starsLabel = el("div", { class: "muted", id: "rv-stars-label" });
    const starBtns = [];
    const paint = () => {
      starBtns.forEach((b, i) => {
        b.classList.toggle("on", i < stars);
        b.setAttribute("aria-checked", String(i + 1 === stars));
      });
      starsLabel.textContent = stars ? `${stars} of 5 stars` : "Tap a star to rate.";
    };
    for (let i = 1; i <= 5; i++) {
      starBtns.push(el("button", {
        type: "button", role: "radio", "aria-label": i === 1 ? "1 star" : `${i} stars`,
        text: "★", onclick: () => { stars = i; paint(); },
      }));
    }
    const max = REVIEWS_CONFIG.COMMENT_MAX_CHARS;
    const text = el("textarea", { id: "rv-comment", name: "comment", maxlength: String(max), rows: "3" });
    if (editing) text.value = existing.comment || "";
    const count = el("div", { class: "count" });
    const recount = () => { count.textContent = `${text.value.length} / ${max}`; };
    text.addEventListener("input", recount);
    const submit = el("button", { type: "submit", class: "primary", text: editing ? "Save changes" : "Post review" });
    const cancel = editing || late ? el("button", { type: "button", text: "Cancel", onclick: () => this.load() }) : null;
    const form = el("form", { novalidate: true },
      el("label", { id: "rv-stars-heading", text: "Your rating" }),
      el("div", { class: "stars", role: "radiogroup", "aria-labelledby": "rv-stars-heading" }, ...starBtns),
      starsLabel,
      el("label", { for: "rv-comment", text: REVIEWS_CONFIG.COMMENT_REQUIRED ? "Comment" : "Comment (optional)" }),
      text, count,
      el("div", { class: "row" }, submit, cancel),
      err);
    paint(); recount();

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      err.textContent = "";
      const comment = text.value.trim();
      if (!(stars >= 1 && stars <= 5)) { err.textContent = "Pick 1 to 5 stars first."; return; }
      if (REVIEWS_CONFIG.COMMENT_REQUIRED && !comment) { err.textContent = "Write a comment first."; return; }
      if (comment.length > max) { err.textContent = `Keep the comment to ${max} characters or fewer.`; return; }
      const label = submit.textContent;
      submit.disabled = true; submit.textContent = editing ? "Saving" : "Posting";
      const token = this.token;
      const verb = editing ? "saved" : "posted";
      try {
        requireOnline();
        const ts = this.F.serverTimestamp();
        if (editing) {
          await withTimeout(this.F.updateDoc(this.ownRef(), { name: this.member.name, stars, comment, updated: ts }));
        } else {
          await withTimeout(this.F.setDoc(this.ownRef(), {
            uid: this.auth.currentUser.uid, name: this.member.name,
            year: this.door.year, day: this.door.day, stars, comment, created: ts, updated: ts,
          }));
        }
        if (this.fresh(token)) this.load();
      } catch (e) {
        if (e && (e.code === "timeout" || e.code === "permission-denied")) {
          const state = await this.checkOwn(stars, comment);
          if (!this.fresh(token)) return;
          if (state === "same") { this.load(); return; }
          if (state === "other" && !editing) {
            this.load("You had already posted a review for this beer, so this one was not added. Yours is shown below."
              + (REVIEWS_CONFIG.EDIT_AFTER_POST ? " Tap Edit to change it." : ""));
            return;
          }
        }
        submit.disabled = false; submit.textContent = label;
        if (e && e.code === "offline") err.textContent = `You are offline. Your review was not ${verb}. Connect and try again.`;
        else if (e && e.code === "timeout") err.textContent = editing
          ? "Your changes are not confirmed as saved yet. The page may still send them while it stays open. Check your connection, then tap Save changes again."
          : "Your review is not confirmed as posted yet. The page may still send it while it stays open. Check your connection, then tap Post review again.";
        else if (e && e.code === "permission-denied") err.textContent = `The server did not accept this review, so it was not ${verb}.`;
        else err.textContent = `Your review was not ${verb}. Check your connection and try again.`;
      }
    });

    this.show(
      el("p", { class: "muted", text: `Posting as ${this.member.name}.` }),
      editing || late ? null : el("p", { class: "muted", text: "Everyone else's reviews for this beer appear after you post yours." }),
      form
    );
  }

  // After a timeout or a refusal, ask the server whether this person's review
  // exists after all. The SDK does not cancel a write when our timeout fires,
  // and a second tab on the same device may have posted first.
  // Returns "same" (the server has exactly what we sent), "other" (a different
  // review of ours exists), "none", or "unknown" (could not confirm).
  async checkOwn(stars, comment) {
    try {
      const snap = await withTimeout(this.F.getDocFromServer(this.ownRef()));
      if (snap.metadata.hasPendingWrites) return "unknown";
      if (!snap.exists()) return "none";
      const d = snap.data();
      return d.stars === stars && d.comment === comment ? "same" : "other";
    } catch (e) {
      return "unknown";
    }
  }

  renderList(reviews, notice, canAdd = false) {
    const uid = this.auth.currentUser.uid;
    const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : 0);
    reviews.sort((a, b) => ms(a.created) - ms(b.created));
    const mine = reviews.find((r) => r.id === uid);
    const n = reviews.length;
    const avg = n ? reviews.reduce((s, r) => s + (Number(r.stars) || 0), 0) / n : 0;
    const err = el("p", { class: "err", role: "alert" });

    const items = reviews.map((r) => {
      const s = Math.max(0, Math.min(5, Math.round(Number(r.stars) || 0)));
      const buttons = [];
      if (r.id === uid && REVIEWS_CONFIG.EDIT_AFTER_POST) {
        buttons.push(el("button", { type: "button", class: "small", text: "Edit", onclick: () => this.renderForm(mine) }));
      }
      if (this.admin && REVIEWS_CONFIG.ADMIN_CAN_DELETE) {
        buttons.push(el("button", { type: "button", class: "small", text: "Delete", onclick: () => this.remove(r, err) }));
      }
      return el("li", null,
        el("div", { class: "who" },
          el("span", { text: r.id === uid ? `${r.name} (you)` : String(r.name || "") }),
          el("span", { class: "glyphs", "aria-label": `${s} of 5 stars`, text: starText(s) })),
        r.comment ? el("div", { class: "text", text: r.comment }) : null,
        buttons.length ? el("div", { class: "row" }, ...buttons) : null);
    });

    // Reviews can still be added for last season (rules: this year or last year).
    const lateOk = canAdd && this.door.year >= new Date().getUTCFullYear() - 1;
    this.show(
      notice ? el("p", { class: "muted", id: "rv-notice", text: notice }) : null,
      n ? el("div", { class: "avg" },
        el("span", { class: "big", text: avg.toFixed(1) }),
        el("span", { class: "glyphs", "aria-hidden": "true", text: starText(Math.round(avg)) }),
        el("span", { class: "muted", text: `average from ${n} ${n === 1 ? "review" : "reviews"}` }))
        : el("p", { class: "muted", text: "No reviews for this beer." }),
      el("ul", null, ...items),
      el("div", { class: "row" },
        lateOk ? el("button", { type: "button", class: "small", text: "Write your review", onclick: () => this.renderForm(null, { late: true }) }) : null,
        el("button", { type: "button", class: "small", text: "Refresh", onclick: () => this.load() })),
      err
    );
  }

  async remove(r, err) {
    if (!window.confirm(`Delete the review by ${r.name}? This cannot be undone.`)) return;
    err.textContent = "";
    try {
      requireOnline();
      await withTimeout(this.F.deleteDoc(this.F.doc(this.reviewsCol(), r.id)));
      this.load();
    } catch (e) {
      err.textContent = e && e.code === "offline"
        ? "You are offline. The review was not deleted."
        : "The review was not deleted. Check your connection and try again.";
    }
  }
}

// ---------- organizer link and per-year ranking ----------

// Ranking of a year's beers by average stars, under the calendar.
// Finished season (from Dec 31 at 6 pm Central, 00:00 UTC on the 1st): every review of the year,
// readable by every member (24 queries, one per day, on "Show ranking").
// Current season: only the beers this person has reviewed, because the others'
// reviews are hidden until you post yours (one read per open door to check
// your own review, then one query per reviewed day).
class Ranking {
  constructor(c, ui) {
    Object.assign(this, { c, ui, F: c.F, db: c.db });
    this.box = document.getElementById("ranking");
    this.state = window.beerAdventState || null;
    this.who = null;
    this.token = 0;
    // The calendar re-publishes its state on every render; only a new year
    // (or new beers) resets the ranking box.
    document.addEventListener("beeradvent:year", (e) => {
      const key = (d) => d && `${d.year}|${d.mode}|${Object.keys(d.beers || {}).length}`;
      const changed = key(e.detail) !== key(this.state) || !this.shown;
      this.state = e.detail;
      if (changed) this.idle();
    });
    ui.listeners.push(() => this.start());
    this.start();
  }

  async start() {
    try {
      this.who = await whoAmI(this.c);
      if (this.who.member) { this.ui.member = this.who.member; this.ui.admin = this.who.admin; }
    } catch (e) {
      this.who = null;
    }
    const link = document.getElementById("org-link");
    if (link) link.classList.toggle("hidden", !(this.who && this.who.admin));
    this.idle();
  }

  finished() { return this.state && seasonFinished(this.state.year, Date.now()); }

  show(...kids) {
    if (!this.box) return;
    this.box.textContent = "";
    for (const k of kids) if (k) this.box.append(k);
    this.box.classList.remove("hidden");
  }

  idle() {
    if (!this.box || !this.state || this.state.mode === "pending") return;
    this.shown = true;
    this.token++;
    const year = this.state.year;
    const heading = el("h2", { text: `Ranking for ${year}` });
    if (!this.who || !this.who.member) {
      this.show(heading, el("p", { text: "Join in any open door to see the ranking." }));
      return;
    }
    const note = this.finished()
      ? "Every review of this season, ranked by average stars."
      : `Only the beers you have reviewed are ranked until the season ends. From ${FINISHED_LABEL} everyone's reviews are open to the group.`;
    this.show(heading, el("p", { text: note }),
      el("button", { type: "button", id: "rank-btn", text: "Show ranking", onclick: () => this.load() }));
  }

  async load() {
    const token = ++this.token;
    const year = this.state.year;
    const beers = this.state.beers || {};
    const heading = el("h2", { text: `Ranking for ${year}` });
    this.show(heading, el("p", { text: "Loading the ranking." }));
    try {
      requireOnline();
      const uid = this.c.auth.currentUser && this.c.auth.currentUser.uid;
      const dayCol = (d) => this.F.collection(this.db, "years", String(year), "days", String(d), "reviews");
      let days;
      if (this.finished()) {
        days = Array.from({ length: DAYS }, (_, i) => i + 1);
      } else {
        // Only days whose beer this person may read and has reviewed.
        const open = Object.keys(beers).map(Number);
        const own = await Promise.all(open.map((d) => withTimeout(this.F.getDoc(this.F.doc(dayCol(d), uid)))));
        days = open.filter((d, i) => own[i].exists());
      }
      const snaps = await Promise.all(days.map((d) => withTimeout(this.F.getDocs(dayCol(d)))));
      if (token !== this.token) return;
      const entries = days.map((d, i) => ({
        day: d, beer: beers[d] || "",
        stars: snaps[i].docs.map((x) => Number(x.data().stars)),
      }));
      this.render(year, entries);
    } catch (e) {
      if (token !== this.token) return;
      this.show(heading,
        el("p", { class: "err", role: "alert", text: e && e.code === "offline"
          ? "You are offline, so the ranking cannot load. Connect and try again."
          : "Could not load the ranking. Check your connection and try again." }),
        el("button", { type: "button", text: "Try again", onclick: () => this.load() }));
    }
  }

  render(year, entries) {
    const rows = rankBeers(entries);
    const heading = el("h2", { text: `Ranking for ${year}` });
    if (!rows.length) {
      this.show(heading, el("p", { text: this.finished()
        ? "No reviews for this season."
        : "Review a beer to see it ranked here." }));
      return;
    }
    const items = rows.map((r) => el("li", null,
      el("span", { class: "pos", text: r.rank === null ? "" : `${r.rank}.` }),
      el("span", { class: "what" },
        el("span", { text: r.beer || `Dec ${r.day}` }),
        r.beer ? el("span", { class: "day", text: ` Dec ${r.day}` }) : null),
      el("span", { class: "score", text: r.count
        ? `${r.avg.toFixed(1)} from ${r.count} ${r.count === 1 ? "review" : "reviews"}`
        : "No reviews" })));
    this.show(heading,
      el("p", { text: this.finished()
        ? "Ranked by average stars. Beers with the same average and the same number of reviews share a place."
        : "Only the beers you have reviewed. Ranked by average stars." }),
      el("ol", { id: "rank-list" }, ...items),
      el("button", { type: "button", text: "Refresh", onclick: () => this.load() }));
  }
}

start().catch(() => {
  // Feature failed to start (for example the SDK could not download).
  // The calendar itself is unaffected.
});
