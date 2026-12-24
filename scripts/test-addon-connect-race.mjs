// Fable review 2026-12-16, smaller items: connectCalendar and
// connectAddressBook look for a list (or book) already linked to the
// collection, and make one only when there is none. In the add-on each step
// waits on the database, so two connects of the same collection at once (a
// double click, or Copy to... and Settings together) both found none and both
// made one: two lists on one calendar, every task shown twice. Loads the real
// background code with a stand-in for Thunderbird. The desktop's two functions
// never wait between the look and the make, so they can't race.
// Run from the repo root: node scripts/test-addon-connect-race.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.removeAllListeners("warning");
const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-connect-test-"));
let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "ok:  " : "FAIL:"} ${label}`); if (!cond) failures++; };

// ---- Thunderbird stand-in ----
const WASM_URL = "moz-extension://test/sql-wasm.wasm";
const wasm = readFileSync(resolve(here, "../node_modules/sql.js/dist/sql-wasm.wasm"));
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) =>
  String(url) === WASM_URL ? Promise.resolve(new Response(wasm, { status: 200, headers: { "Content-Type": "application/wasm" } })) : realFetch(url, init);
const idbData = new Map();
function idbRequest(fn) {
  const req = {};
  queueMicrotask(() => { try { req.result = fn(); req.onsuccess?.(); } catch (e) { req.error = e; req.onerror?.(); } });
  return req;
}
globalThis.indexedDB = {
  open() {
    const db = {
      objectStoreNames: { contains: () => true },
      createObjectStore() {},
      transaction() {
        const tx = { objectStore: () => ({ get: (k) => idbRequest(() => idbData.get(k)), put: (v, k) => {
          idbData.set(k, v); queueMicrotask(() => tx.oncomplete?.()); return {};
        } }) };
        return tx;
      }
    };
    return idbRequest(() => db);
  }
};
// Any browser.* API the background touches at start: a callable that resolves
// to undefined, with listeners collected. runtime.onMessage is real enough to
// carry the tab's messages to the background.
const messageListeners = [];
function stub(path) {
  const fn = (...a) => Promise.resolve(undefined);
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      if (prop === "addListener") return (cb) => { if (path === "runtime.onMessage") messageListeners.push(cb); };
      if (prop === "hasListener") return () => false;
      return stub(`${path}.${String(prop)}`);
    }
  });
}
const runtime = new Proxy({
  getURL: (p) => `moz-extension://test/${p}`,
  id: "daynizer@precisioncrab.com",
  getManifest: () => ({ version: "0.9.5" }),
  sendMessage: async (msg) => {
    for (const l of messageListeners) {
      const r = l(msg, {});
      if (r !== undefined) return await r;
    }
    throw new Error("Could not establish connection. Receiving end does not exist.");
  }
}, { get: (t, p) => (p in t ? t[p] : stub(`runtime.${String(p)}`)) });
globalThis.browser = new Proxy({ runtime }, { get: (t, p) => (p in t ? t[p] : stub(String(p))) });
globalThis.messenger = globalThis.browser;
globalThis.window = globalThis;
let reloads = 0;
globalThis.location = { reload: () => { reloads++; } };

try {
  const bg = resolve(here, "../thunderbird-addon").replace(/\\/g, "/");
  const entry = join(out, "entry.ts");
  writeFileSync(entry, `import "${bg}/background/index.ts";\nexport * as db from "${bg}/background/db.ts";\nexport * as caldav from "${bg}/background/caldav.ts";\nexport * as carddav from "${bg}/background/carddav.ts";\n`);
  const file = join(out, "bundle.mjs");
  const sqlJsUrl = pathToFileURL(resolve(here, "../node_modules/sql.js/dist/sql-wasm.js")).href;
  await build({
    input: entry,
    platform: "node",
    transform: { define: { __ADDON_EXPERIMENT__: "false", __ADDON__: "true", __ADDON_DEBUG__: "false" } },
    external: ["sql.js"],
    output: { file, format: "esm", paths: { "sql.js": sqlJsUrl } },
    logLevel: "silent"
  });
  const A = await import(pathToFileURL(file).href);
  const acc = (await A.db.accountCreate({ label: "Test", server_url: "https://dav.example.test/", carddav_url: "https://dav.example.test/", username: "u", password_enc: "x", principal_url: null })).id;
  const cal = "https://dav.example.test/user/tasks/";

  const [l1, l2] = await Promise.all([
    A.caldav.connectCalendar(acc, cal, "Tasks", null),
    A.caldav.connectCalendar(acc, cal, "Tasks", null)
  ]);
  const linked = (await A.db.listsAll()).filter((l) => l.caldav_account_id === acc);
  check(linked.length === 1, `two connects of one calendar at once: one list (${linked.length})`);
  check(l1?.id === l2?.id, "both answer with that list");
  const again = await A.caldav.connectCalendar(acc, cal.replace("https:", "http:"), "Tasks", null);
  check(again.id === l1.id, "a later connect still reuses it");

  const book = "https://dav.example.test/user/contacts/";
  const [b1, b2] = await Promise.all([
    A.carddav.connectAddressBook(acc, book, "Contacts"),
    A.carddav.connectAddressBook(acc, book, "Contacts")
  ]);
  const books = (await A.db.addressBooksAll()).filter((b) => b.carddav_account_id === acc);
  check(books.length === 1, `two connects of one address book at once: one book (${books.length})`);
  check(b1?.id === b2?.id, "both answer with that book");

  // Two different calendars at once are both made.
  const [x, y] = await Promise.all([
    A.caldav.connectCalendar(acc, "https://dav.example.test/user/a/", "A", null),
    A.caldav.connectCalendar(acc, "https://dav.example.test/user/b/", "B", null)
  ]);
  check(x.id !== y.id && (await A.db.listsAll()).filter((l) => l.caldav_account_id === acc).length === 3, "two different calendars at once: two lists");
} catch (e) {
  failures++;
  console.log("FAIL: crashed:", e?.stack || e);
} finally {
  rmSync(out, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
