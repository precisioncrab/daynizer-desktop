// Tests for the 2026-12-16 contact loss: an older add-on sync bug left two
// local rows pointing at one server item, and deleting one of them deleted the
// server's only copy (the next sync then pruned the other row too). Now a
// delete whose server item another live row still uses removes only the local
// row, in the desktop app and the add-on, for contacts, tasks and events. Also
// shows the cause (two overlapping add-on syncs double every card) and that the
// add-on's repairDoubledRows removes the extra rows without touching the server.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-shared-delete.mjs
import { build } from "rolldown";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startRadicale } from "./radicale-test-server.mjs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");

const here = import.meta.dirname;
const out = mkdtempSync(join(tmpdir(), "daynizer-shared-delete-test-"));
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

/** A second local row for the same server item, as the overlapping syncs made. */
async function double(rawDb, table, id) {
  const row = rawDb.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  const cols = Object.keys(row);
  const copy = { ...row, id: `${id}-copy` };
  rawDb.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((c) => copy[c]));
  return copy.id;
}

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, carddav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  try {
    await seedBook(srv, "u", "book", { "a.vcf": vcard("a@test", "Alice"), "b.vcf": vcard("b@test", "Bob"), "c.vcf": vcard("c@test", "Carol") });
    await seedCalendar(srv, "u", "cal", "Cal", { "t.ics": todo("t@test", "A task"), "e.ics": event("e@test", "An event") });
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const book = await db.addressBookCreate("Book");
    await carddav.linkAddressBook(book.id, acc.id, `${srv.url}u/book/`);
    const list = await db.listCreate("Cal");
    await caldav.linkListToCalendar(list.id, acc.id, `${srv.url}u/cal/`);

    if (label === "add-on") {
      // The cause: two syncs at once, each finds nothing here and adds every card.
      await Promise.all([carddav.syncAccountContacts(acc), carddav.syncAccountContacts(acc)]);
      const n = (await db.contactsByBook(book.id)).length;
      console.log(`note: two overlapping contact syncs left ${n} rows for 3 cards (the 12-09 doubling${n === 6 ? ", reproduced" : ""})`);
      const r = await db.repairDoubledRows();
      check((await db.contactsByBook(book.id)).length === 3, `repairDoubledRows leaves one row per card (${JSON.stringify(r)})`);
      check(await onServer(srv, "u/book/a.vcf") && await onServer(srv, "u/book/b.vcf") && await onServer(srv, "u/book/c.vcf"), "the repair never touched the server");
    } else {
      await carddav.syncAccountContacts(acc);
    }
    await caldav.syncAccount(acc);
    check((await db.contactsByBook(book.id)).length === 3, "three contacts here after the first sync");

    // Contacts: double Alice, delete the copy (what Merge all did), sync.
    const alice = (await db.contactsByBook(book.id)).find((c) => c.fn === "Alice");
    const aliceCopy = await double(rawDb, "contacts", alice.id);
    if (persist) await persist();
    await db.contactDelete(aliceCopy);
    await carddav.syncAccountContacts(acc);
    await carddav.syncAccountContacts(acc);
    check(await onServer(srv, "u/book/a.vcf"), "deleting the doubled contact row left the card on the server");
    const names = (await db.contactsByBook(book.id)).map((c) => c.fn).sort();
    check(JSON.stringify(names) === JSON.stringify(["Alice", "Bob", "Carol"]), `Alice is still here, once (${JSON.stringify(names)})`);

    // A real delete with no other row still deletes on the server.
    const bob = (await db.contactsByBook(book.id)).find((c) => c.fn === "Bob");
    await db.contactDelete(bob.id);
    await carddav.syncAccountContacts(acc);
    check(!(await onServer(srv, "u/book/b.vcf")), "deleting a contact with no other row still deletes it on the server");

    // Tasks and events: the same.
    const task = (await db.tasksByList(list.id))[0];
    const taskCopy = await double(rawDb, "tasks", task.id);
    const ev = rawDb.prepare(`SELECT id FROM events WHERE list_id = ? AND deleted = 0`).get(list.id);
    const evCopy = await double(rawDb, "events", ev.id);
    if (persist) await persist();
    await db.taskDelete(taskCopy);
    await db.eventDelete(evCopy);
    await caldav.syncAccount(acc);
    await caldav.syncAccount(acc);
    check(await onServer(srv, "u/cal/t.ics"), "deleting the doubled task row left the task on the server");
    check(await onServer(srv, "u/cal/e.ics"), "deleting the doubled event row left the event on the server");
    check((await db.tasksByList(list.id)).length === 1, "the task is still here, once");
    check(rawDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE list_id = ? AND deleted = 0`).get(list.id).n === 1, "the event is still here, once");

    await db.taskDelete(task.id);
    await caldav.syncAccount(acc);
    check(!(await onServer(srv, "u/cal/t.ics")), "deleting a task with no other row still deletes it on the server");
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
