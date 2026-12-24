// Independent review 2026-12-24 of round 2, M3: the delete phase read its
// deleted rows once, then sent one DELETE after another and hard-deleted each
// row after its answer, never reading it again. Undo now brings back the same
// row (round 2, clean-up Undo), so an Undo clicked while those deletes were
// going out deleted the restored items anyway, here and on the server. Now the
// row is read again before its DELETE (brought back: not sent) and after it
// (brought back meanwhile: kept, and sent again). Desktop app and add-on,
// contacts, tasks and events. Undo runs from a hook when the first DELETE starts.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-undo-during-delete.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import https from "node:https";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-undo-delete-test-"));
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



const vcardOf = (uid, name) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, "END:VCARD", ""].join(CRLF);

// ---- the hook: run once when the next DELETE starts (the delete is on its way) ----
let onDelete = null;
const realRequest = https.request;
https.request = function (...args) {
  const opts = args.find((a) => a && typeof a === "object" && !(a instanceof URL) && a.method);
  if (onDelete && opts && String(opts.method).toUpperCase() === "DELETE") { const h = onDelete; onDelete = null; h(); }
  return realRequest.apply(this, args);
};
const fetchBefore = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (onDelete && init && String(init.method || "").toUpperCase() === "DELETE") { const h = onDelete; onDelete = null; await h(); }
  return fetchBefore(url, init);
};

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, carddav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    const cards = {};
    for (let i = 0; i < 3; i++) cards[`k${i}.vcf`] = vcardOf(`k${i}@test`, `Person ${i}`);
    await seedBook(srv, "u", "book", cards);
    const items = {};
    for (let i = 0; i < 3; i++) items[`t${i}.ics`] = todo(`t${i}@test`, `Task ${i}`);
    for (let i = 0; i < 3; i++) items[`e${i}.ics`] = event(`e${i}@test`, `Event ${i}`);
    await seedCalendar(srv, "u", "cal", "Cal", items);
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const book = await db.addressBookCreate("Book");
    await carddav.linkAddressBook(book.id, acc.id, `${srv.url}u/book/`);
    const list = await db.listCreate("Cal");
    await caldav.linkListToCalendar(list.id, acc.id, `${srv.url}u/cal/`);
    await carddav.syncAccountContacts(acc);
    await caldav.syncAccount(acc);
    const files = async (coll, ext) => ((await req(srv, "u", "PROPFIND", `u/${coll}/`, null, { Depth: "1" })).text.match(new RegExp(`\\.${ext}<`, "g")) || []).length;
    const live = (table, col, parent) => rawDb.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ? AND deleted = 0`).get(parent).n;

    // 1. Contacts: the clean-up tools delete three; Undo is clicked while the
    //    sync's first DELETE is on its way.
    const people = rawDb.prepare(`SELECT id FROM contacts WHERE address_book_id = ? AND deleted = 0`).all(book.id);
    const kept = await carddav.contactsVCards(people.map((p) => p.id));
    for (const p of people) await db.contactDelete(p.id);
    if (persist) await persist();
    let fired = false;
    onDelete = async () => { fired = true; for (const k of kept) await carddav.contactCreateFromVCard(book.id, k.vcf); };
    await carddav.syncAccountContacts(acc);
    check(fired, "contacts: Undo ran while the first DELETE was on its way");
    check(live("contacts", "address_book_id", book.id) === 3, `contacts: all three are still here after that sync (${live("contacts", "address_book_id", book.id)})`);
    const errs = [];
    for (let i = 0; i < 2; i++) errs.push(...(await carddav.syncAccountContacts(acc)).flatMap((r) => r.errors));
    check(errs.length === 0 && live("contacts", "address_book_id", book.id) === 3 && (await files("book", "vcf")) === 3, `contacts: and on the server again, one each (${await files("book", "vcf")} cards; ${errs.join("; ") || "no errors"})`);

    // 2. Tasks and events: deleted here, then Undo (deleted: 0) during the
    //    first DELETE.
    const tasks = rawDb.prepare(`SELECT id FROM tasks WHERE list_id = ? AND deleted = 0`).all(list.id);
    const events = rawDb.prepare(`SELECT id FROM events WHERE list_id = ? AND deleted = 0`).all(list.id);
    for (const t of tasks) await db.taskUpdate(t.id, { deleted: 1 });
    for (const e of events) await db.eventUpdate(e.id, { deleted: 1 });
    if (persist) await persist();
    fired = false;
    onDelete = async () => {
      fired = true;
      for (const t of tasks) await db.taskUpdate(t.id, { deleted: 0 });
      for (const e of events) await db.eventUpdate(e.id, { deleted: 0 });
    };
    await caldav.syncAccount(acc);
    check(fired, "tasks and events: Undo ran while the first DELETE was on its way");
    check(live("tasks", "list_id", list.id) === 3 && live("events", "list_id", list.id) === 3, `tasks and events: all are still here after that sync (${live("tasks", "list_id", list.id)} tasks, ${live("events", "list_id", list.id)} events)`);
    const errs2 = [];
    for (let i = 0; i < 2; i++) errs2.push(...(await caldav.syncAccount(acc)).flatMap((r) => r.errors));
    check(errs2.length === 0 && live("tasks", "list_id", list.id) === 3 && live("events", "list_id", list.id) === 3 && (await files("cal", "ics")) === 6, `tasks and events: and on the server again, one each (${await files("cal", "ics")} items; ${errs2.join("; ") || "no errors"})`);

    // 3. A delete nobody undoes still goes out.
    const one = rawDb.prepare(`SELECT id FROM tasks WHERE list_id = ? AND deleted = 0`).get(list.id);
    await db.taskUpdate(one.id, { deleted: 1 });
    if (persist) await persist();
    await caldav.syncAccount(acc);
    check((await files("cal", "ics")) === 5 && !rawDb.prepare(`SELECT 1 FROM tasks WHERE id = ?`).get(one.id), "a delete not undone still reaches the server");
  } finally {
    onDelete = null;
    await srv.stop();
  }
}

try {
  // One bundle, so the test's database handle is the one the sync uses.
  const el = resolve(here, "../electron").replace(/\\/g, "/");
  const deskEntry = join(out, "desk-entry.ts");
  writeFileSync(deskEntry, `export * as caldav from "${el}/caldav.ts";\nexport * as carddav from "${el}/carddav.ts";\nexport * as db from "${el}/db.ts";\n`);
  const deskFile = join(out, "desk.mjs");
  await build({ input: deskEntry, platform: "node", plugins: [electronStub], external: [/^node:/], output: { file: deskFile, format: "esm", exports: "named" }, logLevel: "silent" });
  const D = await import(pathToFileURL(deskFile).href);
  await run("desktop", { caldav: D.caldav, carddav: D.carddav, db: D.db, rawDb: D.db.getDb() });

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
