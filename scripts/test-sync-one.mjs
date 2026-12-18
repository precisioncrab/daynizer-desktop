// Tests for the one-list sync Copy to... uses (2026-12-16): accounts:sync with
// `only` syncs just that list (syncAccount's onlyListId) or address book
// (syncAccountContacts' onlyBookId), and leaves the account's other lists and
// books for the next sync. Desktop and add-on, one throwaway Radicale server.
// Run from the repo root: node scripts/test-sync-one.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-sync-one-test-"));
process.env.DAYNIZER_TEST_USERDATA = join(out, "userData");

let failures = 0;
function check(cond, label) {
  console.log(`${cond ? "ok:  " : "FAIL:"} ${label}`);
  if (!cond) failures++;
}

// ---- the add-on background page's world: browser.*, IndexedDB, sql.js wasm ----
const WASM_URL = "moz-extension://test/sql-wasm.wasm";
const wasm = readFileSync(resolve(here, "../node_modules/sql.js/dist/sql-wasm.wasm"));
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) =>
  String(url) === WASM_URL
    ? Promise.resolve(new Response(wasm, { status: 200, headers: { "Content-Type": "application/wasm" } }))
    : realFetch(url, init);
globalThis.browser = {
  runtime: { getURL: (p) => `moz-extension://test/${p}` },
  permissions: { contains: async () => true, request: async () => true }
};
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
        const tx = {
          objectStore: () => ({
            get: (k) => idbRequest(() => idbData.get(k)),
            put: (v, k) => { idbData.set(k, v); queueMicrotask(() => tx.oncomplete?.()); return {}; }
          })
        };
        return tx;
      }
    };
    return idbRequest(() => db);
  }
};

const electronStub = {
  name: "electron-stub",
  resolveId(id) { return id === "electron" ? "\0electron-stub" : null; },
  load(id) {
    if (id !== "\0electron-stub") return null;
    return `export const app = { getPath: () => process.env.DAYNIZER_TEST_USERDATA, isPackaged: false };
export const safeStorage = { isEncryptionAvailable: () => false };`;
  }
};

const CRLF = "\r\n";
const ics = (...l) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...l, "END:VCALENDAR", ""].join(CRLF);
const todo = (uid, title) => ics("BEGIN:VTODO", `UID:${uid}`, "DTSTAMP:20261201T120000Z", `SUMMARY:${title}`, "END:VTODO");

async function req(srv, user, method, path, body, headers = {}) {
  const r = await fetch(new URL(path, srv.url), {
    method, body,
    headers: { Authorization: "Basic " + Buffer.from(`${user}:pw`).toString("base64"), ...(body != null ? { "Content-Length": String(Buffer.byteLength(body)) } : {}), ...headers }
  });
  return { status: r.status, text: await r.text() };
}
const vcard = (uid, name) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, "END:VCARD", ""].join(CRLF);
const event = (uid, title) => ics("BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T120000Z", "DTSTART:20261220T150000Z", "DTEND:20261220T160000Z", `SUMMARY:${title}`, "END:VEVENT");
async function seedCalendar(srv, user, coll, name, items) {
  const body = `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:displayname>${name}</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`;
  const m = await req(srv, user, "MKCALENDAR", `${user}/${coll}/`, body, { "Content-Type": "application/xml" });
  if (m.status !== 201) throw new Error(`seed ${coll}: ${m.status}`);
  for (const [file, text] of Object.entries(items)) {
    const r = await req(srv, user, "PUT", `${user}/${coll}/${file}`, text, { "Content-Type": "text/calendar" });
    if (r.status !== 201) throw new Error(`seed ${coll}/${file}: ${r.status} ${r.text}`);
  }
}

async function seedBook(srv, user, coll, items) {
  const body = `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Book</d:displayname></d:prop></d:set></d:mkcol>`;
  const m = await req(srv, user, "MKCOL", `${user}/${coll}/`, body, { "Content-Type": "application/xml" });
  if (m.status !== 201) throw new Error(`seed ${coll}: ${m.status}`);
  for (const [file, text] of Object.entries(items)) {
    const r = await req(srv, user, "PUT", `${user}/${coll}/${file}`, text, { "Content-Type": "text/vcard" });
    if (r.status !== 201) throw new Error(`seed ${coll}/${file}: ${r.status} ${r.text}`);
  }
}
const onServer = async (srv, path) => (await req(srv, "u", "GET", path)).status === 200;

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, carddav, db } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    await seedCalendar(srv, "u", "cala", "A", {});
    await seedCalendar(srv, "u", "calb", "B", {});
    await seedBook(srv, "u", "booka", {});
    await seedBook(srv, "u", "bookb", {});
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const la = await db.listCreate("A");
    const lb = await db.listCreate("B");
    await caldav.linkListToCalendar(la.id, acc.id, `${srv.url}u/cala/`);
    await caldav.linkListToCalendar(lb.id, acc.id, `${srv.url}u/calb/`);
    const ba = await db.addressBookCreate("BA");
    const bb = await db.addressBookCreate("BB");
    await carddav.linkAddressBook(ba.id, acc.id, `${srv.url}u/booka/`);
    await carddav.linkAddressBook(bb.id, acc.id, `${srv.url}u/bookb/`);
    const ta = await db.taskCreate({ list_id: la.id, title: "In A" });
    const tb = await db.taskCreate({ list_id: lb.id, title: "In B" });
    const ca = await db.contactCreate({ address_book_id: ba.id, fn: "In BA" });
    const cb = await db.contactCreate({ address_book_id: bb.id, fn: "In BB" });

    const r1 = await caldav.syncAccount(acc, { onlyListId: la.id });
    check(r1.length === 1 && r1[0].pushed === 1, `onlyListId syncs one list and pushes its task (${JSON.stringify(r1.map((r) => [r.pushed, r.errors.length]))})`);
    check(!!(await db.taskGet(ta.id)).caldav_uid && !(await db.taskGet(tb.id)).caldav_uid, "the other list waits for the next sync");
    const r2 = await carddav.syncAccountContacts(acc, ba.id);
    check(r2.length === 1 && r2[0].pushed === 1, `onlyBookId syncs one address book (${JSON.stringify(r2.map((r) => [r.pushed, r.errors.length]))})`);
    const cget = async (id) => (await db.contactsByBook(id === ca.id ? ba.id : bb.id)).find((c) => c.id === id);
    check(!!(await cget(ca.id)).carddav_uid && !(await cget(cb.id)).carddav_uid, "the other address book waits for the next sync");
    const r3 = await caldav.syncAccount(acc);
    const r4 = await carddav.syncAccountContacts(acc);
    check(r3.length === 2 && r4.length === 2 && !!(await db.taskGet(tb.id)).caldav_uid && !!(await cget(cb.id)).carddav_uid, "a full sync still does every list and book");
  } finally {
    await srv.stop();
  }
}

try {
  const deskCaldav = join(out, "caldav.mjs");
  const deskCarddav = join(out, "carddav.mjs");
  const deskDb = join(out, "db.mjs");
  for (const [inp, file] of [["caldav", deskCaldav], ["carddav", deskCarddav], ["db", deskDb]]) {
    await build({ input: resolve(here, `../electron/${inp}.ts`), platform: "node", plugins: [electronStub], external: [/^node:/], output: { file, format: "esm", exports: "named" }, logLevel: "silent" });
  }
  const D = await import(pathToFileURL(deskDb).href);
  await run("desktop", { caldav: await import(pathToFileURL(deskCaldav).href), carddav: await import(pathToFileURL(deskCarddav).href), db: D, rawDb: D.getDb() });

  const entry = join(out, "entry.ts");
  const bg = resolve(here, "../thunderbird-addon/background").replace(/\\/g, "/");
  writeFileSync(entry, `export * as caldav from "${bg}/caldav.ts";\nexport * as carddav from "${bg}/carddav.ts";\nexport * as db from "${bg}/db.ts";\nexport * as storage from "${bg}/storage.ts";\n`);
  const addonFile = join(out, "addon.mjs");
  await build({
    input: entry,
    platform: "node",
    transform: { define: { __ADDON_EXPERIMENT__: "false", __ADDON__: "true" } },
    external: ["sql.js"],
    output: { file: addonFile, format: "esm", exports: "named", paths: { "sql.js": pathToFileURL(resolve(here, "../node_modules/sql.js/dist/sql-wasm.js")).href } },
    logLevel: "silent"
  });
  const A = await import(pathToFileURL(addonFile).href);
  await run("add-on", { caldav: A.caldav, carddav: A.carddav, db: A.db, rawDb: await A.storage.getDb(), persist: A.storage.persist });
} catch (e) {
  failures++;
  console.log("FAIL: test crashed:", e);
} finally {
  try { rmSync(out, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
