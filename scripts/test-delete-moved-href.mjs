// Code review 2026-12-24, finding 1: a delete (or an edit) whose stored server
// address differs in form from the collection's address must still reach the
// server. The built-in server moving to another port rewrites the list and
// address book URLs but not the items' stored addresses, so before the fix the
// delete was dropped here and never sent ("not in this calendar"), and the next
// sync brought the item back; an edit was sent to the dead port on every sync.
// Now the address the server itself listed for the same UID in this sync is
// used. A delete for an item the collection does not hold is still never sent.
// Desktop app and add-on, tasks, events and contacts.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-delete-moved-href.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-moved-href-test-"));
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


/** Rewrites every stored item address in this list and book to another port,
 *  as the built-in server's port move leaves them (rehomeSelfCollections). */
function movePort(rawDb, srv, listId, bookId) {
  const port = new URL(srv.url).port;
  const from = `:${port}/`;
  const to = ":1/";
  rawDb.prepare(`UPDATE tasks SET caldav_href = replace(caldav_href, ?, ?) WHERE list_id = ?`).run(from, to, listId);
  rawDb.prepare(`UPDATE events SET caldav_href = replace(caldav_href, ?, ?) WHERE list_id = ?`).run(from, to, listId);
  rawDb.prepare(`UPDATE contacts SET carddav_href = replace(carddav_href, ?, ?) WHERE address_book_id = ?`).run(from, to, bookId);
}

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, carddav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    await seedBook(srv, "u", "book", { "a.vcf": vcard("a@test", "Alice"), "b.vcf": vcard("b@test", "Bob") });
    await seedCalendar(srv, "u", "cal", "Cal", {
      "t1.ics": todo("t1@test", "Delete me"),
      "t2.ics": todo("t2@test", "Edit me"),
      "e.ics": event("e@test", "An event")
    });
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const book = await db.addressBookCreate("Book");
    await carddav.linkAddressBook(book.id, acc.id, `${srv.url}u/book/`);
    const list = await db.listCreate("Cal");
    await caldav.linkListToCalendar(list.id, acc.id, `${srv.url}u/cal/`);
    await carddav.syncAccountContacts(acc);
    await caldav.syncAccount(acc);
    check((await db.tasksByList(list.id)).length === 2 && (await db.contactsByBook(book.id)).length === 2, "two tasks and two contacts here after the first sync");

    movePort(rawDb, srv, list.id, book.id);
    if (persist) await persist();
    const tasks = await db.tasksByList(list.id);
    check(tasks.every((t) => t.caldav_href.includes(":1/")), "stored task addresses now name the old port");

    // Delete a task, an event and a contact; edit the other task.
    await db.taskDelete(tasks.find((t) => t.title === "Delete me").id);
    await db.taskUpdate(tasks.find((t) => t.title === "Edit me").id, { title: "Edited here" });
    const ev = rawDb.prepare(`SELECT id FROM events WHERE list_id = ? AND deleted = 0`).get(list.id);
    await db.eventDelete(ev.id);
    await db.contactDelete((await db.contactsByBook(book.id)).find((c) => c.fn === "Bob").id);

    await carddav.syncAccountContacts(acc);
    const sync1 = await caldav.syncAccount(acc);
    const errs = sync1.flatMap((r) => r.errors);
    check(errs.length === 0, `the sync reports no errors (${JSON.stringify(errs)})`);
    check(!(await onServer(srv, "u/cal/t1.ics")), "the deleted task is gone from the server");
    check(!(await onServer(srv, "u/cal/e.ics")), "the deleted event is gone from the server");
    check(!(await onServer(srv, "u/book/b.vcf")), "the deleted contact is gone from the server");
    const t2 = await req(srv, "u", "GET", "u/cal/t2.ics");
    check(t2.status === 200 && t2.text.includes("SUMMARY:Edited here"), "the edit reached the server");

    // The next syncs must not bring anything back.
    await carddav.syncAccountContacts(acc);
    await caldav.syncAccount(acc);
    await caldav.syncAccount(acc);
    const titles = (await db.tasksByList(list.id)).map((t) => t.title);
    check(JSON.stringify(titles) === JSON.stringify(["Edited here"]), `the deleted task did not come back (${JSON.stringify(titles)})`);
    check(rawDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE list_id = ? AND deleted = 0`).get(list.id).n === 0, "the deleted event did not come back");
    const names = (await db.contactsByBook(book.id)).map((c) => c.fn);
    check(JSON.stringify(names) === JSON.stringify(["Alice"]), `the deleted contact did not come back (${JSON.stringify(names)})`);

    // The Fable finding 2 guard still holds: a delete for an item this calendar
    // does not hold (here: one that lives in another calendar) is never sent.
    await seedCalendar(srv, "u", "other", "Other", { "o.ics": todo("o@test", "Lives elsewhere") });
    const stray = await db.taskCreate({ list_id: list.id, title: "Stray" });
    await db.taskUpdate(stray.id, { caldav_uid: "o@test", caldav_href: `${srv.url}u/other/o.ics`, caldav_etag: "x" });
    await db.taskDelete(stray.id);
    await caldav.syncAccount(acc);
    check(await onServer(srv, "u/other/o.ics"), "a delete for an item outside this calendar is still not sent");
    check(!rawDb.prepare(`SELECT 1 AS x FROM tasks WHERE id = ?`).get(stray.id), "and its local row is dropped");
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
