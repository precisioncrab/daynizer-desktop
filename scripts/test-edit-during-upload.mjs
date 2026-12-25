// Fable review 2026-12-16, finding 6: an edit made while its row was being
// uploaded was marked clean when the upload was recorded, so it was never sent
// (the server kept the older text). The same for a pull that overwrote a row the
// user had just edited. Now recording an upload keeps the row waiting when it
// changed after it was read, and the pull reads each row again before it
// overwrites it. Desktop app and add-on, tasks, events and contacts: an edit is
// made by a hook while the upload's PUT is on its way.
// One throwaway Radicale server over https per run. Never touches a real server.
// Run from the repo root: node scripts/test-edit-during-upload.mjs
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
const out = mkdtempSync(join(tmpdir(), "daynizer-edit-upload-test-"));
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



// ---- the hook: run once when the next PUT starts (the upload is on its way) ----
let onPut = null;
const realRequest = https.request;
https.request = function (...args) {
  const opts = args.find((a) => a && typeof a === "object" && !(a instanceof URL) && a.method);
  if (onPut && opts && String(opts.method).toUpperCase() === "PUT") { const h = onPut; onPut = null; h(); }
  return realRequest.apply(this, args);
};
const fetchBefore = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (onPut && init && String(init.method || "").toUpperCase() === "PUT") { const h = onPut; onPut = null; await h(); }
  return fetchBefore(url, init);
};

async function run(label, api) {
  console.log(`\n--- ${label} ---`);
  const { caldav, carddav, db, rawDb, persist } = api;
  const srv = await startRadicale({ users: { u: "pw" }, tls: true });
  const dirtyOf = (table, id) => rawDb.prepare(`SELECT dirty FROM ${table} WHERE id = ?`).get(id)?.dirty;
  try {
    await seedBook(srv, "u", "book", { "a.vcf": vcard("a@test", "Alice") });
    await seedCalendar(srv, "u", "cal", "Cal", { "t.ics": todo("t@test", "Synced task"), "e.ics": event("e@test", "Synced event") });
    const acc = await db.accountCreate({ label: "Radicale (test)", server_url: srv.url, carddav_url: srv.url, username: "u", password_enc: Buffer.from("pw").toString("base64"), principal_url: null });
    const book = await db.addressBookCreate("Book");
    await carddav.linkAddressBook(book.id, acc.id, `${srv.url}u/book/`);
    const list = await db.listCreate("Cal");
    await caldav.linkListToCalendar(list.id, acc.id, `${srv.url}u/cal/`);
    await carddav.syncAccountContacts(acc);
    await caldav.syncAccount(acc);
    const serverHas = async (coll, text) => {
      // Every object of the collection, read one by one.
      const r = await req(srv, "u", "PROPFIND", `u/${coll}/`, `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>`, { Depth: "1", "Content-Type": "application/xml" });
      const hrefs = [...r.text.matchAll(/<(?:\w+:)?href>([^<]+\.(?:ics|vcf))<\//g)].map((m) => m[1]);
      for (const h of hrefs) { if ((await req(srv, "u", "GET", h)).text.includes(text)) return true; }
      return false;
    };

    check(await serverHas("cal", "SUMMARY:Synced event") && !(await serverHas("cal", "SUMMARY:Not there")), "the test can read the server");

    // 1. A new task, edited while its first upload is on its way.
    const nt = await db.taskCreate({ list_id: list.id, title: "New task" });
    onPut = () => db.taskUpdate(nt.id, { title: "New task edited during upload" });
    await caldav.syncAccount(acc);
    check(dirtyOf("tasks", nt.id) === 1, "a new task edited during its upload still waits to be sent");
    await caldav.syncAccount(acc);
    check(await serverHas("cal", "SUMMARY:New task edited during upload"), "the next sync sends that edit");

    // 2. A synced task: an edit, and a second edit while the first uploads.
    const st = (await db.tasksByList(list.id)).find((t) => t.title === "Synced task");
    await db.taskUpdate(st.id, { title: "Edit 1" });
    onPut = () => db.taskUpdate(st.id, { title: "Edit 2" });
    await caldav.syncAccount(acc);
    check(dirtyOf("tasks", st.id) === 1, "a task edited again during its upload still waits to be sent");
    await caldav.syncAccount(acc);
    check(await serverHas("cal", "SUMMARY:Edit 2"), "the next sync sends the second edit");

    // 3. Events: the same.
    const ev = rawDb.prepare(`SELECT id FROM events WHERE list_id = ? AND deleted = 0`).get(list.id);
    await db.eventUpdate(ev.id, { title: "Event edit 1" });
    onPut = () => db.eventUpdate(ev.id, { title: "Event edit 2" });
    await caldav.syncAccount(acc);
    check(dirtyOf("events", ev.id) === 1, "an event edited again during its upload still waits to be sent");
    await caldav.syncAccount(acc);
    check(await serverHas("cal", "SUMMARY:Event edit 2"), "the next sync sends the event's second edit");

    // 4. Contacts: a new one and a synced one.
    const nc = await db.contactCreate({ address_book_id: book.id, fn: "New Person" });
    onPut = () => db.contactUpdate(nc.id, { fn: "New Person Edited" });
    await carddav.syncAccountContacts(acc);
    check(dirtyOf("contacts", nc.id) === 1, "a new contact edited during its upload still waits to be sent");
    await carddav.syncAccountContacts(acc);
    check(await serverHas("book", "FN:New Person Edited"), "the next sync sends that contact edit");
    const alice = (await db.contactsByBook(book.id)).find((c) => c.fn === "Alice");
    await db.contactUpdate(alice.id, { fn: "Alice 1" });
    onPut = () => db.contactUpdate(alice.id, { fn: "Alice 2" });
    await carddav.syncAccountContacts(acc);
    check(dirtyOf("contacts", alice.id) === 1, "a contact edited again during its upload still waits to be sent");
    await carddav.syncAccountContacts(acc);
    check(await serverHas("book", "FN:Alice 2"), "the next sync sends the contact's second edit");
    check((await db.contactsByBook(book.id)).find((c) => c.id === alice.id).fn === "Alice 2", "and the contact here still shows the second edit");

    // 5. Desktop: a pull that overwrites a task the user edits meanwhile. The
    // desktop pull loop lets the app answer every 20 items, so 21 tasks changed
    // on the server leave a window after the 20th; the user edits one that is
    // not overwritten yet. Its edit must survive (as a conflicted copy, the
    // usual rule when both sides changed). The add-on's pull has no such pause.
    if (label === "desktop") {
      const items = {};
      for (let i = 0; i < 21; i++) items[`p${i}.ics`] = todo(`p${i}@test`, `Pull ${i}`);
      await seedCalendar(srv, "u", "pull", "Pull", items);
      const pl = await db.listCreate("Pull");
      await caldav.linkListToCalendar(pl.id, acc.id, `${srv.url}u/pull/`);
      await caldav.syncAccount(acc, { onlyListId: pl.id });
      for (let i = 0; i < 21; i++) await req(srv, "u", "PUT", `u/pull/p${i}.ics`, todo(`p${i}@test`, `Pull ${i} from the phone`), { "Content-Type": "text/calendar" });
      let edited = null;
      let polling = true;
      const poll = () => {
        if (!polling) return;
        const rows = rawDb.prepare(`SELECT id, title FROM tasks WHERE list_id = ? AND deleted = 0`).all(pl.id);
        const done = rows.filter((r) => r.title.endsWith("from the phone"));
        if (!edited && done.length >= 1 && done.length < rows.length) {
          edited = rows.find((r) => !r.title.endsWith("from the phone"));
          db.taskUpdate(edited.id, { title: "Edited here during the pull" });
        }
        setImmediate(poll);
      };
      setImmediate(poll);
      await caldav.syncAccount(acc, { onlyListId: pl.id });
      polling = false;
      check(!!edited, "the user edited a task while the pull was running");
      const titles = rawDb.prepare(`SELECT title FROM tasks WHERE list_id = ? AND deleted = 0`).all(pl.id).map((r) => r.title);
      check(titles.some((t) => t.startsWith("Edited here during the pull")), `the edit made during the pull is kept (${titles.filter((t) => !t.endsWith("from the phone")).join(", ") || "lost"})`);
    }
  } finally {
    onPut = null;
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
