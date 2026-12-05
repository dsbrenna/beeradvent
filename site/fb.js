// Beer Advent: one shared Firebase connection for the page's modules.
//
// connect() resolves to null when the feature is off: site/firebase-config.js
// missing or still the PASTE_ placeholder (and emulator mode off). In that case
// no SDK is downloaded and no Firebase request is made.
// It resolves to { error } when configured but the SDK could not download.
// Otherwise { app, auth, db, A, F, emu } (A = auth module, F = firestore module).
//
// Emulator mode (local testing only): hostname localhost, 127.0.0.1 or [::1]
// AND ?emulator=1. Then project demo-beeradvent on the local emulators is used
// and firebase-config.js is never read.

export const SDK = "https://www.gstatic.com/firebasejs/13.4.0"; // pinned; keep in step with package.json "firebase"
export const TIMEOUT_MS = 15000;
const EMULATOR = { auth: "http://127.0.0.1:9099", firestoreHost: "127.0.0.1", firestorePort: 8085 };
const EMULATOR_CONFIG = {
  apiKey: "demo-api-key",
  authDomain: "demo-beeradvent.firebaseapp.com",
  projectId: "demo-beeradvent",
  appId: "demo-app",
};

export function emulatorMode() {
  const h = location.hostname;
  const local = h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  return local && new URLSearchParams(location.search).get("emulator") === "1";
}

function usableConfig(c) {
  if (!c || typeof c !== "object") return false;
  return ["apiKey", "authDomain", "projectId", "appId"].every(
    (k) => typeof c[k] === "string" && c[k].length > 0 && !/PASTE_/.test(c[k])
  );
}

let pending = null;
export function connect() {
  if (!pending) pending = open();
  return pending;
}

async function open() {
  const emu = emulatorMode();
  let config = EMULATOR_CONFIG;
  if (!emu) {
    try {
      config = (await import("./firebase-config.js")).firebaseConfig;
    } catch (e) {
      return null; // no config file: feature off
    }
    if (!usableConfig(config)) return null; // placeholder: feature off
  }
  let appMod, authMod, fsMod;
  try {
    [appMod, authMod, fsMod] = await Promise.all([
      import(`${SDK}/firebase-app.js`),
      import(`${SDK}/firebase-auth.js`),
      import(`${SDK}/firebase-firestore.js`),
    ]);
  } catch (e) {
    return { error: "sdk" };
  }
  const app = appMod.initializeApp(config);
  const auth = authMod.getAuth(app);
  const db = fsMod.getFirestore(app);
  if (emu) {
    authMod.connectAuthEmulator(auth, EMULATOR.auth, { disableWarnings: true });
    fsMod.connectFirestoreEmulator(db, EMULATOR.firestoreHost, EMULATOR.firestorePort);
  }
  return { app, auth, db, A: authMod, F: fsMod, emu };
}

export function withTimeout(promise, ms = TIMEOUT_MS) {
  let t;
  const timer = new Promise((_, reject) => {
    t = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "timeout" })), ms);
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

export class OfflineError extends Error { constructor() { super("offline"); this.code = "offline"; } }
export function requireOnline() { if (navigator.onLine === false) throw new OfflineError(); }

// Who is using the page: { user, member: {name}|null, admin: bool }.
// Costs two reads for a signed-in member (member doc, admin doc), none otherwise.
export async function whoAmI(c) {
  await c.auth.authStateReady();
  const user = c.auth.currentUser;
  if (!user) return { user: null, member: null, admin: false };
  requireOnline();
  const snap = await withTimeout(c.F.getDoc(c.F.doc(c.db, "members", user.uid)));
  const member = snap.exists() ? { name: snap.data().name } : null;
  let admin = false;
  if (member) admin = (await withTimeout(c.F.getDoc(c.F.doc(c.db, "admins", user.uid)))).exists();
  return { user, member, admin };
}

export function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? "" : v);
    }
  }
  for (const k of kids) if (k) e.append(k);
  return e;
}
